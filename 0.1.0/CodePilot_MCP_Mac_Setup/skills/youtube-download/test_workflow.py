import unittest, tempfile, csv, os, json
from pathlib import Path
from unittest.mock import patch
import workflow as w

class TestWorkflow(unittest.TestCase):
    @unittest.skipUnless(os.name=="nt","Windows launcher configuration")
    def test_gateway_config_without_terminal_path(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d); config=root/"CodePilotMCP"; config.mkdir()
            binary=root/"yt-dlp.exe";binary.touch()
            (config/"config.json").write_text(json.dumps({"env":{"YT_DLP_PATH":str(binary)}}))
            with patch.dict(os.environ,{"APPDATA":d},clear=True),patch.object(w.shutil,"which",return_value=None):
                self.assertEqual(w.tool("yt-dlp"),str(binary.resolve()))

    def test_urls(self):
        i="QOohGyMfHSc"
        self.assertEqual(w.video_id(w.url(i)),i)
        self.assertEqual(w.video_id("https://youtu.be/"+i),i)
        self.assertEqual(w.video_id("https://www.youtube.com/shorts/"+i),i)
        for bad in ["https://evil.test/watch?v="+i,"https://youtube.com.evil.test/watch?v="+i,"http://youtu.be/"+i,"--help"]:
            with self.assertRaises(ValueError): w.video_id(bad)
    def test_links(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"links.txt"; w.links(p,["QOohGyMfHSc"]); w.links(p,["y8PkWn7Aj6c","QOohGyMfHSc"])
            self.assertEqual(w.read_ids(p),["y8PkWn7Aj6c","QOohGyMfHSc"])
    def test_csv(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"p.csv"; root=Path(d); i="QOohGyMfHSc"
            w.progress(p,[dict(video_id=i,status="DOWNLOAD_FAILED",error="timeout")],root)
            w.progress(p,[dict(video_id=i,status="DOWNLOADED",path=str(root/"test.m4a"))],root)
            with p.open(encoding="utf-8-sig") as f: rows=list(csv.DictReader(f))
            self.assertEqual(len(rows),1); self.assertEqual(rows[0]["status"],"DOWNLOADED")
            self.assertEqual(rows[0]["audio"],"test.m4a")
    def test_invalid_existing_preserved(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/"a [QOohGyMfHSc].m4a"; p.write_bytes(b"bad")
            with patch.object(w,"probe",return_value=False):
                r=w.download("QOohGyMfHSc",Path(d),"m4a",60,False)
            self.assertEqual(r["status"],"DOWNLOAD_FAILED"); self.assertEqual(p.read_bytes(),b"bad")
    def test_discover(self):
        from subprocess import CompletedProcess
        with patch.object(w,"tool",return_value="yt-dlp"), patch.object(w,"cmd",return_value=CompletedProcess([],0,"QOohGyMfHSc\ny8PkWn7Aj6c\n","")):
            self.assertEqual(w.discover("https://www.youtube.com/@BBCNews/videos",1,2),(["QOohGyMfHSc","y8PkWn7Aj6c"],True))
            self.assertFalse(w.discover("https://www.youtube.com/@BBCNews/videos",1,3)[1])

if __name__=="__main__": unittest.main()
