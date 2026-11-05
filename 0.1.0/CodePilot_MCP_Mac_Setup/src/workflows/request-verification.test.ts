import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {GBP_WORKFLOW} from './gbp.js';
import {previewRequest,readRequestPlan,applyRequest,verifyRequest,PostmanRequestVerificationError,type RequestAdapter} from './postman-request.js';
const reordered=(v:any):any=>Array.isArray(v)?v.map(reordered):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).reverse().map(([k,x])=>[k,reordered(x)])):v;
async function fixture(run:(f:any)=>Promise<void>){
 const scratch=await mkdtemp(resolve(tmpdir(),'request-verification-'));const before=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=resolve(scratch,'data');
 try{const root=resolve(scratch,'project');await mkdir(root);execFileSync('git',['init','--quiet',root]);execFileSync('git',['-C',root,'remote','add','origin','https://example.test/twn_ctbc_ec/gbp.git']);
 for(const marker of GBP_WORKFLOW.identity.required_markers){await mkdir(resolve(root,marker,'..'),{recursive:true});await writeFile(resolve(root,marker),'');}
 const req=await requestProjectRegistration(root);const project=await approveProjectRegistration(req.request_id,'read_only');
 let remote:any;let writes=0,duplicates=false,tamper=false,reads=0;
 const desired={name:'4002',method:'POST',url:'https://example.test/BFF/bancs2/twct-api/dcisi/list-dci-otmbp-setting-4002',headerData:[{key:'Accept',value:'application/json'},{key:'Authorization',value:'{{fixture_auth}}'}],events:[{listen:'prerequest',script:{type:'text/javascript',exec:['// boa_authentication_token fixture','const fixture = true;']}}],queryParams:[{key:'currency',value:'TWD',enabled:true}],dataMode:'raw',rawModeData:'{}'};
 const adapter:RequestAdapter={getCollectionRaw:async()=>{reads++;const items=remote?[{id:'request',request:remote}]:[];return {collection:{item:duplicates?[...items,{id:'duplicate',request:remote}]:items}};},getRequestRaw:async()=>{reads++;const data=structuredClone(remote);if(tamper)data.headerData[1].value='{{different_auth}}';return {request:data};},write:async(_name,args)=>{writes++;remote={...remote,...reordered(Object.fromEntries(Object.entries(args).filter(([k])=>!['collectionId','requestId'].includes(k))))};return {};}};
 const preview=await previewRequest(project.project_id,{collection_id:'collection',collection_uid:'1-collection'},desired,adapter);const plan=await readRequestPlan(preview.plan_id,project.project_id);
 const path=resolve(process.env.CODEPILOT_DATA_DIR!,'postman-plans',plan.id+'.json');
 await run({project:project.project_id,desired,adapter,plan,path,get remote(){return remote;},set tamper(v:boolean){tamper=v;},set duplicates(v:boolean){duplicates=v;},get writes(){return writes;},get reads(){return reads;},expire:async()=>{const saved=JSON.parse(await readFile(path,'utf8'));saved.created=Date.now()-3600000;await writeFile(path,JSON.stringify(saved));}});
 }finally{if(before===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=before;await rm(scratch,{recursive:true,force:true});}
}
test('server JSON key order changes do not fail request readback, including headers/query/events',async()=>fixture(async f=>{
 const result=await applyRequest(f.plan,f.adapter,true);assert.equal(result.status,'configuration_verified');assert.equal(f.writes,1);
 const saved=JSON.parse(await readFile(f.path,'utf8'));assert.equal(saved.state,'verified');assert.equal(saved.target.request_id,'request');assert.ok(saved.wire_expected_hashes.headerData);
}));
test('read-only recovery closes a started expired plan, detects actual drift and never retries a remote write',async()=>fixture(async f=>{
 f.tamper=true;await assert.rejects(()=>applyRequest(f.plan,f.adapter,true),(e:unknown)=>e instanceof PostmanRequestVerificationError&&e.fields.join(',')==='headerData');assert.equal(f.writes,1);
 assert.equal(JSON.parse(await readFile(f.path,'utf8')).state,'executing');await f.expire();
 await assert.rejects(()=>applyRequest(f.plan,f.adapter,true),/PLAN_EXPIRED/);
 await assert.rejects(()=>verifyRequest(f.plan.id,f.project,f.adapter),/VERIFY_FAILED/);assert.equal(f.writes,1);
 f.tamper=false;const result=await verifyRequest(f.plan.id,f.project,f.adapter);assert.equal(result.status,'configuration_verified');assert.equal(result.remote_writes,0);assert.equal(result.verification_only,true);assert.equal(f.writes,1);assert.ok(Object.values(result.checks).every(Boolean));assert.equal(JSON.parse(await readFile(f.path,'utf8')).state,'verified');
 f.duplicates=true;await assert.rejects(()=>verifyRequest(f.plan.id,f.project,f.adapter),/VERIFY_AMBIGUOUS/);assert.equal(f.writes,1);
}));
test('verification cannot approve a pending plan or conceal header disabling and script-line changes',async()=>fixture(async f=>{
 const reads=f.reads;await assert.rejects(()=>verifyRequest(f.plan.id,f.project,f.adapter),/PLAN_NOT_STARTED/);assert.equal(f.reads,reads);assert.equal(f.writes,0);
 await applyRequest(f.plan,f.adapter,true);f.remote.headerData[0].disabled=true;await assert.rejects(()=>verifyRequest(f.plan.id,f.project,f.adapter),/VERIFY_FAILED/);delete f.remote.headerData[0].disabled;
 f.remote.events[0].script.exec.reverse();await assert.rejects(()=>verifyRequest(f.plan.id,f.project,f.adapter),/VERIFY_FAILED/);assert.equal(f.writes,1);
}));
test('historical executing plans without wire hashes recover from their approved data without rewrites',async()=>fixture(async f=>{
 await applyRequest(f.plan,f.adapter,true);const old=JSON.parse(await readFile(f.path,'utf8'));old.state='executing';delete old.wire_expected_hashes;old.created=Date.now()-3600000;await writeFile(f.path,JSON.stringify(old));
 const result=await verifyRequest(f.plan.id,f.project,f.adapter);assert.equal(result.status,'configuration_verified');assert.equal(f.writes,1);
}));
