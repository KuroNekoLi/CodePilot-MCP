"""Bounded official RSS/media acquisition. No credentials, scraping or DRM bypass."""
import argparse
import datetime as dt
import email.utils
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET

MAX_FEED = 2 * 1024 * 1024
MAX_MEDIA = 256 * 1024 * 1024
TYPES = {"audio/mpeg", "audio/mp4", "audio/x-m4a", "video/mp4"}
def checked_url(url, hosts):
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https" or p.username or p.password or p.port not in (None,443) or p.fragment or p.hostname not in hosts or any(ord(c)<33 for c in url):
        raise ValueError("CONTENT_SOURCE_URL_FORBIDDEN")
    return p

def public_ips(host):
    ips = list(dict.fromkeys(info[4][0] for info in socket.getaddrinfo(host,443, socket.AF_INET, socket.SOCK_STREAM)))
    if not ips or any(not ipaddress.ip_address(x).is_global or ipaddress.ip_address(x).is_multicast for x in ips):
        raise ValueError("CONTENT_SOURCE_ADDRESS_FORBIDDEN")
    return ips

class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, ip, timeout):
        super().__init__(host,443,timeout=timeout,context=ssl.create_default_context())
        self.ip=ip
    def connect(self):
        raw=socket.create_connection((self.ip,443),self.timeout)
        try:
            self.sock=self._context.wrap_socket(raw,server_hostname=self.host)
        except BaseException:
            raw.close()
            raise

def fetch_file(url, hosts, path, limit, types, timeout=90):
    deadline=time.monotonic()+timeout
    path=Path(path)
    for _ in range(5):
        p=checked_url(url,hosts)
        conn=PinnedHTTPS(p.hostname,public_ips(p.hostname)[0],max(1,min(15,deadline-time.monotonic())))
        try:
            conn.request("GET",urllib.parse.urlunsplit(("","",p.path or "/",p.query,"")),headers={"User-Agent":"CodePilot-AuthenticContent/1.0","Accept-Encoding":"identity"})
            response=conn.getresponse()
            if response.status in (301,302,303,307,308):
                loc=response.getheader("Location")
                if not loc: raise ValueError("CONTENT_SOURCE_REDIRECT_INVALID")
                url=urllib.parse.urljoin(url,loc)
                continue
            if response.status!=200: raise ValueError("CONTENT_SOURCE_HTTP_"+str(response.status))
            mime=response.getheader("Content-Type","").split(";")[0].strip().lower()
            if mime not in types or response.getheader("Content-Encoding","identity").lower()!="identity": raise ValueError("CONTENT_SOURCE_MEDIA_TYPE")
            length=response.getheader("Content-Length")
            if length and (not length.isdigit() or int(length)>limit): raise ValueError("CONTENT_SOURCE_SIZE")
            h=hashlib.sha256(); size=0
            try:
                with path.open("xb") as f:
                    while True:
                        if time.monotonic()>deadline: raise TimeoutError("CONTENT_SOURCE_TIMEOUT")
                        data=response.read(65536)
                        if not data: break
                        size+=len(data)
                        if size>limit: raise ValueError("CONTENT_SOURCE_SIZE")
                        f.write(data);h.update(data)
                if not size or length and size!=int(length): raise ValueError("CONTENT_SOURCE_SIZE")
            except BaseException:
                path.unlink(missing_ok=True)
                raise
            return {"sha256":h.hexdigest(),"bytes":size,"mediaType":mime}
        finally:
            conn.close()
    raise ValueError("CONTENT_SOURCE_REDIRECT_LIMIT")

def parse_rss(data, hosts):
    if len(data)>MAX_FEED: raise ValueError("CONTENT_FEED_SIZE")
    text=data.decode("utf-8-sig")
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper(): raise ValueError("CONTENT_FEED_XML_FORBIDDEN")
    root=ET.fromstring(text)
    if root.tag!="rss": raise ValueError("CONTENT_FEED_FORMAT")
    items=[]; seen=set()
    for item in root.findall("./channel/item")[:500]:
        guid=(item.findtext("guid") or "").strip()
        title=(item.findtext("title") or "").strip()
        source=(item.findtext("link") or "").strip()
        if not guid or len(guid)>1024 or not title or guid in seen: continue
        try: checked_url(source,hosts)
        except (ValueError,TypeError): continue
        date=None
        try:
            d=email.utils.parsedate_to_datetime(item.findtext("pubDate") or "")
            if d.tzinfo: date=d.astimezone(dt.timezone.utc).isoformat().replace("+00:00","Z")
        except (ValueError,TypeError,OverflowError): pass
        for enc in item.findall("enclosure"):
            mime=enc.get("type","").lower(); url=enc.get("url","")
            if mime not in TYPES: continue
            try: checked_url(url,hosts)
            except (ValueError,TypeError): continue
            length=enc.get("length","")
            size=int(length) if length.isdigit() and len(length)<12 else None
            if size is not None and not 0<size<=MAX_MEDIA: continue
            items.append({"externalId":guid,"title":title[:500],"sourceUrl":source,"mediaUrl":url,"publishedAt":date,"mimeType":mime,"declaredBytes":size})
            seen.add(guid);break
    return items

def normalize(source, target, ffmpeg="ffmpeg", ffprobe="ffprobe"):
    target=Path(target)
    if target.exists(): raise ValueError("CONTENT_TARGET_EXISTS")
    # Never let the decoder use remote URLs or playlist/protocol indirection.
    format_info=subprocess.run([ffprobe,"-v","error","-protocol_whitelist","file,pipe","-format_whitelist","mp3,mov,mp4,m4a,3gp,3g2,mj2","-show_entries","format=format_name,duration:stream=codec_type","-of","json",str(source)],check=True,capture_output=True,timeout=45)
    info=json.loads(format_info.stdout)
    duration=float(info.get("format",{}).get("duration",0))
    if not 0<duration<=7200 or not any(s.get("codec_type")=="audio" for s in info.get("streams",[])): raise ValueError("CONTENT_MEDIA_INVALID")
    try:
        subprocess.run([ffmpeg,"-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-format_whitelist","mp3,mov,mp4,m4a,3gp,3g2,mj2","-i",str(source),"-map","0:a:0","-vn","-map_metadata","-1","-c:a","aac","-b:a","96k","-ac","1","-ar","24000","-movflags","+faststart","-n",str(target)],check=True,capture_output=True,timeout=180)
        probe=subprocess.run([ffprobe,"-v","error","-show_entries","format=duration:stream=codec_name,codec_type,sample_rate,channels","-of","json",str(target)],check=True,capture_output=True,timeout=45)
        result=json.loads(probe.stdout); stream=result["streams"][0]; seconds=float(result["format"]["duration"])
        if len(result["streams"])!=1 or stream.get("codec_name")!="aac" or stream.get("sample_rate")!="24000" or stream.get("channels")!=1 or abs(seconds-duration)>max(2,duration*0.02) or not 0<target.stat().st_size<=MAX_MEDIA: raise ValueError("CONTENT_NORMALIZATION_INVALID")
        with target.open("rb") as f: sha=hashlib.file_digest(f,"sha256").hexdigest()
        return {"sha256":sha,"bytes":target.stat().st_size,"durationMs":round(seconds*1000),"mediaType":"audio/mp4"}
    except BaseException:
        target.unlink(missing_ok=True);raise

def main():
    p=argparse.ArgumentParser()
    p.add_argument("action",choices=["discover","acquire"])
    p.add_argument("--request",required=True,type=Path)
    p.add_argument("--output",type=Path)
    a=p.parse_args(); req=json.loads(a.request.read_text(encoding="utf-8"))
    hosts=req["allowedHosts"]
    with tempfile.TemporaryDirectory(prefix="content-adapter-") as temp:
        original=Path(temp)/"input"
        if a.action=="discover":
            fetch_file(req["feedUrl"],hosts,original,MAX_FEED,{"application/rss+xml","application/xml","text/xml"})
            result=parse_rss(original.read_bytes(),hosts)
        else:
            if not a.output: raise ValueError("CONTENT_OUTPUT_REQUIRED")
            c=req["candidate"]
            original_info=fetch_file(c["mediaUrl"],hosts,original,MAX_MEDIA,TYPES)
            if original_info["mediaType"]!=c["mimeType"] and {original_info["mediaType"],c["mimeType"]}!={"audio/mp4","audio/x-m4a"}: raise ValueError("CONTENT_SOURCE_MEDIA_TYPE")
            result=normalize(original,a.output,os.getenv("FFMPEG_PATH","ffmpeg"),os.getenv("FFPROBE_PATH","ffprobe"))
            result["originalSha256"]=original_info["sha256"]
        print(json.dumps(result,ensure_ascii=True))

if __name__=="__main__":main()
