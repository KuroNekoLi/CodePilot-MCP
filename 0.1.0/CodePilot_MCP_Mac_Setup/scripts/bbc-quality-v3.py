"""Deterministic, bounded BBC worker operations. Coordinator adapter owns all leases/IO.
This program never publishes, claims jobs, or declares semantic quality.
"""
import argparse, base64, hashlib, html, json, os, re, subprocess, sys, wave, difflib, tempfile
from pathlib import Path

def sha(path):
    with Path(path).open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def run(args, timeout=150):
    r=subprocess.run([str(a) for a in args], capture_output=True, timeout=timeout)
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
    # Full decode is independently required by existing DOWNLOAD and CONTENT_VALIDATION.
    return dict(schema="bbc-publication-preflight-v3",media_sha256=sha(p),duration_ms=duration,format=fmt,media_bytes=p.stat().st_size,limits=limits,blockers=reasons,status="BLOCKED" if reasons else "READY")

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

def captions(r):
    vid=r["video_id"]
    if not re.fullmatch(r"[A-Za-z0-9_-]{11}",vid):raise ValueError("INVALID_VIDEO")
    base=[tool("YT_DLP_PATH","yt-dlp"),"--ignore-config","--no-playlist","--skip-download","--no-warnings","--socket-timeout","15","--retries","1","--extractor-retries","0"]
    url="https://www.youtube.com/watch?v="+vid
    try:
        info=json.loads(run(base+["--dump-single-json","--",url],60))
        if info.get("id")!=vid:raise ValueError("CAPTION_VIDEO_MISMATCH")
        selected=None
        for kind,key in [("human","subtitles"),("automatic","automatic_captions")]:
            langs=info.get(key) or {}
            for lang in ("en-orig","en","en-GB","en-US"):
                for ext in ("json3","vtt","srt"):
                    if any(x.get("ext")==ext for x in langs.get(lang,[])):
                        selected=(kind,lang,ext);break
                if selected:break
            if selected:break
        if not selected:return dict(schema="bbc-source-caption-v3",video_id=vid,media_sha256=r["media_sha256"],status="UNAVAILABLE",reason="NO_SUPPORTED_ENGLISH_CAPTION")
        kind,lang,ext=selected
        with tempfile.TemporaryDirectory(dir=r["scratch"]) as temp:
            output=Path(temp)/"caption.%(ext)s"
            run(base+["--write-subs" if kind=="human" else "--write-auto-subs","--sub-langs",lang,"--sub-format",ext,"-o",output,"--",url],90)
            files=list(Path(temp).glob("*."+ext))
            if len(files)!=1 or files[0].stat().st_size>16*1024*1024:raise ValueError("CAPTION_FILE_INVALID")
            source_bytes=files[0].read_bytes()
            raw=json.loads(source_bytes) if ext=="json3" else caption_text_events(source_bytes)
            if not caption_words(raw):raise ValueError("CAPTION_EMPTY")
            return dict(schema="bbc-source-caption-v3",video_id=vid,media_sha256=r["media_sha256"],status="AVAILABLE",kind=kind,language=lang,format=ext,raw_sha256=sha(files[0]),raw_base64=base64.b64encode(source_bytes).decode("ascii"),raw=raw)
    except (RuntimeError,subprocess.TimeoutExpired,FileNotFoundError) as e:
        return dict(schema="bbc-source-caption-v3",video_id=vid,media_sha256=r["media_sha256"],status="RETRYABLE",reason=type(e).__name__)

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
            base=Path(tmp)/"asr"
            run([tool("BBC_WHISPER_PATH","whisper-cli"),"-m",model,"-f",wav,"-l",language,"-t","8","-ng","-oj","-of",base],150)
            raw=json.loads(base.with_suffix(".json").read_bytes())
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

def main():
    p=argparse.ArgumentParser();p.add_argument("request");p.add_argument("output");args=p.parse_args()
    r=json.loads(Path(args.request).read_bytes())
    f={"preflight":preflight,"captions":captions,"full-window":recognize,"full-summary":full_summary,"targeted":recognize,"compare":compare}[r["op"]]
    result=f(r)
    out=Path(args.output);tmp=out.with_suffix(".tmp")
    tmp.write_text(json.dumps(result,ensure_ascii=False,separators=(",",":")),encoding="utf8");os.replace(tmp,out)
    print(json.dumps({"schema":result["schema"],"sha256":sha(out),"bytes":out.stat().st_size}))
if __name__=="__main__":main()
