import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
BASE=Path(__file__).resolve().parent

class WorkflowTest(unittest.TestCase):
    def run_step(self,*args,ok=True):
        r=subprocess.run([sys.executable,str(BASE/'workflow.py'),*map(str,args)],capture_output=True,text=True,check=False)
        self.assertEqual(r.returncode==0,ok,r.stdout+r.stderr)
        return json.loads(r.stdout)
    def setUp(self):
        self.tmp=Path(tempfile.mkdtemp(prefix="learning-skill-test-"))
        self.addCleanup(shutil.rmtree,self.tmp)
        self.fixture=json.loads((BASE/'chatgpt-learning-kit/examples/batch_samples.json').read_text())[0]
        self.src=self.tmp/'fixture.srt'
        self.src.write_text(self.fixture['srt'])
    def prepare(self):
        p=self.run_step('prepare','--srt',self.src)
        w=Path(p['work'])
        self.addCleanup(shutil.rmtree,w,True)
        self.addCleanup(shutil.rmtree,w.parent/(w.name+'-deliverables'),True)
        self.assertEqual(p['status'],'prepared')
        c=self.run_step('chunk','--work',w,'--index',0)
        self.assertEqual(c['chunkId'],p['chunkIds'][0])
        self.assertEqual(len(p['chunkIds']),1)
        self.assertEqual(len(c['coreSentences']),2)
        f=Path(p['jobDirectory'])/(c['chunkId']+'.response.json')
        d=dict(chunkId=c['chunkId'],topics=self.fixture['topics'],items=self.fixture['items'])
        f.write_text(json.dumps(d,ensure_ascii=False))
        (w/'first-pass').mkdir()
        shutil.copy2(f,w/'first-pass'/f.name)
        # Fixture example only; this is not an attestation of human review.
        d['items'][0]['explanationZhTw']+=' 此處 commute 為名詞。'
        f.write_text(json.dumps(d,ensure_ascii=False))
        row=self.run_step('assemble','--work',w)
        return w,p,row
    def review(self,w,p):
        (w/'review.json').write_text(json.dumps(dict(reviewedChunks=p['chunkIds'],notes=['Fixture revision: explicitly distinguish noun sense.'],excludedSentenceIds=[])))
    def test_end_to_end_and_no_clobber(self):
        w,p,row=self.prepare()
        original=self.src.read_bytes()
        self.assertEqual(self.run_step('finish','--work',w,'--sha256',row['sha256'],ok=False)['status'],'failed')
        self.review(w,p)
        self.assertEqual(self.run_step('finish','--work',w,'--sha256','0'*64,ok=False)['code'],'reviewDigestMismatch')
        target=self.src.with_suffix('.learning.json')
        target.write_text('existing')
        self.assertEqual(self.run_step('finish','--work',w,'--sha256',row['sha256'],ok=False)['code'],'existingFileConflict')
        self.assertEqual(target.read_text(),'existing')
        target.unlink()
        result=self.run_step('finish','--work',w,'--sha256',row['sha256'])
        self.assertEqual(result['status'],'completed')
        self.assertEqual(result['items'],4)
        self.assertEqual(self.src.read_bytes(),original)
        self.assertEqual(json.loads((w/'completion.json').read_text()),result)
        self.assertEqual(self.run_step('finish','--work',w,'--sha256',row['sha256']),result)
    def test_separate_output(self):
        w,p,row=self.prepare()
        self.review(w,p)
        result=self.run_step('finish','--work',w,'--sha256',row['sha256'],'--separate')
        self.assertTrue(Path(result['output']).is_file())
        self.assertFalse(self.src.with_suffix('.learning.json').exists())
    def test_changed_source_rejected(self):
        w,p,row=self.prepare()
        self.review(w,p)
        self.src.write_text(self.fixture['srt'].replace('council','committee'))
        self.assertEqual(self.run_step('finish','--work',w,'--sha256',row['sha256'],ok=False)['code'],'sourceOrPlanChanged')
        self.assertFalse(self.src.with_suffix('.learning.json').exists())
    def test_bad_srt_blocked(self):
        self.src.write_text('broken subtitle')
        self.assertIn(self.run_step('prepare','--srt',self.src,ok=False)['status'],['blocked','failed'])
    def test_excluded_anchor_rejected(self):
        w,p,row=self.prepare()
        self.review(w,p)
        r=json.loads((w/'review.json').read_text());r['excludedSentenceIds']=['s1']
        (w/'review.json').write_text(json.dumps(r))
        self.assertEqual(self.run_step('finish','--work',w,'--sha256',row['sha256'],ok=False)['code'],'excludedSentenceOccurrence')
if __name__=='__main__':
    unittest.main()
