import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import Ajv from 'ajv';import {sha,readJson,walk,graphCheck} from './model.mjs';
export function verifyRelease(dir){
 const root=fs.realpathSync(dir),manifest=readJson(path.join(root,'manifest.json')),model=readJson(path.join(root,'content.json')),report=readJson(path.join(root,'build-report.json'));
 if(manifest.releaseId!==report.releaseId)throw Error('RELEASE_ID_MISMATCH');
 const ajv=new Ajv({allErrors:true,strict:false});if(!ajv.validate(readJson(path.join(root,'content.schema.json')),model))throw Error('SCHEMA_INVALID');
 graphCheck(model.graph);
 const files=walk(root,'').filter(x=>x!=='manifest.json');
 if(files.length!==Object.keys(manifest.files).length)throw Error('MANIFEST_COUNT');
 for(const f of files)if(sha(fs.readFileSync(path.join(root,f)))!==manifest.files[f])throw Error('OUTPUT_HASH '+f);
 for(const u of model.units){if(sha(fs.readFileSync(path.join(root,'originals',u.id+'.md')))!==u.source.sha256)throw Error('ORIGINAL_MARKDOWN_HASH '+u.id);if(!fs.existsSync(path.join(root,'chapters',u.id+'.html')))throw Error('MISSING_CHAPTER '+u.id);if(u.source.kind==='research'&&u.sections.length!==12)throw Error('SECTION_COUNT');if(u.source.kind==='plan'&&(u.sections.length===12||u.study||u.explorer))throw Error('PENDING_MISREPRESENTED')}
 for(const f of files.filter(x=>x.endsWith('.html'))){
  if(f.startsWith('library/interactive/'))continue; // original explorer JS dynamic links tested separately
  const raw=fs.readFileSync(path.join(root,f),'utf8');
  // Only static authored markup before scripts (JSON/code escaped).
  const markup=raw.replace(/<script\b[\s\S]*?<\/script>/gi,'');
  for(const m of markup.matchAll(/\b(?:href|src)="([^"]+)"/g)){
   const u=m[1].replace(/&amp;/g,'&');if(u.startsWith('#')||/^https?:\/\//.test(u)||u.startsWith('data:'))continue;
   const target=path.resolve(path.dirname(path.join(root,f)),u.split('#')[0]);if(!target.startsWith(root+path.sep)||!fs.existsSync(target))throw Error('BROKEN_LINK '+f+' -> '+u)
  }
 }
 if(model.mode==='full'&&(model.metrics.units!==36||model.metrics.topics!==295))throw Error('FULL_COVERAGE');
 return {ok:true,releaseId:manifest.releaseId,files:files.length,metrics:model.metrics,missingReferences:report.missingReferences.length};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))console.log(JSON.stringify(verifyRelease(process.argv[2]),null,2));