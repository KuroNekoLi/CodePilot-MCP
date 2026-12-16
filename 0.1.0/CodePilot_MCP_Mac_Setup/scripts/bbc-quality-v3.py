"""Deterministic, bounded BBC worker operations. Coordinator adapter owns all leases/IO.
This program never publishes, claims jobs, or declares semantic quality.
"""
import argparse, base64, hashlib, html, json, os, re, subprocess, sys, wave, difflib, tempfile
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from datetime import datetime, timezone

def sha(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()

def run(args, timeout=150, *, cwd=None):
    r=subprocess.run([str(a) for a in args], capture_output=True, timeout=timeout, cwd=cwd)
    if r.returncode:
        raise RuntimeError("TOOL_FAILED:"+Path(str(args[0])).name+":"+str(r.returncode))
    return r.stdout

def tool(name, default):
    return os.environ.get(name) or default

def probe(path):
    data=json.loads(run([tool("FFPROBE_PATH","ffprobe"),"-v","error","-show_entries","format=duration,format_name:stream=codec_type,codec_name","-of","json",path],60))
    duration=round(float(data["format"]["duration"])*1000)
    if not 1000<=duration<=21600000 or not any(s["codec_type"]=="audio" for s in data["streams"]):
        raise ValueError("INVALID_MEDIA")
    return duration, data["format"]["format_name"]

def preflight(r):
    p=Path(r["media"]);duration,fmt=probe(p)
    limits=r["limits"]
    cap=min(limits["artifact_bytes"],limits["media_bytes"],256*1024*1024)
    reasons=[]
    if p.stat().st_size>cap:reasons.append("MEDIA_TOO_LARGE")
    if not any(f in fmt.split(",") for f in ("mov","mp4","m4a")):reasons.append("MEDIA_FORMAT_UNSUPPORTED")
    # The central Publisher currently materializes the media as .m4a.
    if r.get("title_length",0)>limits.get("title_chars",80):reasons.append("TITLE_TOO_LONG_FOR_ELP_INDEX")
    if not limits["publisher_configured"]:reasons.append("PUBLISHER_NOT_CONFIGURED")
    media_sha=sha(p)
    if media_sha!=r.get("media_sha256",media_sha):
        raise ValueError("MEDIA_HASH_MISMATCH")
    full_decode=False
    if not reasons and r.get("require_full_decode") is True:
        run([tool("FFMPEG_PATH","ffmpeg"),"-nostdin","-v","error","-xerror","-i",p,"-map","0:a","-f","null","-"],220)
        if sha(p)!=media_sha:
            raise ValueError("MEDIA_CHANGED_DURING_DECODE")
        full_decode=True
    return dict(schema="bbc-publication-preflight-v3",media_sha256=media_sha,duration_ms=duration,format=fmt,media_bytes=p.stat().st_size,limits=limits,blockers=reasons,status="BLOCKED" if reasons else "READY",full_decode=full_decode)

def caption_words(data):
    out=[]
    last=-1
    for e in data.get("events",[]):
        for seg in e.get("segs",[]):
            text=seg.get("utf8","").strip()
            if not text:continue
            ms=int(e["tStartMs"])+int(seg.get("tOffsetMs",0))
            if ms<0:raise ValueError("CAPTION_TIME_INVALID")
            # Preserve raw events; words are triage only, not a forced alignment.
            out.append(dict(start_ms=ms,text=text))
    return out

def caption_text_events(raw):
    # Human-authored VTT/SRT may be the only accessible source format.
    # Preserve original bytes; coarse cue start times are explicitly not word alignment.
    def ms(t):
        parts=t.replace(",",".").split(":")
        if len(parts)==2:parts.insert(0,"0")
        h,m,s=parts
        return round((int(h)*3600+int(m)*60+float(s))*1000)
    events=[]
    for block in re.split(r"\n\s*\n",raw.decode("utf-8-sig").replace("\r\n","\n").strip()):
        lines=block.splitlines()
        time_index=next((i for i,l in enumerate(lines) if " --> " in l),None)
        if time_index is None:continue
        first,last=lines[time_index].split(" --> ",1)
        start,end=ms(first.strip()),ms(last.split()[0])
        text=html.unescape(re.sub(r"<[^>]*>","", " ".join(lines[time_index+1:]))).strip()
        if start<0 or end<=start:raise ValueError("CAPTION_TIME_INVALID")
        if text:events.append({"tStartMs":start,"dDurationMs":end-start,"segs":[{"utf8":text}]})
    return {"events":events}

def caption_source(info, vid):
    """Classify only native English tracks, never translated or ambiguous tracks."""
    if not isinstance(info,dict) or info.get("id")!=vid:
        return "UNKNOWN",None
    candidates={"human":[],"automatic":[]}
    uncertain=set()
    for kind,key in (("human","subtitles"),("automatic","automatic_captions")):
        tracks=info.get(key)
        if not isinstance(tracks,dict):
            uncertain.add(kind)
            continue
        for lang,formats in tracks.items():
            if not re.fullmatch(r"en(?:-[A-Za-z]{2,8})*",lang,re.I):
                continue
            if not isinstance(formats,list):
                uncertain.add(kind);continue
            for f in formats:
                if not isinstance(f,dict):
                    uncertain.add(kind);continue
                try:
                    u=urlsplit(f.get("url",""))
                    q=parse_qs(u.query,keep_blank_values=True)
                except (ValueError,TypeError):
                    uncertain.add(kind);continue
                if "tlang" in q:continue
                if u.scheme!="https" or u.hostname not in ("www.youtube.com","youtube.com") or u.path!="/api/timedtext" or q.get("v")!=[vid]:
                    uncertain.add(kind);continue
                if "kind" in q and kind=="human":
                    uncertain.add(kind);continue
                if kind=="automatic" and q.get("kind")!=["asr"]:
                    uncertain.add(kind);continue
                if len(q.get("lang",[]))!=1 or not re.fullmatch(r"en(?:-[A-Za-z]{2,8})*",q["lang"][0],re.I):
                    uncertain.add(kind);continue
                if f.get("ext") in ("json3","vtt","srt"):
                    candidates[kind].append((kind,lang,f,q["lang"][0]))
    for kind,state in (("human","PROVIDED_EN"),("automatic","AUTO_EN_ONLY")):
        if candidates[kind]:
            if kind=="automatic" and "human" in uncertain:return "UNKNOWN",None
            order={"json3":0,"vtt":1,"srt":2}
            return state,min(candidates[kind],key=lambda x:(order[x[2]["ext"]],x[1]))
        if kind in uncertain:return "UNKNOWN",None
    return "NO_EN",None

def source_probe(r):
    vid=r["video_id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}",vid):raise ValueError("INVALID_VIDEO")
    result=dict(schema="youtube-source-probe-v1",video_id=vid,source_state="UNKNOWN",queried_at=datetime.now(timezone.utc).isoformat())
    try:
        info=json.loads(run([tool("YT_DLP_PATH","yt-dlp"),"--ignore-config","--no-playlist","--skip-download","--no-warnings","--socket-timeout","15","--retries","1","--extractor-retries","0","--dump-single-json","--","https://youtu.be/"+vid],60))
        if info.get("id")!=vid:return dict(result,status="BLOCKED",reason="VIDEO_ID_MISMATCH")
        state,selected=caption_source(info,vid)
        result.update(channel_id=info.get("channel_id"),source_state=state,language=selected[1] if selected else None,live_status=info.get("live_status"),availability=info.get("availability"))
        if result["live_status"] in ("is_live","is_upcoming","post_live") or info.get("is_live") is True:return dict(result,status="RETRYABLE",reason="LIVE_NOT_READY")
        if result["live_status"] not in ("not_live","was_live"):return dict(result,status="RETRYABLE",reason="LIVE_STATUS_UNKNOWN")
        if result["availability"] not in (None,"public","unlisted"):return dict(result,status="BLOCKED",reason="SOURCE_NOT_PUBLIC")
        return dict(result,status="READY")
    except (RuntimeError,subprocess.TimeoutExpired,OSError,ValueError,TypeError,KeyError):
        return dict(result,status="RETRYABLE",reason="SOURCE_METADATA_UNAVAILABLE")


def captions(r):
    vid=r["video_id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}",vid):raise ValueError("INVALID_VIDEO")
    base=[tool("YT_DLP_PATH","yt-dlp"),"--ignore-config","--no-playlist","--skip-download","--no-warnings","--socket-timeout","15","--retries","1","--extractor-retries","0"]
    url="https://www.youtube.com/watch?v="+vid
    result=dict(schema="bbc-source-caption-v3",video_id=vid,media_sha256=r["media_sha256"],source_state="UNKNOWN",queried_at=datetime.now(timezone.utc).isoformat())
    try:
        info=json.loads(run(base+["--dump-single-json","--",url],60))
        state,selected=caption_source(info,vid)
        result["source_state"]=state
        if not selected:
            return dict(result,status="RETRYABLE" if state=="UNKNOWN" else "UNAVAILABLE",reason="SOURCE_UNCONFIRMED" if state=="UNKNOWN" else "NO_SUPPORTED_ENGLISH_CAPTION")
        kind,lang,track,native_lang=selected
        ext=track["ext"]
        result.update(kind=kind,language=lang,format=ext,source_evidence={"metadata_field":"subtitles" if kind=="human" else "automatic_captions","video_id":vid,"channel_id":info.get("channel_id"),"native_language":native_lang,"translated":False,"automatic":kind=="automatic"})
        # Download from the exact extracted track, without a second metadata lookup.
        # Keep the signed caption URL in scratch only, never in checkpoint/artifact.
        with tempfile.TemporaryDirectory(dir=r["scratch"]) as temp:
            output=Path(temp)/"caption.%(ext)s"
            info_path=Path(temp)/"info.json"
            exact={**info,"subtitles":{lang:[track]} if kind=="human" else {},"automatic_captions":{lang:[track]} if kind=="automatic" else {}}
            info_path.write_text(json.dumps(exact),encoding="utf8")
            run(base+["--load-info-json",info_path,"--write-subs" if kind=="human" else "--write-auto-subs","--sub-langs",lang,"--sub-format",ext,"-o",output],90)
            files=list(Path(temp).glob("*."+ext))
            if len(files)!=1 or files[0].stat().st_size>16*1024*1024:raise ValueError("CAPTION_FILE_INVALID")
            source_bytes=files[0].read_bytes()
            raw=json.loads(source_bytes) if ext=="json3" else caption_text_events(source_bytes)
            if not caption_words(raw):raise ValueError("CAPTION_EMPTY")
            return dict(result,status="AVAILABLE",raw_sha256=sha(files[0]),raw_base64=base64.b64encode(source_bytes).decode("ascii"),raw=raw)
    except (RuntimeError,subprocess.TimeoutExpired,OSError,ValueError,TypeError,KeyError) as e:
        return dict(result,status="RETRYABLE",reason=type(e).__name__)

def windows(duration):
    return [(max(0,s-2000),min(s+120000,duration)) for s in range(0,duration,120000)]

def model_paths(method):
    default=Path(os.environ.get("LOCALAPPDATA",str(Path.home()/".local/share")))/"CodePilotMCP"/"bbc-tools"
    if method=="turbo":return Path(os.environ["BBC_WHISPER_MODEL"])
    if method=="large-v3":return Path(os.environ.get("BBC_WHISPER_LARGE_V3_MODEL",str(default/"ggml-large-v3.bin")))
    if method=="qwen":return Path(os.environ.get("BBC_QWEN_MODEL",str(default/"qwen3-asr/Qwen3-ASR-1.7B")))
    raise ValueError("UNKNOWN_MODEL")

def model_identity(method, path):
    if method!="qwen":return sha(path)
    files=sorted(p for p in path.iterdir() if p.is_file() and p.suffix in (".json",".safetensors",".model",".txt",".jinja"))
    if not any(p.suffix==".safetensors" for p in files):raise ValueError("QWEN_WEIGHTS_MISSING")
    return hashlib.sha256(json.dumps([(p.name,sha(p)) for p in files],separators=(",",":")).encode()).hexdigest()

def qwen_infer(path, wav, lang):
    default=Path(os.environ.get("LOCALAPPDATA",str(Path.home()/".local/share")))/"CodePilotMCP"/"bbc-tools"/"qwen3-asr"/"venv"/("Scripts/python.exe" if os.name=="nt" else "bin/python")
    py=os.environ.get("BBC_QWEN_PYTHON",str(default))
    # Separate venv; no automatic package install/download. Auto language is None.
    qcode="""import os,sys,json,torch,importlib.metadata
os.environ['HF_HUB_OFFLINE']='1'
from qwen_asr import Qwen3ASRModel
torch.set_num_threads(8)
m=Qwen3ASRModel.from_pretrained(sys.argv[1],dtype=torch.float32,device_map='cpu',max_inference_batch_size=1,max_new_tokens=512,local_files_only=True)
r=m.transcribe(audio=sys.argv[2],language=None if sys.argv[3]=='auto' else sys.argv[3])[0]
print(json.dumps({'text':r.text,'language':r.language,'qwen_asr_version':importlib.metadata.version('qwen-asr'),'torch_version':torch.__version__},ensure_ascii=True))
"""
    name={"en":"English","tl":"Filipino","auto":"auto"}.get(lang,lang)
    return json.loads(run([py,"-X","utf8","-c",qcode,path,wav,name],150).decode().splitlines()[-1])

def recognize(r):
    media=Path(r["media"]);duration,_=probe(media)
    method=r.get("method","turbo");language=r.get("language","en")
    full=r["op"]=="full-window"
    if full:
        plan=windows(duration);idx=r["window_index"]
        if not 0<=idx<len(plan):raise ValueError("WINDOW_INDEX_INVALID")
        start,end=plan[idx]
        if method!="turbo":raise ValueError("FULL_PASS_PRIMARY_ONLY")
    else:
        start,end=r["start_ms"],r["end_ms"];idx=None
        if not 0<=start<end<=duration or end-start>60000:raise ValueError("TARGET_WINDOW_INVALID")
    model=model_paths(method);identity=model_identity(method,model)
    import time
    with tempfile.TemporaryDirectory(dir=r["scratch"]) as tmp:
        wav=Path(tmp)/"window.wav"
        run([tool("FFMPEG_PATH","ffmpeg"),"-v","error","-xerror","-y","-ss",str(start/1000),"-i",media,"-t",str((end-start)/1000),"-ar","16000","-ac","1","-c:a","pcm_s16le",wav],90)
        with wave.open(str(wav)) as w:decoded=round(w.getnframes()*1000/w.getframerate())
        if decoded<end-start-100:raise ValueError("DECODED_COVERAGE_INCOMPLETE")
        wav_hash=sha(wav);t=time.monotonic()
        if method=="qwen":
            raw=qwen_infer(model,wav,language);segments=[] # Qwen without aligner is text-only.
        else:
            output=Path(tmp)/"asr.json"
            run([tool("BBC_WHISPER_PATH","whisper-cli"),"-m",model.absolute(),"-f",wav.absolute(),"-l",language,"-t","8","-ng","-oj","-of","asr"],150,cwd=tmp)
            if not output.is_file() or output.is_symlink():raise RuntimeError("WHISPER_JSON_OUTPUT_MISSING")
            if not 0<output.stat().st_size<=8*1024*1024:raise ValueError("WHISPER_JSON_OUTPUT_INVALID")
            raw=json.loads(output.read_bytes())
            if not isinstance(raw,dict) or not isinstance(raw.get("transcription"),list):raise ValueError("WHISPER_JSON_OUTPUT_INVALID")
            segments=[dict(start_ms=start+int(x["offsets"]["from"]),end_ms=start+int(x["offsets"]["to"]),text=x["text"]) for x in raw["transcription"]]
            if any(not start<=x["start_ms"]<=x["end_ms"]<=end+100 for x in segments):raise ValueError("ASR_OFFSETS_INVALID")
        return dict(schema="bbc-asr-evidence-v3",media_sha256=sha(media),kind="full" if full else "targeted",method=method,model_sha256=identity,model_name=model.name,language=language,window_index=idx,window_count=len(plan) if full else None,start_ms=start,end_ms=end,decoded_ms=decoded,wav_sha256=wav_hash,elapsed_seconds=round(time.monotonic()-t,3),segments=segments,raw=raw,issue_id=r.get("issue_id"))

def parse_srt(path):
    def ms(x):
        h,m,s=x.replace(",",".").split(":");return round((int(h)*3600+int(m)*60+float(s))*1000)
    out=[]
    for b in re.split(r"\n\s*\n",Path(path).read_text(encoding="utf-8-sig").strip()):
        lines=b.splitlines();a,z=lines[1].split(" --> ");out.append(dict(cue=int(lines[0]),start_ms=ms(a),end_ms=ms(z),english=lines[2],chinese="\n".join(lines[3:])))
    return out

def words(t):return re.findall(r"[\w']+",t.lower())

def full_summary(r):
    media=Path(r["media"]);duration,_=probe(media);h=sha(media)
    entries=[(p,json.loads(Path(p).read_bytes())) for p in r["windows"]]
    plan=windows(duration)
    if len(entries)!=len(plan):raise ValueError("FULL_ASR_WINDOW_COUNT")
    entries.sort(key=lambda x:x[1]["window_index"])
    segments=[];manifest=[];identities=set()
    for i,((p,item),(a,b)) in enumerate(zip(entries,plan)):
        if item["schema"]!="bbc-asr-evidence-v3" or item["media_sha256"]!=h or item["kind"]!="full" or item["method"]!="turbo" or item["window_index"]!=i or item["start_ms"]!=a or item["end_ms"]!=b or item["window_count"]!=len(plan) or item["decoded_ms"]<b-a-100:raise ValueError("FULL_ASR_COVERAGE_INVALID")
        if not re.fullmatch(r"[a-f0-9]{64}",item["model_sha256"]):raise ValueError("ASR_MODEL_IDENTITY_INVALID")
        identities.add(item["model_sha256"])
        if any(not a<=x["start_ms"]<=x["end_ms"]<=b+100 for x in item["segments"]):raise ValueError("ASR_OFFSETS_INVALID")
        # Keep raw overlap; review segment timestamps rather than joining text blindly.
        segments.extend({**s,"window_index":i,"language":item.get("language"),"detected_language":item.get("raw",{}).get("result",{}).get("language")} for s in item["segments"])
        manifest.append({"window_index":i,"start_ms":a,"end_ms":b,"decoded_ms":item["decoded_ms"],"sha256":sha(p),"language":item["language"],"model_sha256":item["model_sha256"]})
    if len(identities)!=1:raise ValueError("ASR_PRIMARY_MODEL_CHANGED")
    return dict(schema="bbc-full-asr-summary-v3",media_sha256=h,duration_ms=duration,windows=manifest,segments=segments,decoded_coverage="full",limitations="Every input window decoded; no guarantee all speech was recognized. Review language changes and gaps.")

def compare(r):
    summary=full_summary(r);duration=summary["duration_ms"];h=summary["media_sha256"];segments=summary["segments"]
    cues=parse_srt(r["subtitle"])
    caption=None
    if r.get("caption"):
        c=json.loads(Path(r["caption"]).read_bytes())
        if c["media_sha256"]!=h:raise ValueError("CAPTION_MEDIA_MISMATCH")
        if c["status"]=="AVAILABLE":
            original=base64.b64decode(c["raw_base64"],validate=True)
            if hashlib.sha256(original).hexdigest()!=c["raw_sha256"]:raise ValueError("CAPTION_RAW_HASH_MISMATCH")
            parsed=json.loads(original) if c["format"]=="json3" else caption_text_events(original)
            if parsed!=c["raw"]:raise ValueError("CAPTION_RAW_CONTENT_MISMATCH")
            caption=caption_words(parsed)
    rows=[]
    for cue in cues:
        a,b=cue["start_ms"],cue["end_ms"];over=[x for x in segments if min(b,x["end_ms"])>max(a,x["start_ms"])]
        src=[x for x in caption or [] if a<=x["start_ms"]<b]
        x=words(cue["english"]);y=words(" ".join(z["text"] for z in over))
        match=difflib.SequenceMatcher(None,x,y,autojunk=False).find_longest_match().size/max(1,len(x))
        source_match=None
        if caption is not None:
            source_match=round(difflib.SequenceMatcher(None,x,words(" ".join(z["text"] for z in src)),autojunk=False).ratio(),3)
        rows.append({**cue,"asr":over,"source":src,"lexical_support":round(match,3),"source_similarity":source_match,"needs_review":not over or match<0.5 or (source_match is not None and source_match<0.5) or any(s.get("detected_language") not in (None,"en") for s in over)})
    gaps=[]
    prev=0
    for cue in cues:
        if cue["start_ms"]>prev:gaps.append([prev,cue["start_ms"]])
        prev=max(prev,cue["end_ms"])
    if duration>prev:gaps.append([prev,duration])
    # Flag gaps with evidence; do not infer silence from absence.
    gap_rows=[dict(start_ms=a,end_ms=b,asr=[s for s in segments if min(b,s["end_ms"])>max(a,s["start_ms"])],source=[s for s in caption or [] if a<=s["start_ms"]<b]) for a,b in gaps if b>a]
    return dict(schema="bbc-full-comparison-v3",media_sha256=h,subtitle_sha256=sha(r["subtitle"]),window_sha256=[w["sha256"] for w in summary["windows"]],caption_sha256=sha(r["caption"]) if r.get("caption") else None,duration_ms=duration,decoded_coverage="full",cues=rows,gaps=gap_rows,limitations="Lexical triage only; review full bilingual context, language changes, omissions, attribution, and gaps. No WER or semantic acceptance.")

def publisher_caption_segments(r):
    c=json.loads(Path(r["caption"]).read_bytes())
    if c.get("schema")!="bbc-source-caption-v3" or c.get("source_state")!="PROVIDED_EN" or c.get("kind")!="human" or c.get("status")!="AVAILABLE" or c.get("video_id")!=r["video_id"] or c.get("media_sha256")!=sha(r["media"]):
        raise ValueError("PUBLISHER_SOURCE_INVALID")
    e=c.get("source_evidence",{})
    if e.get("metadata_field")!="subtitles" or e.get("video_id")!=r["video_id"] or e.get("translated") is not False or e.get("automatic") is not False or not re.fullmatch(r"en(?:-[A-Za-z]{2,8})*",e.get("native_language",""),re.I):
        raise ValueError("PUBLISHER_SOURCE_UNCONFIRMED")
    original=base64.b64decode(c["raw_base64"],validate=True)
    if hashlib.sha256(original).hexdigest()!=c["raw_sha256"]:raise ValueError("CAPTION_RAW_HASH_MISMATCH")
    parsed=json.loads(original) if c["format"]=="json3" else caption_text_events(original)
    if parsed!=c["raw"]:raise ValueError("CAPTION_RAW_CONTENT_MISMATCH")
    duration,_=probe(r["media"])
    segments=[]
    prev_start=-1;prev_end=-1;prev_text=None
    for event in parsed.get("events",[]):
        text="".join(x.get("utf8","") for x in event.get("segs",[])).strip()
        if not text:continue
        start=event.get("tStartMs");length=event.get("dDurationMs")
        if type(start) is not int or type(length) is not int or start<0 or length<=0:raise ValueError("PUBLISHER_CAPTION_TIME_INVALID")
        end=start+length
        if start<prev_start or start>=duration or start<prev_end-300 or end>duration+1000:raise ValueError("PUBLISHER_CAPTION_TIMELINE_INVALID")
        normalized=" ".join(words(text))
        if not normalized or "\ufffd" in text:raise ValueError("PUBLISHER_CAPTION_TEXT_INVALID")
        if normalized==prev_text:raise ValueError("PUBLISHER_CAPTION_DUPLICATE_CUE")
        segments.append(dict(start_ms=start,end_ms=min(end,duration),text=text))
        prev_start,prev_end,prev_text=start,end,normalized
    if not segments or not any(re.search(r"[A-Za-z]",x["text"]) for x in segments):raise ValueError("PUBLISHER_CAPTION_EMPTY")
    return duration,segments

def publisher_plan(r):
    result=dict(schema="bbc-publisher-caption-plan-v1",media_sha256=sha(r["media"]),video_id=r["video_id"],caption_sha256=sha(r["caption"]))
    try:
        duration,segments=publisher_caption_segments(r)
        # V3 uses 120s coverage windows and flags subtitle gaps above 10s.
        # Sample boundaries and each window's interior; inspect all long gaps.
        # Sampling is corroboration, not full audio recognition.
        width=15000
        spans=[(0,min(width,duration)),(max(0,duration-width),duration)]
        for a,b in windows(duration):
            center=(a+b)//2
            start=max(a,min(center-width//2,b-width))
            spans.append((start,min(b,start+width)))
        prev=0
        for c in segments+[{"start_ms":duration,"end_ms":duration}]:
            if c["start_ms"]-prev>10000:
                a,b=max(0,prev-2000),min(duration,c["start_ms"]+2000)
                if b-a>60000:raise ValueError("PUBLISHER_CAPTION_LONG_GAP")
                spans.append((a,b))
            prev=max(prev,c["end_ms"])
        merged=[]
        for a,b in sorted(set(spans)):
            if merged and a<=merged[-1][1]:
                merged[-1]=(merged[-1][0],max(b,merged[-1][1]))
            else:merged.append((a,b))
        if len(merged)>180 or sum(b-a for a,b in merged)>=duration or any(b-a>60000 for a,b in merged):
            raise ValueError("PUBLISHER_CAPTION_NO_BOUNDED_FAST_PATH")
        return dict(result,status="READY",duration_ms=duration,segments=segments,samples=[dict(index=i,start_ms=a,end_ms=b) for i,(a,b) in enumerate(merged)])
    except (ValueError,TypeError,KeyError,OSError) as exc:
        return dict(result,status="FALLBACK",reason=str(exc) if isinstance(exc,ValueError) else type(exc).__name__)

def publisher_numeric_conflict(source,recognized):
    # Currency amounts can be materially different despite high lexical similarity.
    # Both sides must contain an explicit amount; boundary-only omissions are reviewed separately.
    from decimal import Decimal
    def amounts(text):
        return {(symbol,Decimal(value.replace(",",""))) for symbol,value in re.findall(r"([$€£])\s*(\d[\d,]*(?:\.\d+)?)",text)}
    a,b=amounts(source),amounts(recognized)
    return bool(a and b and a!=b)


def publisher_sample(r):
    plan=publisher_plan(r)
    if plan["status"]!="READY" or plan!=json.loads(Path(r["plan"]).read_bytes()):raise ValueError("PUBLISHER_PLAN_STALE")
    sample=plan["samples"][r["window_index"]]
    evidence=recognize({**r,"op":"targeted","method":"turbo","language":"auto","start_ms":sample["start_ms"],"end_ms":sample["end_ms"],"issue_id":"publisher-sample-"+str(sample["index"])})
    a,b=sample["start_ms"],sample["end_ms"]
    source=[x for x in plan["segments"] if x["start_ms"]<b and x["end_ms"]>a]
    text=" ".join(x["text"] for x in evidence["segments"])
    x=words(" ".join(z["text"] for z in source));y=words(text)
    similarity=difflib.SequenceMatcher(None,x,y,autojunk=False).ratio() if x or y else 1.0
    language=evidence.get("raw",{}).get("result",{}).get("language")
    numeric_conflict=publisher_numeric_conflict(" ".join(z["text"] for z in source),text)
    return dict(schema="bbc-publisher-caption-sample-v1",numeric_conflict=numeric_conflict,media_sha256=plan["media_sha256"],video_id=plan["video_id"],caption_sha256=plan["caption_sha256"],plan_sha256=sha(r["plan"]),index=sample["index"],start_ms=a,end_ms=b,source=source,asr=evidence,lexical_similarity=round(similarity,3),needs_review=numeric_conflict or similarity<0.5 or (language not in (None,"en") and bool(y)))

def publisher_compare(r):
    duration,segments=publisher_caption_segments(r)
    cues=parse_srt(r["subtitle"]);rows=[];gaps=[];prev=0
    for cue in cues:
        a,b=cue["start_ms"],cue["end_ms"]
        if a>prev:gaps.append([prev,a])
        prev=max(prev,b)
        source=[x for x in segments if x["start_ms"]<b and x["end_ms"]>a]
        x=words(cue["english"]);y=words(" ".join(z["text"] for z in source))
        similarity=difflib.SequenceMatcher(None,x,y,autojunk=False).ratio()
        rows.append({**cue,"source":source,"source_similarity":round(similarity,3),"needs_review":not source or similarity<0.5})
    if duration>prev:gaps.append([prev,duration])
    gap_rows=[dict(start_ms=a,end_ms=b,source=[x for x in segments if x["start_ms"]<b and x["end_ms"]>a]) for a,b in gaps if b>a]
    source_rows=[]
    for i,c in enumerate(segments):
        overlapping=[x for x in cues if x["start_ms"]<c["end_ms"] and x["end_ms"]>c["start_ms"]]
        similarity=difflib.SequenceMatcher(None,words(c["text"]),words(" ".join(x["english"] for x in overlapping)),autojunk=False).ratio()
        source_rows.append(dict(index=i,source=c,cues=[x["cue"] for x in overlapping],similarity=round(similarity,3),needs_review=not overlapping or similarity<0.5))
    return dict(schema="bbc-publisher-caption-comparison-v1",source_rows=source_rows,media_sha256=sha(r["media"]),video_id=r["video_id"],subtitle_sha256=sha(r["subtitle"]),caption_sha256=sha(r["caption"]),gate_sha256=r["gate_sha256"],duration_ms=duration,coverage="complete_source_caption_with_sampled_audio",cues=rows,gaps=gap_rows,limitations="Publisher captions corroborated by bounded audio samples; not full ASR. Review all source cues, omitted speech risks and bilingual meaning.")

def main():
    p=argparse.ArgumentParser();p.add_argument("request");p.add_argument("output");args=p.parse_args()
    r=json.loads(Path(args.request).read_bytes())
    f={"source-probe":source_probe,"preflight":preflight,"captions":captions,"full-window":recognize,"full-summary":full_summary,"targeted":recognize,"compare":compare,"publisher-plan":publisher_plan,"publisher-sample":publisher_sample,"publisher-compare":publisher_compare}[r["op"]]
    result=f(r)
    out=Path(args.output);tmp=out.with_suffix(".tmp")
    tmp.write_text(json.dumps(result,ensure_ascii=False,separators=(",",":")),encoding="utf8");os.replace(tmp,out)
    print(json.dumps({"schema":result["schema"],"sha256":sha(out),"bytes":out.stat().st_size}))
if __name__=="__main__":main()
