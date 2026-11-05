import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {SourceReader,analyzeSource} from './source.js';
import {saveSourceSnapshot,loadSourceSnapshot} from './store.js';
export async function fixture(run:(project:string,root:string)=>Promise<void>){
 const temp=await mkdtemp(join(tmpdir(),'ppi-source-')),prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(temp,'data');
 try{const root=join(temp,'root');await mkdir(root);const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id,'read_only');await run(p.project_id,root);}
 finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
}
const direct=(calls:string)=>`import {HttpClient} from '@angular/common/http'; export class Screen {constructor(private http:HttpClient){} run(){${calls}}}`;
test('single and multiple HTTP calls retain source evidence and persistence',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'screen.ts'),direct(`this.http.post('${'${middlewareBaseUrl}'}/one',{});this.http.get('/two');`));
 const reader=new SourceReader(p),snapshot=await analyzeSource(reader,'screen.ts');assert.equal(snapshot.endpoints.length,2);assert.equal(snapshot.endpoints[0]?.route_template,'/one');
 assert.equal(snapshot.dependency_complete,true);const saved=await saveSourceSnapshot(p,{...snapshot,knowledge:reader.knowledge});assert.deepEqual((await loadSourceSnapshot(p,'screen.ts'))?.snapshot,saved.snapshot);
}));
test('shared services and method parameter wrappers resolve without unrelated method calls',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'api.ts'),direct(`this.http.get('/unused');`).replace('run(){',`load(url:string){this.http.post(url,{});} run(){`).replace('class Screen','class Api'));
 for(const path of ['one.ts','two.ts'])await writeFile(join(r,path),`import {Api} from './api';class Screen {constructor(private api:Api){} run(){this.api.load('/shared');}}`);
 for(const path of ['one.ts','two.ts']){const result=await analyzeSource(new SourceReader(p),path);assert.deepEqual(result.endpoints.map(e=>e.route_template),['/shared']);assert.equal(result.dependencies.length,2);}
}));
test('environment source is tracked while its concrete value is not persisted',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'environment.ts'),`export const environment={apiBase:'https://private-host.invalid'};`);
 await writeFile(join(r,'screen.ts'),`import {environment} from './environment';`+direct(`this.http.get(environment.apiBase+'/items');`));
 const reader=new SourceReader(p),result=await analyzeSource(reader,'screen.ts');assert.equal(result.endpoints[0]?.base_variable,'apiBase');assert.equal(result.endpoints[0]?.route_template,'/items');assert.equal(result.dependencies.length,2);assert.ok(!JSON.stringify(result).includes('private-host'));
}));
test('dynamic calls and unsupported imports stay explicitly unresolved',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'screen.ts'),direct(`this.http.get(this.runtimeUrl);`));const result=await analyzeSource(new SourceReader(p),'screen.ts');assert.equal(result.endpoints[0]?.resolution,'dynamic_unresolved');
 await writeFile(join(r,'screen.ts'),`import {Api} from '@alias/api';class S{constructor(private api:Api){}run(){this.api.load();}}`);const incomplete=await analyzeSource(new SourceReader(p),'screen.ts');assert.equal(incomplete.dependency_complete,false);
}));
test('budget and cancellation produce partial results and do not loop over cyclic service calls',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'screen.ts'),`import {Api} from './api';class S{constructor(private api:Api){}run(){this.api.load();}}`);
 await writeFile(join(r,'api.ts'),`import {S} from './screen';export class Api{constructor(private s:S){}load(){this.s.run();}}`);
 const limited=await analyzeSource(new SourceReader(p,{max_files:1}),'screen.ts');assert.equal(limited.dependency_complete,false);
 const cyclic=await analyzeSource(new SourceReader(p),'screen.ts');assert.ok(cyclic.dependencies.length<=2);
 const abort=new AbortController();abort.abort();const cancelled=await analyzeSource(new SourceReader(p,{signal:abort.signal}),'screen.ts');assert.equal(cancelled.dependency_complete,false);
}));

test('receiver types and imported class aliases cannot leak calls across sibling classes',()=>fixture(async(p,r)=>{
 await writeFile(join(r,'api.ts'),`export class Api {constructor(private http:HttpClient){}load(){this.forward();}forward(){this.http.get('/actual');}}class Other {constructor(private http:HttpClient){}load(){this.http.get('/unrelated');}}`);
 await writeFile(join(r,'screen.ts'),`import {Api as LocalApi} from './api';class Screen{constructor(private api:LocalApi){}run(){this.api.load();}}`);
 const result=await analyzeSource(new SourceReader(p),'screen.ts');assert.deepEqual(result.endpoints.map(e=>e.route_template),['/actual']);assert.equal(result.dependency_complete,true);
}));
