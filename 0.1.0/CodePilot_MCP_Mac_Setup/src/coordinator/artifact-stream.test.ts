import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, mkdirSync, openSync, closeSync, ftruncateSync, existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import test from "node:test";
import { createCoordinatorServer } from "./server.js";
import { openCoordinatorDatabase, registerWorkflow, issueWorker, createJobs, claimNextJob, releaseLease } from "./store.js";
import { digestFile } from "./artifact-stream.js";
import { uploadArtifactRemote, downloadArtifactRemote } from "./bbc-client.js";
const M=1024*1024;
async function fixture(max=96*M,quota=128*M){
  const root=mkdtempSync(join(tmpdir(),"bbc-stream-test-")),artifacts=join(root,"artifacts"),dbPath=join(root,"db","state.sqlite3");
  const db=openCoordinatorDatabase(dbPath);const admin=randomBytes(32).toString("base64url");
  const wf={workflow_id:"stream-fixture",version:"1.0.0",stages:[{id:"DOWNLOAD",required_capabilities:["bbc.pipeline"]}]};
  registerWorkflow(db,wf);
  const credentials=["first","second"].map(worker_id=>issueWorker(db,{worker_id,device_id:worker_id,runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"darwin",capabilities:["bbc.pipeline"]}));
  const jobs=createJobs(db,wf.workflow_id,[{job_key:"one",title:"One"},{job_key:"two",title:"Two"}]);
  const claimed=credentials.map((c,i)=>claimNextJob(db,c.worker_id,wf.workflow_id,300_000,Date.now(),jobs[i]!.job_key)!);
  db.close();
  const server=createCoordinatorServer({databasePath:dbPath,artifactDirectory:artifacts,adminToken:admin,maxArtifactBytes:max,maxArtifactStorageBytes:quota,maxConcurrentUploads:2});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const base="http://127.0.0.1:"+address.port,cache=join(root,"cache");mkdirSync(cache);
  const oldDir=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY,oldLimit=process.env.BBC_WORKFLOW_MAX_ARTIFACT_BYTES;
  process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=cache;process.env.BBC_WORKFLOW_MAX_ARTIFACT_BYTES=String(max);
  const url=(i:number,sha:string)=>base+"/api/v1/jobs/"+claimed[i]!.job_id+"/artifacts/"+sha+"/content";
  const headers=(i:number)=>({authorization:"Bearer "+credentials[i]!.token,"x-fencing-token":String(claimed[i]!.fencing_token)});
  const path=(sha:string)=>join(artifacts,sha.slice(0,2),sha);
  return {root,cache,dbPath,artifacts,base,credentials,claimed,url,headers,path,async close(){
    server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));
    if(oldDir===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldDir;
    if(oldLimit===undefined)delete process.env.BBC_WORKFLOW_MAX_ARTIFACT_BYTES;else process.env.BBC_WORKFLOW_MAX_ARTIFACT_BYTES=oldLimit;
    rmSync(root,{recursive:true,force:true});
  }};
}
function sparse(path:string,size:number){const fd=openSync(path,"wx",0o600);try{ftruncateSync(fd,size);}finally{closeSync(fd);}}
async function until(check:()=>boolean){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,10));}assert.fail("condition timed out");}
function temps(root:string){return readdirSync(root,{recursive:true}).map(String).filter(x=>x.endsWith(".tmp"));}
test("96 MiB real streaming upload/register/download, dedup and limit boundary",async()=>{
 const f=await fixture();try{
  const file=join(f.cache,"large.bin");sparse(file,96*M);
  const expected=await digestFile(file,96*M),config={baseUrl:f.base,workerId:f.credentials[0]!.worker_id,token:f.credentials[0]!.token,timeoutMs:20_000};
  const args={jobId:f.claimed[0]!.job_id,fencingToken:f.claimed[0]!.fencing_token,filePath:file,artifactType:"audio"};
  const first=await uploadArtifactRemote(config,args) as {sha256:string};
  assert.equal(first.sha256,expected.sha256);assert.equal(statSync(f.path(first.sha256)).size,96*M);
  const restored=await downloadArtifactRemote(config,args.jobId,args.fencingToken,first.sha256);
  assert.deepEqual(await digestFile(restored.local_cache_path,96*M),expected);
  await uploadArtifactRemote(config,args);
  assert.equal(temps(f.artifacts).length,0);
  const invalid=request(f.url(0,"b".repeat(64)),{method:"PUT",headers:{...f.headers(0),"content-length":String(96*M+1)}});
  const status=await new Promise<number|undefined>((resolve,reject)=>{invalid.on("response",r=>{r.resume();resolve(r.statusCode);invalid.destroy();});invalid.on("error",reject);invalid.flushHeaders();});
  assert.equal(status,413);
 }finally{await f.close();}
});
test("concurrent upload quota reservation, abort cleanup and stale fence reject",async()=>{
 const f=await fixture(96*M,100*M);try{
  const sha="a".repeat(64);
  const held=request(f.url(0,sha),{method:"PUT",headers:{...f.headers(0),"content-length":String(96*M)}});
  held.on("error",()=>{});held.write(Buffer.alloc(M));
  await until(()=>temps(f.artifacts).length===1);
  const blocked=await fetch(f.url(1,"c".repeat(64)),{method:"PUT",headers:f.headers(1),body:new Uint8Array(8*M)});
  assert.equal(blocked.status,413);await blocked.text();
  held.destroy();await until(()=>temps(f.artifacts).length===0);
  const bytes=Buffer.from("valid bytes"),digest=createHash("sha256").update(bytes).digest("hex");
  const interrupted=request(f.url(0,digest),{method:"PUT",headers:{...f.headers(0),"content-length":String(bytes.length)}});
  const result=new Promise<number|undefined>((resolve,reject)=>{interrupted.on("response",r=>{r.resume();resolve(r.statusCode);});interrupted.on("error",reject);});
  interrupted.write(bytes.subarray(0,1));
  await until(()=>temps(f.artifacts).length===1);
  const db=openCoordinatorDatabase(f.dbPath);try{releaseLease(db,f.claimed[0]!.job_id,{worker_id:f.credentials[0]!.worker_id,fencing_token:f.claimed[0]!.fencing_token});}finally{db.close();}
  interrupted.end(bytes.subarray(1));assert.equal(await result,409);assert.equal(existsSync(f.path(digest)),false);
  await until(()=>temps(f.artifacts).length===0);
  const good=await fetch(f.url(1,digest),{method:"PUT",headers:f.headers(1),body:new Uint8Array(bytes)});
  assert.equal(good.status,201);await good.text();
  const wrong=await fetch(f.url(1,"d".repeat(64)),{method:"PUT",headers:f.headers(1),body:new Uint8Array(bytes)});
  assert.equal(wrong.status,400);await wrong.text();assert.equal(existsSync(f.path("d".repeat(64))),false);
  assert.equal(temps(f.artifacts).length,0);
 }finally{await f.close();}
});
