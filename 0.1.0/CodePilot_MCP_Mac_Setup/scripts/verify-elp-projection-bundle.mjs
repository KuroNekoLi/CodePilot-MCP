import {readFileSync,lstatSync,readdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const names=['content-coordinator-authority.cjs','content-legacy-source-guard.cjs','content-private-migration.cjs','content-private-projection.cjs','content-publication-fence.cjs','content-storage.cjs','content-vnext.cjs','package-lock.json','package.json','runtime.cjs'].sort();
const hash=b=>createHash('sha256').update(b).digest('hex');
const fail=()=>{throw Error('ELP_PROJECTION_BUNDLE_MISMATCH')};
export function verifyBundle(root){
 const path=join(root,'source-manifest.json');
 if(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())fail();
 const bytes=readFileSync(path),m=JSON.parse(bytes);
 if(m.schemaVersion!==1||! /^[a-f0-9]{40}$/.test(m.elpCommit)||!Array.isArray(m.files)||m.files.length!==names.length)fail();
 const actual=m.files.map(f=>f.file).sort();
 if(JSON.stringify(actual)!==JSON.stringify(names))fail();
 const expected=new Set([...names,'source-manifest.json','.gitattributes']);
 for(const f of readdirSync(root))if(!expected.has(f))fail();
 for(const row of m.files){
  const source='firebase-functions/'+(row.file==='runtime.cjs'?'content-projection-runtime.cjs':row.file);
  const f=join(root,row.file),stat=lstatSync(f);
  if(row.source!==source||!stat.isFile()||stat.isSymbolicLink()||hash(readFileSync(f))!==row.sha256)fail();
 }
 return {elpCommit:m.elpCommit,bundleSha256:hash(bytes),files:m.files.length};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{if(process.argv.length!==3)fail();console.log(JSON.stringify(verifyBundle(resolve(process.argv[2]))));}catch{console.error('ELP_PROJECTION_BUNDLE_MISMATCH');process.exitCode=1;}
}
