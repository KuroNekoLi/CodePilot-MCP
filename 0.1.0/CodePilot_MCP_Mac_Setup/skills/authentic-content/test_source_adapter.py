import unittest
from unittest.mock import patch
import tempfile
from pathlib import Path
import shutil
import subprocess
import source_adapter as s

HOSTS=["media.example.org","news.example.org"]
RSS=b"""<rss version="2.0"><channel><item><title>World news</title><guid>episode-1</guid><link>https://news.example.org/story</link><pubDate>Tue, 15 Dec 2026 01:00:00 GMT</pubDate><enclosure url="https://media.example.org/file.mp3" type="audio/mpeg" length="1234"/></item><item><title>Bad</title><guid>bad</guid><link>https://news.example.org/bad</link><enclosure url="https://evil.example.org/a.mp3" type="audio/mpeg"/></item></channel></rss>"""
class AdapterTests(unittest.TestCase):
    def test_rss(self):
        items=s.parse_rss(RSS,HOSTS)
        self.assertEqual(len(items),1)
        self.assertEqual(items[0]["externalId"],"episode-1")
        self.assertEqual(items[0]["publishedAt"],"2026-12-15T01:00:00Z")
    def test_xml_security(self):
        with self.assertRaises(ValueError): s.parse_rss(b'<!DOCTYPE rss [<!ENTITY x "bad">]><rss/>',HOSTS)
        with self.assertRaises(ValueError): s.parse_rss(b'x'*(s.MAX_FEED+1),HOSTS)
    def test_urls_and_dns(self):
        for url in ("http://media.example.org/x","https://evil.example.org/x","https://a@media.example.org/x","https://media.example.org:444/x"):
            with self.assertRaises(ValueError): s.checked_url(url,HOSTS)
        with patch("socket.getaddrinfo",return_value=[(2,1,6,"",("127.0.0.1",443))]):
            with self.assertRaises(ValueError): s.public_ips("media.example.org")
    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"),"FFmpeg unavailable")
    def test_normalize_mp3_m4a_mp4(self):
        with tempfile.TemporaryDirectory() as d:
            for ext in ("mp3","m4a","mp4"):
                source=Path(d)/("source."+ext)
                subprocess.run(["ffmpeg","-v","error","-f","lavfi","-i","sine=frequency=440:duration=1","-y",str(source)],check=True)
                target=Path(d)/("output-"+ext+".m4a")
                result=s.normalize(source,target)
                self.assertEqual(result["mediaType"],"audio/mp4")
                self.assertGreater(result["durationMs"],900)
                self.assertEqual(len(result["sha256"]),64)
if __name__=="__main__":unittest.main()
