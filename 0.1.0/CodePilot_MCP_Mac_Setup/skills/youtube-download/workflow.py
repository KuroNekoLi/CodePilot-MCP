"""Bounded YouTube discovery and authorized downloads."""
import argparse,csv,hashlib,json,os,re,shutil,subprocess,tempfile,io
from contextlib import contextmanager
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit,parse_qs
ID=re.compile(r"[A-Za-z0-9_-]{11}")
HOSTS={"youtube.com","www.youtube.com","m.youtube.com","youtu.be"}
def url(i):
    if not ID.fullmatch(i): raise ValueError("invalid ID")
    return "https://www.youtube.com/watch?v="+i
def video_id(v):
    v=v.strip()
    if ID.fullmatch(v): return v
    p=urlsplit(v)
    if p.scheme!="https" or p.netloc not in HOSTS: raise ValueError("YouTube HTTPS only")
    parts=p.path.strip("/").split("/")
    i=parts[0] if p.netloc=="youtu.be" and len(parts)==1 else parse_qs(p.query).get("v",[""])[0] if p.path=="/watch" else parts[1] if len(parts)==2 and parts[0] in ("shorts","live","embed") else ""
    if not ID.fullmatch(i): raise ValueError("invalid video URL")
    return i
def source(v):
    p=urlsplit(v)
    if p.scheme!="https" or p.netloc not in HOSTS: raise ValueError("YouTube HTTPS only")
    if p.path=="/playlist" and parse_qs(p.query).get("list"): return v
    if re.fullmatch(r"/(?:@[^/]+|(?:channel|c|user)/[^/]+)/videos/?",p.path): return v
    raise ValueError("explicit channel /videos or playlist URL required")
def atomic(p,data):
    if p.is_symlink(): raise ValueError("symlink output refused")
    with tempfile.NamedTemporaryFile(dir=p.parent,delete=False) as f:
        t=Path(f.name)
        try:
            f.write(data); f.flush(); os.fsync(f.fileno()); f.close(); os.replace(t,p)
        finally: t.unlink(missing_ok=True)
@contextmanager
def exclusive_lock(path):
    if path.is_symlink(): raise ValueError("symlink lock refused")
    fd=os.open(path,os.O_CREAT|os.O_RDWR|getattr(os,"O_NOFOLLOW",0),0o600)
    with os.fdopen(fd,"r+b") as lock:
        if os.name=="nt":
            import msvcrt
            lock.seek(0,os.SEEK_END)
            if lock.tell()==0: lock.write(b"\0"); lock.flush()
            lock.seek(0)
            try: msvcrt.locking(lock.fileno(),msvcrt.LK_NBLCK,1)
            except OSError: raise RuntimeError("download already in progress") from None
            try: yield
            finally:
                lock.seek(0); msvcrt.locking(lock.fileno(),msvcrt.LK_UNLCK,1)
        else:
            import fcntl
            try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except OSError: raise RuntimeError("download already in progress") from None
            try: yield
            finally: fcntl.flock(lock,fcntl.LOCK_UN)
def unique(values): return list(dict.fromkeys(values))
def launcher_tool_override(key):
    if os.name=="nt":
        base=Path(os.environ["APPDATA"]) if os.environ.get("APPDATA") else Path.home()/"AppData"/"Roaming"
        config=base/"CodePilotMCP"/"config.json"
    elif __import__("sys").platform=="darwin":
        config=Path.home()/"Library"/"Application Support"/"CodePilotMCP"/"config.json"
    else: return None
    if not config.exists(): return None
    try:
        value=json.loads(config.read_text(encoding="utf-8-sig")).get("env",{}).get(key)
        if value is not None and not isinstance(value,str): raise ValueError()
        return value or None
    except (OSError,ValueError,AttributeError):
        raise RuntimeError("invalid CodePilot tool configuration") from None

def tool(n):
    override={"yt-dlp":"YT_DLP_PATH","ffmpeg":"FFMPEG_PATH","ffprobe":"FFPROBE_PATH"}.get(n)
    configured=(os.environ.get(override) or launcher_tool_override(override)) if override else None
    if configured:
        p=shutil.which(configured)
        if p: return str(Path(p).resolve())
        candidate=Path(configured).expanduser()
        if candidate.is_file(): return str(candidate.resolve())
        raise RuntimeError(f"{override} is set but its executable was not found: {configured}")
    p=shutil.which(n) or next((str(Path(d)/n) for d in ("/opt/homebrew/bin","/usr/local/bin") if (Path(d)/n).is_file()),None)
    if not p: raise RuntimeError(n+" not installed")
    return p
def cmd(*args,timeout=None):
    return subprocess.run(args,capture_output=True,text=True,encoding="utf-8",errors="replace",timeout=timeout)
def probe(p,mode):
    if p.is_symlink() or not p.is_file() or not p.stat().st_size: return False
    r=cmd(tool("ffprobe"),"-v","error","-show_streams","-show_format","-of","json",str(p),timeout=60)
    try:
        d=json.loads(r.stdout); types={s["codec_type"] for s in d["streams"]}
        return r.returncode==0 and float(d["format"]["duration"])>0 and ("video" if mode=="mp4" else "audio") in types
    except (KeyError,ValueError,TypeError): return False
def sha(p):
    h=hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda:f.read(1048576),b""): h.update(b)
    return h.hexdigest()

def discover(src,start,limit):
    r=cmd(tool("yt-dlp"),"--ignore-config","--flat-playlist","--lazy-playlist","--playlist-items",f"{start}:{start+limit-1}","--socket-timeout","15","--retries","2","--print","%(id)s","--",source(src),timeout=300)
    ids=unique(i for i in r.stdout.splitlines() if ID.fullmatch(i))
    return ids,r.returncode==0 and len(ids)==limit
def read_ids(p):
    return unique(video_id(i) for i in p.read_text(encoding="utf-8-sig").splitlines() if i.strip())
def links(p,ids):
    old=read_ids(p) if p.exists() else []
    atomic(p,("".join(url(i)+"\n" for i in unique(ids+old))).encode())
def download(i,dest,mode,timeout,decode):
    try:
        candidates=[p for p in dest.iterdir() if p.name.endswith(f"[{i}].{mode}")]
        if len(candidates)>1: raise ValueError("ambiguous existing files")
        if candidates:
            p=candidates[0]
            if not probe(p,mode): raise ValueError("existing file invalid; no overwrite")
            status="SKIPPED_VERIFIED"
        else:
            stage=dest/".youtube-parts"/i
            if stage.is_symlink() or stage.parent.is_symlink(): raise ValueError("unsafe staging")
            stage.mkdir(parents=True,exist_ok=True,mode=0o700)
            args=[tool("yt-dlp"),"--ignore-config","--no-playlist","--continue","--no-overwrites","--socket-timeout","15","--retries","3","--fragment-retries","3","--ffmpeg-location",str(Path(tool("ffmpeg")).parent),"-o",str(stage/"%(title).160B [%(id)s].%(ext)s")]
            args+=["-f","bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]","--merge-output-format","mp4"] if mode=="mp4" else ["-f","bestaudio[ext=m4a]/bestaudio","-x","--audio-format",mode]
            r=cmd(*args,"--",url(i),timeout=timeout)
            files=[p for p in stage.iterdir() if p.name.endswith(f"[{i}].{mode}")]
            if r.returncode or len(files)!=1 or not probe(files[0],mode): raise RuntimeError("download or media verification failed (exit "+str(r.returncode)+")")
            p=files[0]; status="DOWNLOADED"
        if decode:
            r=cmd(tool("ffmpeg"),"-v","error","-xerror","-i",str(p),"-f","null","-",timeout=timeout)
            if r.returncode: raise RuntimeError("full decode failed")
        digest=sha(p)
        if status=="DOWNLOADED":
            final=dest/p.name
            os.link(p,final); p.unlink(); p=final
        return dict(video_id=i,url=url(i),status=status,path=str(p),sha256=digest,full_decode=decode)
    except Exception as e:
        return dict(video_id=i,url=url(i),status="DOWNLOAD_FAILED",error=type(e).__name__+": "+str(e)[:300])
def progress(p,results,root):
    fields=["index","video_id","url","audio","subtitle","status","notes"]
    rows=[]
    if p.exists():
        with p.open(encoding="utf-8-sig",newline="") as f:
            reader=csv.DictReader(f)
            if reader.fieldnames!=fields: raise ValueError("unrecognized CSV schema")
            rows=list(reader)
    index=max((int(r["index"]) for r in rows),default=0)
    lookup={r["video_id"]:r for r in rows}
    if len(lookup)!=len(rows): raise ValueError("duplicate CSV IDs")
    for result in results:
        i=result["video_id"]
        r=lookup.get(i)
        if r and r["status"] not in ("DOWNLOAD_PENDING","DOWNLOAD_FAILED","DOWNLOADED"): continue
        if r and r["audio"] and r["status"]=="DOWNLOADED": continue
        if not r:
            index+=1; r=dict.fromkeys(fields,""); r.update(index=index,video_id=i,url=url(i)); rows.append(r)
        ok=result["status"]!="DOWNLOAD_FAILED"
        r.update(audio=str(Path(result["path"]).relative_to(root)) if ok else "",status="DOWNLOADED" if ok else "DOWNLOAD_FAILED",notes="Media probe passed; subtitle pending" if ok else result["error"])
    buf=io.StringIO(newline=""); w=csv.DictWriter(buf,fieldnames=fields); w.writeheader(); w.writerows(rows); atomic(p,buf.getvalue().encode("utf-8-sig"))

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest="action",required=True)
    d=sub.add_parser("discover"); d.add_argument("source"); d.add_argument("--start",type=int,default=1); d.add_argument("--limit",type=int,default=100); d.add_argument("--links",type=Path); d.add_argument("--checkpoint",type=Path)
    d=sub.add_parser("download"); d.add_argument("videos",nargs="*"); d.add_argument("--input",type=Path); d.add_argument("--dest",type=Path,required=True); d.add_argument("--format",choices=["m4a","mp3","mp4"],default="m4a"); d.add_argument("--workers",type=int,default=3); d.add_argument("--timeout",type=int,default=1800); d.add_argument("--links",type=Path); d.add_argument("--progress",type=Path); d.add_argument("--root",type=Path); d.add_argument("--report",type=Path); d.add_argument("--full-decode",action="store_true")
    sub.add_parser("check-tools")
    a=parser.parse_args()
    if a.action=="check-tools":
        result={}
        for n in ("yt-dlp","ffmpeg","ffprobe"):
            try:
                p=tool(n); r=cmd(p,"--version" if n=="yt-dlp" else "-version",timeout=10)
                result[n]={"ok":r.returncode==0,"path":p,"version":r.stdout.splitlines()[0] if r.stdout else ""}
            except (OSError,RuntimeError,subprocess.SubprocessError) as e: result[n]={"ok":False,"error":str(e)}
        print(json.dumps(result,ensure_ascii=False))
        return 0 if all(v["ok"] for v in result.values()) else 2
    if a.action=="discover":
        src=source(a.source)
        if not 1<=a.start or not 1<=a.limit<=5000: parser.error("invalid page range")
        start=a.start
        if a.checkpoint and a.checkpoint.exists():
            st=json.loads(a.checkpoint.read_text())
            if st["source"]!=src: parser.error("checkpoint source mismatch")
            start=st["next_start"]
        ids,full=discover(src,start,a.limit)
        old=set(read_ids(a.links)) if a.links and a.links.exists() else set()
        if a.links and ids: links(a.links,ids)
        if a.checkpoint and full:
            atomic(a.checkpoint,json.dumps(dict(source=src,next_start=start+len(ids))).encode())
        print(json.dumps(dict(ids=ids,new_ids=[i for i in ids if i not in old],start=start,full_batch=full,next_start=start+len(ids),complete_unverified=not full),ensure_ascii=False))
        return 0 if full else 2
    if not 1<=a.workers<=3 or a.timeout<60: parser.error("workers 1-3; timeout >=60")
    ids=unique([video_id(v) for v in a.videos]+(read_ids(a.input) if a.input else []))
    if not ids: parser.error("no video IDs")
    if a.dest.is_symlink(): parser.error("symlink destination")
    dest=a.dest.resolve(); root=(a.root or dest).resolve()
    if a.progress and (a.format=="mp4" or not dest.is_relative_to(root)): parser.error("CSV requires audio destination under root")
    dest.mkdir(parents=True,exist_ok=True)
    for t in ("yt-dlp","ffmpeg","ffprobe"): tool(t)
    if a.links: links(a.links,ids)
    if a.progress and a.progress.exists():
        with a.progress.open(encoding="utf-8-sig",newline="") as f:
            if csv.DictReader(f).fieldnames!=["index","video_id","url","audio","subtitle","status","notes"]: parser.error("unrecognized CSV schema")
    lockpath=dest/".youtube-download.lock"
    with exclusive_lock(lockpath):
        results=[]
        with ThreadPoolExecutor(max_workers=a.workers) as pool:
            for result in pool.map(lambda i:download(i,dest,a.format,a.timeout,a.full_decode),ids):
                results.append(result)
                if a.progress: progress(a.progress,[result],root)
                if a.report: atomic(a.report,json.dumps(results,ensure_ascii=False,indent=2).encode())
                print(json.dumps(result,ensure_ascii=False),flush=True)
    return 2 if any(r["status"]=="DOWNLOAD_FAILED" for r in results) else 0

if __name__=="__main__":
    raise SystemExit(main())
