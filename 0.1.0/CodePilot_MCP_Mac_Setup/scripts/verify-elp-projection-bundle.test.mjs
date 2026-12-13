import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,rmSync,appendFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyBundle} from './verify-elp-projection-bundle.mjs';
const root=fileURLToPath(new URL('../runtime/elp-projection',import.meta.url));
test('pinned ELP bundle matches its exact source hashes',()=>{
 const r=verifyBundle(root);assert.equal(r.files,10);assert.match(r.elpCommit,/^[a-f0-9]{40}$/);assert.match(r.bundleSha256,/^[a-f0-9]{64}$/);
});
test('modified content and additional untracked inputs fail closed',()=>{
 const dir=mkdtempSync(join(tmpdir(),'elp-bundle-'));
 try{
  cpSync(root,dir,{recursive:true});appendFileSync(join(dir,'content-publisher-projection-runtime.cjs'),'\n// tampered');
  assert.throws(()=>verifyBundle(dir),/MISMATCH/);
  cpSync(root,dir,{recursive:true});writeFileSync(join(dir,'unexpected.txt'),'fixture');
  assert.throws(()=>verifyBundle(dir),/MISMATCH/);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
