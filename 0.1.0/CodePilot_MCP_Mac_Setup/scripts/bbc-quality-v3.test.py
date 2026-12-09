import importlib.util, json, tempfile, unittest, base64, hashlib
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location("quality",Path(__file__).with_name("bbc-quality-v3.py"))
q=importlib.util.module_from_spec(spec);spec.loader.exec_module(q)
class QualityV3(unittest.TestCase):
    def test_windows(self):
        self.assertEqual(q.windows(240001),[(0,120000),(118000,240000),(238000,240001)])
        self.assertEqual(len(q.windows(21600000)),180)
    def test_caption_parsers(self):
        raw=b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<b>Hello</b> &amp; welcome.\n"
        self.assertEqual(q.caption_words(q.caption_text_events(raw)),[{"start_ms":1000,"text":"Hello & welcome."}])
    def test_human_caption_preferred_to_auto(self):
        with tempfile.TemporaryDirectory() as tmp:
            info={"id":"DemoV3Test1","subtitles":{"en":[{"ext":"vtt","url":"https://www.youtube.com/api/timedtext?v=DemoV3Test1&lang=en"}]},"automatic_captions":{"en-orig":[{"ext":"json3","url":"https://www.youtube.com/api/timedtext?v=DemoV3Test1&lang=en&kind=asr"}]}}
            def mock_run(args,timeout):
                if "--dump-single-json" in args:return json.dumps(info).encode()
                self.assertIn("--write-subs",args);self.assertNotIn("--write-auto-subs",args)
                template=Path(args[args.index("-o")+1])
                template.with_name("caption.en.vtt").write_bytes(b"WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello.\n")
                return b""
            with patch.object(q,"run",side_effect=mock_run):
                result=q.captions({"video_id":"DemoV3Test1","media_sha256":"a"*64,"scratch":tmp})
                self.assertEqual(result["kind"],"human")
                self.assertEqual(result["source_state"],"PROVIDED_EN")
                self.assertEqual(result["source_evidence"]["video_id"],"DemoV3Test1")
                self.assertEqual(result["format"],"vtt")
                self.assertEqual(hashlib.sha256(base64.b64decode(result["raw_base64"])).hexdigest(),result["raw_sha256"])
    def test_caption_source_states(self):
        vid="DemoV3Test1"
        def track(query):
            return {"ext":"vtt","url":"https://www.youtube.com/api/timedtext?v="+vid+"&"+query}
        def state(human,auto):
            return q.caption_source({"id":vid,"subtitles":human,"automatic_captions":auto},vid)[0]
        self.assertEqual(state({"en-GB":[track("lang=en-GB")]},{}),"PROVIDED_EN")
        self.assertEqual(state({},{"en-orig":[track("lang=en&kind=asr")]}),"AUTO_EN_ONLY")
        self.assertEqual(state({},{"en":[track("lang=fr&kind=asr&tlang=en")]}),"NO_EN")
        self.assertEqual(state({},{}),"NO_EN")
        self.assertEqual(state({"en":[track("lang=en&kind=asr")]},{}),"UNKNOWN")
        self.assertEqual(state({"en":[track("lang=fr")]},{}),"UNKNOWN")
        self.assertEqual(state({"en":[{"ext":"vtt"}]},{}),"UNKNOWN")
        self.assertEqual(state(None,{}),"UNKNOWN")
        self.assertEqual(q.caption_source({"id":"wrong"},vid)[0],"UNKNOWN")
    def test_metadata_failure_is_unknown(self):
        with patch.object(q,"run",side_effect=RuntimeError("network")):
            result=q.captions({"video_id":"DemoV3Test1","media_sha256":"a"*64})
        self.assertEqual(result["source_state"],"UNKNOWN")
        self.assertEqual(result["status"],"RETRYABLE")
    def test_full_summary_and_compare(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp);media=p/"audio";media.write_bytes(b"synthetic")
            h=q.sha(media);w=p/"window.json"
            r={"schema":"bbc-asr-evidence-v3","media_sha256":h,"kind":"full","method":"turbo","model_sha256":"a"*64,"window_index":0,"window_count":1,"start_ms":0,"end_ms":4000,"decoded_ms":4000,"language":"en","raw":{"result":{"language":"en"}},"segments":[{"start_ms":1000,"end_ms":2000,"text":"hello world"}]}
            w.write_text(json.dumps(r))
            s=p/"test.srt";s.write_text("1\n00:00:01,000 --> 00:00:02,000\nHello world.\n你好。\n",encoding="utf8")
            with patch.object(q,"probe",return_value=(4000,"m4a")):
                result=q.compare({"media":str(media),"windows":[str(w)],"subtitle":str(s)})
                self.assertEqual(result["decoded_coverage"],"full")
                self.assertEqual(len(result["gaps"]),2)
                self.assertFalse(result["cues"][0]["needs_review"])
                r["decoded_ms"]=1000;w.write_text(json.dumps(r))
                with self.assertRaisesRegex(ValueError,"FULL_ASR_COVERAGE_INVALID"):q.full_summary({"media":str(media),"windows":[str(w)]})
                with self.assertRaisesRegex(ValueError,"FULL_ASR_WINDOW_COUNT"):q.full_summary({"media":str(media),"windows":[]})
    def test_publisher_numeric_conflict(self):
        self.assertTrue(q.publisher_numeric_conflict("call $4.40 to $4.50","call $440 to $450"))
        self.assertFalse(q.publisher_numeric_conflict("$1,200.00","$1200"))
        self.assertFalse(q.publisher_numeric_conflict("opening words","$450"))
    def test_publisher_plan_and_source_integrity(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp);media=p/"audio";media.write_bytes(b"synthetic")
            vid="DemoV3Test1";h=q.sha(media)
            raw={"events":[{"tStartMs":i*5000,"dDurationMs":5000,"segs":[{"utf8":"English segment "+str(i)}]} for i in range(24)]}
            original=json.dumps(raw).encode()
            c={"schema":"bbc-source-caption-v3","source_state":"PROVIDED_EN","kind":"human","status":"AVAILABLE","video_id":vid,"media_sha256":h,"format":"json3","raw":raw,"raw_base64":base64.b64encode(original).decode(),"raw_sha256":hashlib.sha256(original).hexdigest(),"source_evidence":{"metadata_field":"subtitles","video_id":vid,"native_language":"en-US","translated":False,"automatic":False}}
            cap=p/"caption.json";cap.write_text(json.dumps(c))
            req={"video_id":vid,"media":str(media),"caption":str(cap)}
            with patch.object(q,"probe",return_value=(120000,"m4a")):
                plan=q.publisher_plan(req)
                self.assertEqual(plan["status"],"READY")
                self.assertEqual([(x["start_ms"],x["end_ms"]) for x in plan["samples"]],[(0,15000),(52500,67500),(105000,120000)])
                c["source_evidence"]["automatic"]=True;cap.write_text(json.dumps(c))
                self.assertEqual(q.publisher_plan(req)["status"],"FALLBACK")
                c["source_evidence"]["automatic"]=False;c["raw_sha256"]="0"*64;cap.write_text(json.dumps(c))
                self.assertEqual(q.publisher_plan(req)["reason"],"CAPTION_RAW_HASH_MISMATCH")
    def test_source_probe_live_and_caption(self):
        vid="DemoV3Test1"
        info={"id":vid,"channel_id":"UCupvZG-5ko_eiXAupbDfxWw","live_status":"not_live","availability":"public","subtitles":{"en-US":[{"ext":"json3","url":"https://www.youtube.com/api/timedtext?v="+vid+"&lang=en-US"}]},"automatic_captions":{}}
        with patch.object(q,"run",side_effect=lambda *args:json.dumps(info).encode()):
            self.assertEqual(q.source_probe({"video_id":vid})["source_state"],"PROVIDED_EN")
            self.assertEqual(q.source_probe({"video_id":vid})["status"],"READY")
            info["live_status"]="is_live"
            self.assertEqual(q.source_probe({"video_id":vid})["status"],"RETRYABLE")
            info["live_status"]="is_upcoming"
            self.assertEqual(q.source_probe({"video_id":vid})["reason"],"LIVE_NOT_READY")
    def test_preflight(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)/"audio";p.write_bytes(b"abc")
            with patch.object(q,"probe",return_value=(4000,"m4a")):
                req={"media":str(p),"limits":{"artifact_bytes":10,"media_bytes":10,"publisher_configured":True}}
                self.assertEqual(q.preflight(req)["status"],"READY")
                req["limits"]["artifact_bytes"]=2
                self.assertEqual(q.preflight(req)["blockers"],["MEDIA_TOO_LARGE"])
    def test_preflight_full_decode_receipt_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)/"audio";p.write_bytes(b"abc")
            req={"media":str(p),"media_sha256":q.sha(p),"require_full_decode":True,"limits":{"artifact_bytes":10,"media_bytes":10,"publisher_configured":True}}
            with patch.object(q,"probe",return_value=(4000,"m4a")),patch.object(q,"run",return_value=b"") as run:
                result=q.preflight(req)
                self.assertTrue(result["full_decode"])
                self.assertEqual(result["media_sha256"],q.sha(p))
                self.assertIn("-xerror",run.call_args.args[0])
                self.assertIn("0:a",run.call_args.args[0])
            with patch.object(q,"probe",return_value=(4000,"m4a")),patch.object(q,"run",side_effect=RuntimeError("decode failed")):
                with self.assertRaisesRegex(RuntimeError,"decode failed"):q.preflight(req)
            with patch.object(q,"probe",return_value=(4000,"m4a")),patch.object(q,"run",side_effect=lambda *args:p.write_bytes(b"changed")):
                with self.assertRaisesRegex(ValueError,"MEDIA_CHANGED_DURING_DECODE"):q.preflight(req)
            with patch.object(q,"probe",return_value=(4000,"m4a")),patch.object(q,"run") as run:
                with self.assertRaisesRegex(ValueError,"MEDIA_HASH_MISMATCH"):q.preflight(req)
                run.assert_not_called()
                req["media_sha256"]=q.sha(p)
                req["require_full_decode"]=False
                self.assertFalse(q.preflight(req)["full_decode"])
                run.assert_not_called()
                req["require_full_decode"]=True
                req["limits"]["artifact_bytes"]=1
                self.assertFalse(q.preflight(req)["full_decode"])
                run.assert_not_called()
if __name__=="__main__":unittest.main()
