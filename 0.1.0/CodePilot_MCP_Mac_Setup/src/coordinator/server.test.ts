import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request, createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { closeSync, createReadStream, existsSync, ftruncateSync, readdirSync, mkdirSync, mkdtempSync, openSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createCoordinatorServer, selectPublicationArtifactByRole } from "./server.js";
import { coordinatorPublicationManifestHash } from "./server.js";
import { hashCanonical, openCoordinatorDatabase, registerWorkflow, issueWorker, createJobs, claimNextJob, claimPublication, registerArtifact, submitQualityReceipt, listJobArtifacts } from "./store.js";
import { applyTranscriptCorrections } from "../workflows/bbc-transcript-correction.js";
import { uploadArtifactRemote, downloadArtifactRemote, BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";

const ADMIN="a".repeat(48);
const DASHBOARD="d".repeat(48);
const MIGRATION="m".repeat(48);
const workflow={workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[
  {id:"DISCOVERY",required_capabilities:["bbc.pipeline"],completion_artifacts:["bilingual_srt"],completion_receipts:["subtitle_review"]},
  {id:"NATIVE_VALIDATION",required_capabilities:["elp.native.validate"],completion_receipts:["native_validation"]},
  {id:"FINAL_VERIFICATION",completion_receipts:["final_verification"]},
]};
async function fixture(maxArtifactBytes=20*1024*1024,maxArtifactStorageBytes=1024*1024*1024,beforeStart?:(root:string)=>void,maxConcurrentUploads=4){
  const root=mkdtempSync(join(tmpdir(),"coordinator-api-test-"));beforeStart?.(root);const server=createCoordinatorServer({databasePath:join(root,"db","state.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,migrationToken:MIGRATION,dashboardToken:DASHBOARD,maxArtifactBytes,maxArtifactStorageBytes,maxConcurrentUploads});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));const address=server.address();assert.ok(address&&typeof address!=="string");
  const base=`http://127.0.0.1:${address.port}`;
  return {root,server,base,async close(){await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}};
}
async function json(base:string,path:string,init:RequestInit={}){const response=await fetch(`${base}${path}`,init);return {response,body:await response.json() as any};}
const admin=(method:string,body?:unknown)=>({method,headers:{"x-coordinator-admin-token":ADMIN,...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
function seedDiscoveryMetadata(body:unknown):unknown{
  if(!body||typeof body!=="object"||!("jobs" in body)||!Array.isArray(body.jobs))return body;
  return {...body,jobs:body.jobs.map(job=>({...job,checkpoint:{source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:new Date().toISOString(),...job.checkpoint}}))};
}
const worker=(token:string,method:string,body?:unknown,headers:Record<string,string>={})=>({method,headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,...(body?{"content-type":"application/json"}:{}),...headers},...(body?{body:JSON.stringify(seedDiscoveryMetadata(body))}:{})});

test("publisher readiness requires authenticated and configured target, without claiming jobs",async()=>{
  const root=mkdtempSync(join(tmpdir(),"publisher-readiness-"));
  const credential="p".repeat(48);
  const target={project:"demo-readiness",bucket:"demo-readiness-bucket",uid:"fixture-owner"};
  for(const configured of [false,true]){
    const server=createCoordinatorServer({databasePath:join(root,String(configured)+".sqlite"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,publisherToken:credential,...(configured?{publisherTarget:target,publisherBaseUrl:"http://publisher:8091"}:{})});
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const address=server.address();assert.ok(address&&typeof address!=="string");
    const base="http://127.0.0.1:"+address.port,path="/api/v1/publisher/readiness";
    try{
      assert.equal((await json(base,path)).response.status,401);
      const headers={"x-coordinator-publisher-token":credential};
      const actual=await json(base,path,{headers});
      assert.equal(actual.response.status,configured?200:503);
      if(configured)assert.deepEqual(actual.body,{status:"ready",schema_version:4,maintenance_protocol:2,content_projection_protocol:1,content_projection_required:false,target});
    }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
  }
  rmSync(root,{recursive:true,force:true});
});

test("publisher resolves a revised artifact from the current Coordinator checkpoint",()=>{
  const old={artifact_type:"bilingual_srt",sha256:"a".repeat(64)},current={artifact_type:"bilingual_srt",sha256:"b".repeat(64)};
  assert.equal(selectPublicationArtifactByRole([old,current],"subtitle",current.sha256),current);
  assert.throws(()=>selectPublicationArtifactByRole([old,current],"subtitle","c".repeat(64)),/COORDINATOR_PUBLICATION_CHECKPOINT_ARTIFACT_MISSING/);
  assert.throws(()=>selectPublicationArtifactByRole([old,current],"subtitle"),/COORDINATOR_PUBLICATION_ARTIFACT_AMBIGUOUS/);
});

test("artifact upload is content-addressed under concurrency and enforces an isolated storage quota",async()=>{
  const f=await fixture(32,32);try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-storage",device_id:"device-storage",runtime_id:"codepilot",session_id:"session-storage",instance_id:"instance-storage",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-storage"}});const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"storage-video-1",title:"Storage test"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"storage-seed"}});
    const job=seeded.body.jobs[0];const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{lease_ms:30_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"storage-claim"}});const lease=claim.body.job;
    const bytes=Buffer.from("same content upload"),sha=createHash("sha256").update(bytes).digest("hex"),url=`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`;
    const put=()=>fetch(url,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)},body:bytes});
    const duplicate=await Promise.all([put(),put()]);assert.deepEqual(duplicate.map(x=>x.status),[201,201]);
    const different=Buffer.from("different content"),otherSha=createHash("sha256").update(different).digest("hex");
    const overflow=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${otherSha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)},body:different});assert.equal(overflow.status,413);
    const stats=await json(f.base,"/api/v1/admin/stats",admin("GET"));assert.equal(stats.body.artifact_disk_bytes,bytes.length);
  }finally{await f.close();}
});

test("historical migration token streams and registers artifacts without a worker lease and preserves reconciliation",async()=>{
  const f=await fixture(8*1024*1024,16*1024*1024);try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",{workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[{id:"DISCOVERY",required_capabilities:["bbc.pipeline"],completion_artifacts:[],completion_receipts:[]}]}));
    const identity={worker_id:"worker-migration-seed",device_id:"device-migration-seed",runtime_id:"codepilot",session_id:"migration-seed",instance_id:"migration-seed",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"migration-seed-worker"}});const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"bbc-historical-migration",title:"Historical item",checkpoint:{reconciliation_required:true,migration_provenance:{legacy_video_id:"historical-migration",reconciliation_required:true}}}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"migration-seed-job"}});const job=seeded.body.jobs[0];
    const bytes=Buffer.alloc(4*1024*1024,17),sha=createHash("sha256").update(bytes).digest("hex"),path=`/api/v1/migration/historical-jobs/${job.job_id}/artifacts/${sha}/content?artifact_type=media&stage=DISCOVERY`;
    assert.equal((await fetch(`${f.base}${path}`,{method:"PUT",headers:{"x-maintenance-protocol":"2","x-coordinator-migration-token":MIGRATION,"content-length":String(bytes.length)},body:bytes})).status,201);
    const denied=await fetch(`${f.base}${path}`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"content-length":String(bytes.length)},body:bytes});assert.equal(denied.status,401);
    const isolated=await json(f.base,"/api/v1/workers/coordinator-historical-migration",worker(MIGRATION,"GET"));assert.equal(isolated.response.status,401);
    const duplicate=await fetch(`${f.base}${path}`,{method:"PUT",headers:{"x-maintenance-protocol":"2","x-coordinator-migration-token":MIGRATION,"content-length":String(bytes.length)},body:bytes});assert.equal(duplicate.status,201);const duplicateBody=await duplicate.json() as any;assert.equal(duplicateBody.created,false);assert.equal(duplicateBody.sha256,sha);assert.equal(duplicateBody.readback_sha256,sha);
    const imported=await json(f.base,`/api/v1/migration/historical-jobs/${job.job_id}/checkpoint`,{method:"POST",headers:{"x-coordinator-migration-token":MIGRATION,"content-type":"application/json"},body:JSON.stringify({checkpoint:{source_media_identity:"legacy-media"},artifact_refs:[{sha256:sha,artifact_type:"media",stage:"DISCOVERY",source_path:"/legacy/mac/audio.m4a"}]})});
    assert.equal(imported.response.status,200);assert.equal(imported.body.state_unchanged,true);assert.equal(imported.body.reconciliation_required,true);
    const listed=await json(f.base,"/api/v1/admin/jobs?workflow_id=bbc-pipeline-v1",admin("GET"));assert.equal(listed.body.jobs[0].checkpoint.migration_provenance.reconciliation_required,true);assert.equal(listed.body.jobs[0].checkpoint.historical_backfill.artifacts[0].reference,`coordinator://artifacts/sha256/${sha}`);
    const reconciled=await json(f.base,`/api/v1/migration/historical-jobs/${job.job_id}/reconcile`,{method:"POST",headers:{"x-coordinator-migration-token":MIGRATION,"content-type":"application/json"},body:JSON.stringify({resume_stage:"DISCOVERY",required_artifacts:[{sha256:sha,artifact_type:"media"}],evidence_note:"shared artifact readback verified"})});assert.equal(reconciled.response.status,200);assert.equal(reconciled.body.status,"RETRYABLE");assert.equal(reconciled.body.completed,false);
    const releasedCheckpoint=await json(f.base,`/api/v1/admin/jobs?workflow_id=bbc-pipeline-v1`,admin("GET"));assert.equal(releasedCheckpoint.body.jobs[0].checkpoint.reconciliation_required,false);
    const blockedWorker=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{job_key:"bbc-historical-migration"}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"migration-claim"}});assert.equal(blockedWorker.body.job.job_id,job.job_id);
    const stats=await json(f.base,"/api/v1/admin/stats",admin("GET"));assert.equal(stats.body.artifact_disk_bytes,bytes.length);
    const revoked=await json(f.base,"/api/v1/migration/credential/revoke",{method:"POST",headers:{"x-coordinator-migration-token":MIGRATION}});assert.equal(revoked.body.revoked,true);
    const afterRevoke=await fetch(`${f.base}${path}`,{method:"PUT",headers:{"x-maintenance-protocol":"2","x-coordinator-migration-token":MIGRATION,"content-length":String(bytes.length)},body:bytes});assert.equal(afterRevoke.status,401);
  }finally{await f.close();}
});

test("artifact quota admits a write at exactly one GiB and rejects the next byte",async()=>{
  const quota=1024*1024*1024,uploadBytes=Buffer.from("exactly twenty bytes!!").subarray(0,20);
  const f=await fixture(32,quota,root=>{const padding=join(root,"artifacts","quota-padding.bin");mkdirSync(join(root,"artifacts"),{recursive:true});const fd=openSync(padding,"wx",0o600);try{ftruncateSync(fd,quota-uploadBytes.length);}finally{closeSync(fd);}});
  try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-quota-1g",device_id:"device-quota-1g",runtime_id:"codepilot",session_id:"session-quota-1g",instance_id:"instance-quota-1g",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-quota-1g"}});const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"quota-1g-video",title:"Quota boundary"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"quota-1g-seed"}});const job=seeded.body.jobs[0];
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{lease_ms:30_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"quota-1g-claim"}});const lease=claim.body.job;
    const sha=createHash("sha256").update(uploadBytes).digest("hex"),put=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)},body:uploadBytes});assert.equal(put.status,201);
    const stats=await json(f.base,"/api/v1/admin/stats",admin("GET"));assert.equal(stats.body.artifact_disk_bytes,quota);
    const next=Buffer.from("x"),nextHash=createHash("sha256").update(next).digest("hex"),overflow=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${nextHash}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)},body:next});assert.equal(overflow.status,413);
  }finally{await f.close();}
});

test("server startup removes only abandoned artifact temporary files older than one hour",async()=>{
  let tempPath="";const f=await fixture(32,32,root=>{const dir=join(root,"artifacts","aa");mkdirSync(dir,{recursive:true});tempPath=join(dir,`.${"a".repeat(64)}.123e4567-e89b-12d3-a456-426614174000.tmp`);writeFileSync(tempPath,"partial");const old=new Date(Date.now()-2*60*60_000);utimesSync(tempPath,old,old);});
  try{assert.equal(existsSync(tempPath),false);assert.equal((await fetch(`${f.base}/readyz`)).status,200);}finally{await f.close();}
});

test("artifact garbage collection deletes only old unregistered blobs and is idempotent",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-gc",device_id:"device-gc",runtime_id:"codepilot",session_id:"session-gc",instance_id:"instance-gc",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-gc"}});const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"gc-video-1",title:"GC test"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"gc-seed"}});const job=seeded.body.jobs[0];
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{lease_ms:30_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"gc-claim"}});const lease=claim.body.job;
    const referenced=Buffer.from("referenced artifact"),refHash=createHash("sha256").update(referenced).digest("hex");
    const put=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${refHash}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)},body:referenced});assert.equal(put.status,201);
    assert.equal((await json(f.base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,"POST",{fencing_token:lease.fencing_token,sha256:refHash,size_bytes:referenced.length,artifact_type:"test_artifact"}))).response.status,201);
    const orphan=Buffer.from("orphan blob"),orphanHash=createHash("sha256").update(orphan).digest("hex"),orphanDir=join(f.root,"artifacts",orphanHash.slice(0,2));mkdirSync(orphanDir,{recursive:true});const orphanPath=join(orphanDir,orphanHash);writeFileSync(orphanPath,orphan);const old=new Date(Date.now()-4*24*60*60_000);utimesSync(orphanPath,old,old);
    const gc=await json(f.base,"/api/v1/admin/artifacts/gc",admin("POST",{older_than_hours:72}));assert.equal(gc.response.status,200);assert.equal(gc.body.removed_count,1);assert.deepEqual(gc.body.artifacts.map((item:any)=>item.sha256),[orphanHash]);
    const again=await json(f.base,"/api/v1/admin/artifacts/gc",admin("POST",{older_than_hours:72}));assert.equal(again.body.removed_count,0);
    const downloaded=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${refHash}/content`,{headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(lease.fencing_token)}});assert.equal(downloaded.status,200);
  }finally{await f.close();}
});

test("HTTP API provisions identities, enforces lease fencing, hashes artifacts and resumes publication idempotently",async()=>{
  const f=await fixture();try{
    const ready=await json(f.base,"/readyz");assert.equal(ready.response.status,200);assert.equal(ready.body.private_projection_mode,"off");
    const provision=await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));assert.equal(provision.response.status,201);
    const identity={worker_id:"worker-mac",device_id:"device-mac",runtime_id:"codepilot",session_id:"session-a",instance_id:"instance-a",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-mac"}});assert.equal(created.response.status,201);const token=created.body.token as string;
    const jobs=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"video-123456",title:"BBC item"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"seed-one"}});assert.equal(jobs.response.status,200);assert.equal(jobs.body.jobs.length,1);
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{lease_ms:30_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"claim-one"}});assert.equal(claim.response.status,200);const job=claim.body.job;assert.equal(job.lease_owner,"worker-mac");
    const privateJob=await json(f.base,`/api/v1/jobs/${job.job_id}`,worker(token,"GET",undefined,{"x-fencing-token":String(job.fencing_token)}));assert.equal(privateJob.response.status,200);
    const noFence=await json(f.base,`/api/v1/jobs/${job.job_id}`,worker(token,"GET"));assert.equal(noFence.response.status,400);
    const bytes=Buffer.from("bilingual subtitle artifact"),sha=createHash("sha256").update(bytes).digest("hex");
    const uploaded=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:bytes});assert.equal(uploaded.status,201);
    const registered=await json(f.base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,"POST",{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:"bilingual_srt"}));assert.equal(registered.response.status,201);
    const downloaded=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)}});assert.equal(downloaded.status,200);assert.equal(createHash("sha256").update(Buffer.from(await downloaded.arrayBuffer())).digest("hex"),sha);
    const denied=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"DISCOVERY",status:"PENDING"}));assert.equal(denied.response.status,409);assert.equal(denied.body.error.code,"COORDINATOR_STAGE_GATES_INCOMPLETE");
    const payload={reviewed:true,validator_version:"subtitle-review-1"},receiptSha=createHash("sha256").update(JSON.stringify(payload,Object.keys(payload).sort())).digest("hex");
    const receipt=await json(f.base,`/api/v1/jobs/${job.job_id}/quality-receipts`,worker(token,"POST",{fencing_token:job.fencing_token,receipt_type:"subtitle_review",receipt_sha256:receiptSha,dependency_hash:sha,validator_version:"subtitle-review-1",payload}));assert.equal(receipt.response.status,201);
    const advanced=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"DISCOVERY",status:"PENDING",checkpoint:{hashes:{subtitle:sha}}}));assert.equal(advanced.response.status,200);assert.equal(advanced.body.job.stage,"NATIVE_VALIDATION");
    const staleRead=await fetch(`${f.base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{headers:{authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)}});assert.equal(staleRead.status,409);
    const wrong=await json(f.base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,"PUT",{fencing_token:job.fencing_token,stage:"NATIVE_VALIDATION",status:"PENDING"}));assert.equal(wrong.response.status,409);
    const malformed=await json(f.base,"/api/v1/admin/jobs",admin("GET"));assert.equal(malformed.response.status,200);
  }finally{await f.close();}
});

test("workers cannot grant themselves capabilities or create jobs beyond the initial stage",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-limited",device_id:"device-limited",runtime_id:"codepilot",session_id:"session-limited",instance_id:"instance-limited",platform:"darwin",capabilities:[]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-limited"}});assert.equal(created.response.status,201);const token=created.body.token as string;
    const escalation=await json(f.base,"/api/v1/workers/worker-limited/capabilities",worker(token,"PUT",{capabilities:["bbc.pipeline","firebase.publish"]}));assert.equal(escalation.response.status,403);
    const creation=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"skip-123456",title:"Skip stages",stage:"NATIVE_VALIDATION"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"skip-stage"}});assert.equal(creation.response.status,403);
    const noDiscovery=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"denied-123456",title:"No discovery capability"}]}),headers:{...worker(token,"POST",{jobs:[]}).headers,"idempotency-key":"no-discovery"}});assert.equal(noDiscovery.response.status,403);
  }finally{await f.close();}
});

test("BBC Worker tool inventory is self-updatable without changing other workflow grants",async()=>{
  const f=await fixture();try{
    const bbcWorkflow={workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[{id:"DISCOVERY",completion_artifacts:[],completion_receipts:[]},{id:"NATIVE_VALIDATION",required_capabilities:["elp.native.validate"],completion_artifacts:[],completion_receipts:[]}]};
    const otherWorkflow={workflow_id:"other-workflow",version:"1.0.0",stages:[{id:"DISCOVERY",required_capabilities:["asr"],completion_artifacts:[],completion_receipts:[]}]};
    await json(f.base,"/api/v1/admin/workflows",admin("POST",bbcWorkflow));await json(f.base,"/api/v1/admin/workflows",admin("POST",otherWorkflow));
    const identity={worker_id:"worker-bbc-tools",device_id:"device-bbc-tools",runtime_id:"codepilot",session_id:"session-bbc-tools",instance_id:"instance-bbc-tools",platform:"darwin",capabilities:["bbc.pipeline","asr"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"worker-bbc-tools"}});assert.equal(created.response.status,201);const token=created.body.token as string;
    const update=await json(f.base,"/api/v1/workers/worker-bbc-tools/capabilities",worker(token,"PUT",{capabilities:["bbc.pipeline","asr","elp.native.validate","subtitle.generate"]}));assert.equal(update.response.status,200);
    const state=await json(f.base,"/api/v1/workers/worker-bbc-tools",worker(token,"GET"));assert.deepEqual(state.body.capabilities,["asr","bbc.pipeline"]);assert.deepEqual(state.body.tool_capabilities,["asr","elp.native.validate","subtitle.generate"]);
    const forbiddenUpdate=await json(f.base,"/api/v1/workers/worker-bbc-tools/capabilities",worker(token,"PUT",{capabilities:["bbc.pipeline","firebase.publish"]}));assert.equal(forbiddenUpdate.response.status,403);
    const otherList=await json(f.base,"/api/v1/workflows/other-workflow/jobs",worker(token,"GET"));assert.equal(otherList.response.status,403);
    const otherJobs=await json(f.base,"/api/v1/workflows/other-workflow/jobs",{...worker(token,"POST",{jobs:[{job_key:"other-123456",title:"Other workflow"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"other-job"}});assert.equal(otherJobs.response.status,403);
    const otherClaim=await json(f.base,"/api/v1/workflows/other-workflow/jobs/claim",{...worker(token,"POST",{}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"other-claim"}});assert.equal(otherClaim.response.status,403);
    const bbcClaim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"bbc-123456",title:"BBC item"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"bbc-job"}});assert.equal(bbcClaim.body.jobs.length,1);
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"bbc-claim"}});assert.equal(claim.body.job.stage,"DISCOVERY");
  }finally{await f.close();}
});

test("Coordinator maintenance durably drains claims and requires a fenced exit",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-drain",device_id:"device-drain",runtime_id:"codepilot",session_id:"session-drain",instance_id:"instance-drain",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"worker-drain"}}),token=created.body.token as string;
    await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"drain-video-1",title:"Drain test"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"drain-job"}});
    const old=await json(f.base,"/api/v1/admin/maintenance",admin("POST",{enabled:true}));assert.equal(old.response.status,426);
    const incompatible=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",worker(token,"POST",{},{"x-maintenance-protocol":"1","idempotency-key":"old-worker-claim"}));
    assert.equal(incompatible.response.status,426);assert.equal(incompatible.body.error.code,"UPDATE_REQUIRED");
    const missing=worker(token,"POST",{},{"idempotency-key":"missing-protocol"});const missingHeaders=new Headers(missing.headers);missingHeaders.delete("x-maintenance-protocol");
    assert.equal((await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...missing,headers:missingHeaders})).response.status,426);
    const forbidden=await json(f.base,"/api/v2/maintenance/sessions",worker(token,"POST",{scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"MANUAL",reason_code:"TEST"},{"idempotency-key":"forbidden-global"}));assert.equal(forbidden.response.status,403);
    const begin={scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"MANUAL",reason_code:"TEST"};
    const op=(path:string,body:unknown,key:string)=>json(f.base,"/api/v2/maintenance/"+path,{...admin("POST",body),headers:{...admin("POST",body).headers,"idempotency-key":key}});
    const entered=await op("sessions",begin,"maintenance-enter");assert.equal(entered.response.status,201);
    const drained=await op("sessions/"+entered.body.session_id+"/transition",{generation:entered.body.generation,expected_state_version:1,action:"observe-drain"},"maintenance-drain");assert.equal(drained.body.state,"DRAINED");
    const blocked=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"drain-blocked-claim"}});assert.equal(blocked.response.status,409);
    const wrongExit=await op("sessions/"+entered.body.session_id+"/transition",{generation:"00000000-0000-4000-8000-000000000000",expected_state_version:2,action:"complete",evidence:{kind:"NO_SIDE_EFFECTS"}},"wrong-exit");assert.equal(wrongExit.response.status,409);
    const exited=await op("sessions/"+entered.body.session_id+"/transition",{generation:entered.body.generation,expected_state_version:2,action:"complete",evidence:{kind:"NO_SIDE_EFFECTS"}},"correct-exit");assert.equal(exited.response.status,200);assert.equal(exited.body.state,"COMPLETED");
    const claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"drain-claim"}});assert.equal(claim.response.status,200);assert.equal(claim.body.job.lease_owner,"worker-drain");
    const draining=await op("sessions",begin,"second-enter");assert.equal(draining.response.status,201);const snapshot=await json(f.base,"/api/v2/maintenance/status",admin("GET"));assert.equal(snapshot.body.central_leases.live_jobs,1);assert.equal(snapshot.body.central_leases.drained,false);
    const earlyExit=await op("sessions/"+draining.body.session_id+"/transition",{generation:draining.body.generation,expected_state_version:1,action:"observe-drain"},"early-exit");assert.equal(earlyExit.response.status,409);
    const replayWhileLive=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",worker(token,"POST",{},{"idempotency-key":"drain-claim"}));assert.equal(replayWhileLive.response.status,200);assert.equal(replayWhileLive.body.job.job_id,claim.body.job.job_id);
    const released=await json(f.base,"/api/v1/jobs/"+claim.body.job.job_id+"/lease/release",worker(token,"POST",{fencing_token:claim.body.job.fencing_token}));assert.equal(released.response.status,200);
    const staleReplay=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",worker(token,"POST",{},{"idempotency-key":"drain-claim"}));assert.equal(staleReplay.response.status,409);assert.equal(staleReplay.body.error.code,"COORDINATOR_LEASE_LOST");
  }finally{await f.close();}
});

test("worker cannot forge publisher readback and publish requests fail closed without server publisher",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"publisher-boundary",device_id:"device-boundary",runtime_id:"codepilot",session_id:"session-boundary",instance_id:"instance-boundary",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"publisher-boundary"}});
    const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"publisher-boundary-job",title:"Isolated publication"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"publisher-boundary-job"}});
    const claimed=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{job_key:"publisher-boundary-job"}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"publisher-boundary-claim"}});
    const job=claimed.body.job;
    const forged=await json(f.base,`/api/v1/jobs/${job.job_id}/publications/readback`,worker(token,"POST",{fencing_token:job.fencing_token,idempotency_key:"publisher-boundary-key",manifest_hash:"a".repeat(64),receipt:{verified:true},receipt_sha256:"b".repeat(64)}));
    const publish=await json(f.base,`/api/v1/jobs/${job.job_id}/publications/prepare`,worker(token,"POST",{fencing_token:job.fencing_token,idempotency_key:"publisher-boundary-key",manifest_hash:"a".repeat(64)}));
    assert.equal(seeded.response.status,200);assert.equal(forged.response.status,404);assert.equal(forged.body.error.code,"COORDINATOR_ROUTE_NOT_FOUND");assert.equal(publish.response.status,503);assert.equal(publish.body.error.code,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE");
  }finally{await f.close();}
});

test("worker tokens are independent, revocable, and API failures use structured errors",async()=>{
  const f=await fixture();try{
    const noAuth=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs?limit=3");assert.equal(noAuth.response.status,401);assert.equal(typeof noAuth.body.error.request_id,"string");
    const identity={worker_id:"worker-win",device_id:"device-win",runtime_id:"codepilot",session_id:"session-b",instance_id:"instance-b",platform:"win32",capabilities:[]};
    const response=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-win"}});assert.equal(response.response.status,201);
    const bad=await json(f.base,"/api/v1/admin/workers",admin("POST",{...identity,worker_id:"invalid spaces"}));assert.equal(bad.response.status,400);assert.equal(bad.body.error.code,"COORDINATOR_INPUT_INVALID");
    const revoked=await json(f.base,"/api/v1/admin/workers/worker-win",admin("DELETE"));assert.equal(revoked.response.status,200);
    const after=await json(f.base,"/api/v1/workers/worker-win",worker(response.body.token,"GET"));assert.equal(after.response.status,401);
  }finally{await f.close();}
});

test("dashboard uses a separate read-only token",async()=>{
  const f=await fixture();try{
    assert.equal((await fetch(`${f.base}/dashboard`)).status,200);
    assert.equal((await json(f.base,"/api/v1/dashboard")).response.status,401);
    const dashboard=await json(f.base,"/api/v1/dashboard",{headers:{"x-coordinator-dashboard-token":DASHBOARD}});assert.equal(dashboard.response.status,200);assert.deepEqual(dashboard.body.jobs,[]);
  }finally{await f.close();}
});

test("BBC export API retains its legacy CSV columns and labels imported completion as reconciliation required",async()=>{
  const f=await fixture();try{
    const bbcWorkflow={workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[{id:"DISCOVERY",required_capabilities:["bbc.pipeline"],completion_artifacts:[],completion_receipts:[]}]};
    await json(f.base,"/api/v1/admin/workflows",admin("POST",bbcWorkflow));
    const identity={worker_id:"worker-csv",device_id:"device-csv",runtime_id:"codepilot",session_id:"session-csv",instance_id:"instance-csv",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-csv"}});const token=created.body.token as string;
    const job=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"bbc-export-video",title:"Export test",checkpoint:{source_url:"https://example.test/video",migration_provenance:{legacy_video_id:"export-video",legacy_status:"FIREBASE_VERIFIED",reconciliation_required:true,legacy_csv_row:{index:"9",video_id:"export-video",url:"https://example.test/video",status:"FIREBASE_VERIFIED",notes:"legacy note"}}}}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"csv-job"}});assert.equal(job.response.status,200);
    const exported=await fetch(`${f.base}/api/v1/admin/jobs/export.csv?workflow_id=bbc-pipeline-v1`,admin("GET"));assert.equal(exported.status,200);assert.match(exported.headers.get("content-type")??"",/text\/csv/);
    const csv=await exported.text();assert.ok(csv.startsWith('"index","video_id","url","audio","subtitle","status","notes"\r\n'));assert.match(csv,/"9","export-video","https:\/\/example\.test\/video","","","RECONCILIATION_REQUIRED","legacy note; historical_status=FIREBASE_VERIFIED; coordinator=reconciliation_required; coordinator_status=PENDING"/);
  }finally{await f.close();}
});

test("large worker artifact streams through real Coordinator with hash verification and bounded upload recovery",async()=>{
  const size=96*1024*1024,f=await fixture(size,size+1024,undefined,1);
  const oldCache=process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
  let stalled:ReturnType<typeof request>|undefined;
  try{
    const cache=join(f.root,"worker-cache");mkdirSync(cache);process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=cache;
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-stream",device_id:"device-stream",runtime_id:"codepilot",session_id:"session-stream",instance_id:"instance-stream",platform:"darwin",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"stream-worker"}});
    assert.equal(created.response.status,201);const token=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",{...worker(token,"POST",{jobs:[{job_key:"stream-video",title:"Streaming test"}]}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"stream-seed"}});
    const job=seeded.body.jobs[0],claim=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",{...worker(token,"POST",{lease_ms:300_000}),headers:{...worker(token,"POST",{}).headers,"idempotency-key":"stream-claim"}});
    const lease=claim.body.job,headers={"x-maintenance-protocol":"2",authorization:"Bearer "+token,"x-fencing-token":String(lease.fencing_token)};
    const pathFor=(sha:string)=>f.base+"/api/v1/jobs/"+job.job_id+"/artifacts/"+sha+"/content";
    const first=Buffer.alloc(128,7),firstSha=createHash("sha256").update(first).digest("hex");
    stalled=request(pathFor(firstSha),{method:"PUT",headers:{...headers,"content-length":String(first.length)}});
    stalled.on("error",()=>{});stalled.write(first.subarray(0,1));
    const folder=join(f.root,"artifacts",firstSha.slice(0,2));
    for(let i=0;i<100&&(!existsSync(folder)||!readdirSync(folder).some(n=>n.endsWith(".tmp")));i++)await delay(10);
    assert.ok(existsSync(folder)&&readdirSync(folder).some(n=>n.endsWith(".tmp")),"slow request did not reserve upload slot");
    const second=Buffer.from("another upload"),secondSha=createHash("sha256").update(second).digest("hex");
    const busy=await fetch(pathFor(secondSha),{method:"PUT",headers,body:second});assert.equal(busy.status,503);assert.equal((await busy.json() as any).error.retryable,true);
    stalled.destroy();stalled=undefined;
    for(let i=0;i<100&&readdirSync(folder).some(n=>n.endsWith(".tmp"));i++)await delay(10);
    assert.equal(readdirSync(folder).some(n=>n.endsWith(".tmp")),false);
    const file=join(cache,"large.bin"),fd=openSync(file,"wx");try{ftruncateSync(fd,size);}finally{closeSync(fd);}
    const hash=createHash("sha256");for await(const chunk of createReadStream(file))hash.update(chunk);const sha=hash.digest("hex");
    const config={baseUrl:f.base,workerId:identity.worker_id,token,timeoutMs:20_000};
    await uploadArtifactRemote(config,{jobId:job.job_id,fencingToken:lease.fencing_token,filePath:file,artifactType:"media"});
    const result=await downloadArtifactRemote(config,job.job_id,lease.fencing_token,sha);
    assert.equal(result.size_bytes,size);assert.equal(result.sha256,sha);
    const duplicate=await fetch(pathFor(secondSha),{method:"PUT",headers,body:second});assert.equal(duplicate.status,201);await duplicate.json();
    const mismatch=await fetch(pathFor(secondSha),{method:"PUT",headers,body:Buffer.alloc(second.length,9)});assert.equal(mismatch.status,400);await mismatch.json();
    const stale=request(pathFor(firstSha),{method:"PUT",headers:{...headers,"content-length":String(first.length)}});stalled=stale;
    const staleResult=new Promise<number>((resolve,reject)=>{stale.once("response",res=>{res.resume();res.once("end",()=>resolve(res.statusCode!));});stale.once("error",reject);});
    stale.write(first.subarray(0,1));
    for(let i=0;i<100&&!readdirSync(folder).some(n=>n.endsWith(".tmp"));i++)await delay(10);
    assert.ok(readdirSync(folder).some(n=>n.endsWith(".tmp")));
    const released=await json(f.base,"/api/v1/jobs/"+job.job_id+"/lease/release",worker(token,"POST",{fencing_token:lease.fencing_token}));
    assert.equal(released.response.status,200);
    stale.end(first.subarray(1));assert.equal(await staleResult,409);stalled=undefined;
    assert.equal(existsSync(join(folder,firstSha)),false);

  }finally{stalled?.destroy();if(oldCache===undefined)delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=oldCache;await f.close();}
});

test("job keys accept leading YouTube punctuation and report invalid fields",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-keys",device_id:"device-keys",runtime_id:"codepilot",session_id:"session-keys",instance_id:"instance-keys",platform:"win32",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-keys"}});
    const token=created.body.token;
    const path="/api/v1/workflows/bbc-pipeline-v1/jobs";
    const bad=await json(f.base,path,worker(token,"POST",{jobs:[{job_key:"bad key",title:"test"}]},{"idempotency-key":"bad-keys"}));
    assert.equal(bad.response.status,400);assert.equal(bad.body.error.fields[0].path,"jobs.0.job_key");
    const good=await json(f.base,path,worker(token,"POST",{jobs:[{job_key:"-abcdefghij",title:"test"},{job_key:"_abcdefghij",title:"test"}]},{"idempotency-key":"good-keys"}));
    assert.equal(good.response.status,200);
    const claim=await json(f.base,path+"/claim",worker(token,"POST",{job_key:"-abcdefghij"},{"idempotency-key":"claim-keys"}));
    assert.equal(claim.body.job.job_key,"-abcdefghij");
  }finally{await f.close();}
});

test("BBC pool API rejects cross-slot writes and reports authoritative counts",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-pool",device_id:"device-pool",runtime_id:"codepilot",session_id:"session-pool",instance_id:"instance-pool",platform:"win32",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"provision-pool"}});
    const token=created.body.token as string,path="/api/v1/workflows/bbc-pipeline-v1/jobs";
    await json(f.base,path,worker(token,"POST",{jobs:Array.from({length:6},(_,i)=>({job_key:"api-pool-"+i,title:"Pool test"}))},{"idempotency-key":"seed-pool"}));
    const results=await Promise.all([1,2,3,4,5,1].map((slot,i)=>json(f.base,path+"/claim",worker(token,"POST",{agent_slot:slot},{"x-bbc-agent-slot":String(slot),"idempotency-key":"claim-pool-"+i}))));
    assert.ok(results.every(r=>r.response.status===200));
    const jobs=results.map(r=>r.body.job).filter(Boolean);
    assert.equal(jobs.length,5);assert.equal(new Set(jobs.map(j=>j.job_id)).size,5);
    const page=await json(f.base,path+"?limit=1",worker(token,"GET"));
    assert.equal(page.body.summary.total_count,6);assert.equal(page.body.summary.status_counts.RUNNING,5);assert.equal(page.body.next_offset,1);
    assert.equal(page.body.worker_pool.version,1);assert.equal(page.body.worker_pool.active_count,5);
    const job=jobs.find(j=>j.agent_slot===2),lease="/api/v1/jobs/"+job.job_id+"/lease/release";
    const wrong=await json(f.base,lease,worker(token,"POST",{fencing_token:job.fencing_token},{"x-bbc-agent-slot":"1"}));
    assert.equal(wrong.response.status,409);assert.equal(wrong.body.error.code,"COORDINATOR_AGENT_SLOT_CONFLICT");
    const correct=await json(f.base,lease,worker(token,"POST",{fencing_token:job.fencing_token},{"x-bbc-agent-slot":"2"}));
    assert.equal(correct.response.status,200);
  }finally{await f.close();}
});

test("Recovery API grants exact held job only and allows fenced artifact readback",async()=>{
  const f=await fixture();try{
    await json(f.base,"/api/v1/admin/workflows",admin("POST",workflow));
    const identity={worker_id:"worker-recovery",device_id:"device-recovery",runtime_id:"codepilot",session_id:"session-recovery",instance_id:"instance-recovery",platform:"win32",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"recovery-provision"}});
    const credential=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",worker(credential,"POST",{jobs:[{job_key:"recovery-video-1",title:"Recovery test"},{job_key:"recovery-video-2",title:"Untouched"}]},{"idempotency-key":"recovery-seed"}));
    const held=seeded.body.jobs.find((job:any)=>job.job_key==="recovery-video-1");
    const claimed=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs/claim",worker(credential,"POST",{job_key:held.job_key},{"idempotency-key":"recovery-initial"}));
    const initial=claimed.body.job;
    const checkpoint=await json(f.base,`/api/v1/jobs/${held.job_id}/checkpoint`,worker(credential,"PUT",{stage:initial.stage,status:"REVIEW_REQUIRED",fencing_token:initial.fencing_token,checkpoint:{doubt:"cue 165"}}));
    assert.equal(checkpoint.response.status,200);
    const route=`/api/v1/jobs/${held.job_id}/recovery-claim`;
    const mismatch=await json(f.base,route,worker(credential,"POST",{expected_status:"FAILED"},{"idempotency-key":"recovery-mismatch"}));
    assert.equal(mismatch.body.job,null);
    const recovery=await json(f.base,route,worker(credential,"POST",{expected_status:"REVIEW_REQUIRED",agent_slot:2},{"idempotency-key":"recovery-claim","x-bbc-agent-slot":"2"}));
    assert.equal(recovery.response.status,200);
    const lease=recovery.body.job;
    assert.equal(lease.job_id,held.job_id);assert.equal(lease.checkpoint.doubt,"cue 165");assert.equal(lease.attempt,initial.attempt);assert.equal(lease.agent_slot,2);
    const artifacts=await json(f.base,`/api/v1/jobs/${held.job_id}/artifacts`,worker(credential,"GET",undefined,{"x-fencing-token":String(lease.fencing_token),"x-bbc-agent-slot":"2"}));
    assert.equal(artifacts.response.status,200);
    assert.equal(artifacts.body.manifest_hash,coordinatorPublicationManifestHash(lease,artifacts.body.artifacts));
    const released=await json(f.base,`/api/v1/jobs/${held.job_id}/lease/release`,worker(credential,"POST",{fencing_token:lease.fencing_token},{"x-bbc-agent-slot":"2"}));
    assert.equal(released.response.status,200);
    const list=await json(f.base,"/api/v1/workflows/bbc-pipeline-v1/jobs",worker(credential,"GET"));
    assert.equal(list.body.jobs.find((job:any)=>job.job_id===held.job_id).status,"REVIEW_REQUIRED");
    assert.equal(list.body.jobs.find((job:any)=>job.job_key==="recovery-video-2").status,"PENDING");
  }finally{await f.close();}
});

test("Publisher reuses the configured artifact ceiling instead of the old 20 MiB ceiling",async()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-publisher-size-"));
  // An intentionally invalid empty subtitle stops at the downstream file gate,
  // before ffmpeg or any Firebase network calls. This isolates the Coordinator size gate.
  const server=createCoordinatorServer({databasePath:join(root,"state.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,
    maxArtifactBytes:32*1024*1024,
    publisherTarget:{project:"demo-size-test",bucket:"demo-size-test.appspot.com",uid:"size-test"},publisherToken:"p".repeat(48)});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const base="http://127.0.0.1:"+address.port;
  try{
    const workflowId="bbc-pipeline-v1";
    assert.equal((await json(base,"/api/v1/admin/workflows",admin("POST",{workflow_id:workflowId,version:"1",stages:[{id:"DISCOVERY"},{id:"FIREBASE_SYNCHRONIZATION"}]}))).response.status,201);
    const identity={worker_id:"publisher-size-worker",device_id:"device-size",runtime_id:"codepilot",session_id:"session-size",instance_id:"instance-size",platform:"win32",capabilities:["bbc.pipeline"]};
    const enrolled=await json(base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"publisher-size-worker"}});
    assert.equal(enrolled.response.status,201);const token=enrolled.body.token as string;
    const jobKey="DemoSize001",title="Synthetic publication size regression";
    const seeded=await json(base,"/api/v1/workflows/"+workflowId+"/jobs",worker(token,"POST",{jobs:[{job_key:jobKey,title}]},{"idempotency-key":"size-seed"}));assert.equal(seeded.response.status,200);
    const first=await json(base,"/api/v1/workflows/"+workflowId+"/jobs/claim",worker(token,"POST",{lease_ms:120_000},{"idempotency-key":"size-first"}));assert.equal(first.response.status,200);
    const initial=first.body.job;
    const advanced=await json(base,"/api/v1/jobs/"+initial.job_id+"/checkpoint",worker(token,"PUT",{fencing_token:initial.fencing_token,stage:"DISCOVERY",status:"PENDING"}));assert.equal(advanced.response.status,200);
    const claimed=await json(base,"/api/v1/workflows/"+workflowId+"/jobs/claim",worker(token,"POST",{lease_ms:120_000},{"idempotency-key":"size-claim"}));assert.equal(claimed.response.status,200);const job=claimed.body.job;
    const rows:Array<{artifact_type:string;sha256:string;size_bytes:number;stage:string;dependency_hash:null}>=[];
    for(const [type,bytes] of [["media",Buffer.alloc(21*1024*1024,7)],["bilingual_srt",Buffer.alloc(0)],["learning_content",Buffer.from("{}")]] as const){
      const sha=createHash("sha256").update(bytes).digest("hex");
      const put=await fetch(base+"/api/v1/jobs/"+job.job_id+"/artifacts/"+sha+"/content",{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:"Bearer "+token,"x-fencing-token":String(job.fencing_token)},body:bytes});
      assert.equal(put.status,201,type);
      const reg=await json(base,"/api/v1/jobs/"+job.job_id+"/artifacts",worker(token,"POST",{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:type}));assert.equal(reg.response.status,201,type);
      rows.push({artifact_type:type,sha256:sha,size_bytes:bytes.length,stage:job.stage,dependency_hash:null});
    }
    const manifest=coordinatorPublicationManifestHash({job_id:job.job_id,job_key:jobKey,title,checkpoint:{}},rows);
    const malformed={status:"READY"};
    const rejected=await json(base,"/api/v1/jobs/"+job.job_id+"/quality-receipts",worker(token,"POST",{fencing_token:job.fencing_token,receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(malformed),dependency_hash:manifest,validator_version:"synthetic-size-test",payload:malformed}));
    assert.equal(rejected.response.status,400);
    assert.equal(rejected.body.error.code,"COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID");
    const quality={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
    const receipt=await json(base,"/api/v1/jobs/"+job.job_id+"/quality-receipts",worker(token,"POST",{fencing_token:job.fencing_token,receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(quality),dependency_hash:manifest,validator_version:"synthetic-size-test",payload:quality}));assert.equal(receipt.response.status,201);
    const prepared=await json(base,"/api/v1/jobs/"+job.job_id+"/publications/prepare",worker(token,"POST",{fencing_token:job.fencing_token,idempotency_key:"size-publication",manifest_hash:manifest},{"idempotency-key":"size-publication"}));assert.equal(prepared.response.status,202);
    const publication=(await json(base,"/api/v1/admin/publications/"+prepared.body.publication_id,admin("GET"))).body.publication;
    assert.equal(publication?.state,"REQUESTED","Coordinator queues the validated request without executing Firebase work");
    const claimedPublisher=await json(base,"/api/v1/publisher/claim",{method:"POST",headers:{"content-type":"application/json","x-coordinator-publisher-token":"p".repeat(48)},body:JSON.stringify({owner:"publisher-size-test"})});
    assert.equal(claimedPublisher.response.status,200);assert.equal(claimedPublisher.body.publication.publication.publication_id,prepared.body.publication_id);
    assert.equal(claimedPublisher.body.publication.artifacts.media.size_bytes,21*1024*1024,"21 MiB media remains available through the external Publisher contract");
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});

test("manifest is deterministic for identical hashes registered at different stages; legacy order remains verifiable",()=>{
  const job={job_id:"job",job_key:"DemoV3Test1",title:"Test",checkpoint:{category:"news"}};
  const ref={artifact_type:"v3_final_preflight",sha256:"a".repeat(64),size_bytes:100,dependency_hash:"b".repeat(64)};
  const rows=[{...ref,stage:"LOCAL_PUBLICATION"},{...ref,stage:"FIREBASE_SYNCHRONIZATION"}];
  const current=coordinatorPublicationManifestHash(job,rows);
  assert.equal(current,coordinatorPublicationManifestHash(job,[...rows].reverse()));
  assert.notEqual(current,coordinatorPublicationManifestHash(job,rows,true));
  assert.equal(current,coordinatorPublicationManifestHash(job,[...rows].reverse(),true));
  assert.notEqual(current,coordinatorPublicationManifestHash(job,[rows[0]!]));
  assert.notEqual(current,coordinatorPublicationManifestHash(job,[rows[0]!,{...rows[1]!,dependency_hash:"c".repeat(64)}]));
});

test("Historical title repair over existing checkpoint API honors recovery fence and agent slot",async()=>{
  const f=await fixture();try{
    const workflowId="bbc-pipeline-v1",video="DemoTitle01",title="Verified historical BBC title";
    await json(f.base,"/api/v1/admin/workflows",admin("POST",{workflow_id:workflowId,version:"1",stages:[{id:"DISCOVERY",required_capabilities:["bbc.pipeline"]},{id:"LOCAL_PUBLICATION",required_capabilities:["bbc.library.write"]},{id:"FIREBASE_SYNCHRONIZATION"}]}));
    const identity={worker_id:"title-repair-test",device_id:"title-repair-device",runtime_id:"codepilot",session_id:"title-repair-session",instance_id:"title-repair-instance",platform:"win32",capabilities:["bbc.pipeline"]};
    const created=await json(f.base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"title-test-enroll"}});
    const credential=created.body.token as string;
    const seeded=await json(f.base,"/api/v1/workflows/"+workflowId+"/jobs",worker(credential,"POST",{jobs:[{job_key:video,title:video,checkpoint:{migration_provenance:{legacy_video_id:video,reconciliation_required:false}}}]},{"idempotency-key":"title-test-seed"}));
    const job=seeded.body.jobs[0],route="/api/v1/jobs/"+job.job_id;
    const claim=async(key:string)=>{const x=await json(f.base,"/api/v1/workflows/"+workflowId+"/jobs/claim",worker(credential,"POST",{job_key:video},{"idempotency-key":key}));assert.equal(x.response.status,200);return x.body.job;};
    let lease=await claim("title-test-claim1");
    assert.equal((await json(f.base,route+"/checkpoint",worker(credential,"PUT",{fencing_token:lease.fencing_token,stage:"DISCOVERY",status:"PENDING"}))).response.status,200);
    lease=await claim("title-test-claim2");
    assert.equal((await json(f.base,route+"/checkpoint",worker(credential,"PUT",{fencing_token:lease.fencing_token,stage:"LOCAL_PUBLICATION",status:"BLOCKED"}))).response.status,200);
    const recovered=await json(f.base,route+"/recovery-claim",worker(credential,"POST",{expected_status:"BLOCKED",agent_slot:2},{"idempotency-key":"title-test-recover","x-bbc-agent-slot":"2"}));
    assert.equal(recovered.response.status,200);lease=recovered.body.job;
    assert.equal(lease.agent_slot,2);
    const source={video_id:video,title,channel_id:"UC16niRr50-MSBwiO3YDb3RA",availability:"public",method:"yt-dlp-source-metadata"};
    const bytes=Buffer.from(JSON.stringify(source)),sha=createHash("sha256").update(bytes).digest("hex"),headers={"x-fencing-token":String(lease.fencing_token),"x-bbc-agent-slot":"2"};
    const upload=await fetch(f.base+route+"/artifacts/"+sha+"/content",{...worker(credential,"PUT",undefined,headers),body:bytes});
    assert.equal(upload.status,201);
    const artifact=await json(f.base,route+"/artifacts",worker(credential,"POST",{fencing_token:lease.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:"historical_source_metadata"},headers));
    assert.equal(artifact.response.status,201);
    const payload={...source,source_artifact_sha256:sha,fencing_token:lease.fencing_token};
    const receipt=await json(f.base,route+"/quality-receipts",worker(credential,"POST",{fencing_token:lease.fencing_token,receipt_type:"historical_metadata_review",receipt_sha256:hashCanonical(payload),dependency_hash:sha,validator_version:"fixture",payload},headers));
    assert.equal(receipt.response.status,201);
    const body={fencing_token:lease.fencing_token,stage:"LOCAL_PUBLICATION",status:"RUNNING",patch:{historical_title_repair:{title,receipt_id:receipt.body.receipt_id}}};
    const denied=await json(f.base,route+"/checkpoint",worker(credential,"PUT",body,{"x-bbc-agent-slot":"1"}));assert.notEqual(denied.response.status,200);
    const repaired=await json(f.base,route+"/checkpoint",worker(credential,"PUT",body,headers));assert.equal(repaired.response.status,200);assert.equal(repaired.body.job.title,title);assert.equal(repaired.body.job.status,"RUNNING");
    const snapshot=await json(f.base,route+"/artifacts",worker(credential,"GET",undefined,headers));
    assert.equal(snapshot.response.status,200);assert.equal(snapshot.body.manifest_hash,coordinatorPublicationManifestHash(repaired.body.job,snapshot.body.artifacts));
    assert.notEqual(snapshot.body.manifest_hash,coordinatorPublicationManifestHash(lease,snapshot.body.artifacts));
  }finally{await f.close();}
});

test("Category provisioning decision is bound to publication manifest without changing legacy shape",()=>{
  const job={job_id:"job",job_key:"DemoCat0001",title:"Test",checkpoint:{category:"語言與溝通"}};
  const legacy=coordinatorPublicationManifestHash(job,[]);
  assert.equal(legacy,hashCanonical({job_id:job.job_id,job_key:job.job_key,title:job.title,category:job.checkpoint.category,artifacts:[]}));
  const decision={mode:"create",category:job.checkpoint.category,taxonomy_hash:"a".repeat(64),reason:"No existing category fits this test."};
  const updated={...job,checkpoint:{...job.checkpoint,category_resolution:decision}};
  assert.notEqual(coordinatorPublicationManifestHash(updated,[]),legacy);
  assert.notEqual(coordinatorPublicationManifestHash(updated,[]),coordinatorPublicationManifestHash({...updated,checkpoint:{...updated.checkpoint,category_resolution:{...decision,taxonomy_hash:"b".repeat(64)}}},[]));
});

test("Category taxonomy API is authenticated, scoped and read-only",async()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-taxonomy-"));
  const uid="taxonomy-test-owner";
  const row=(field:string,id:string,value:string,owner=uid)=>({name:"projects/test/databases/(default)/documents/users/"+owner+"/libraryChanges/"+field+"_"+id,fields:{ownerId:{stringValue:owner},field:{stringValue:field},entityId:{stringValue:id},value:{stringValue:value}}});
  let reads=0,writes=0;
  const firestore=createServer((req,res)=>{
    if(req.method==="GET"&&req.url==="/api/v1/categories") {res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({root:"英文學習",categories:["科技與人工智慧"],taxonomy_hash:"a".repeat(64),aliases:{"國際新聞":"國際局勢與戰爭"}}));return;}
    if(req.method==="GET"&&req.url?.endsWith("/users/"+uid+"/syncV3/categoryTaxonomy")){res.writeHead(404).end();return;}
    if(req.method!=="POST" || !req.url?.endsWith("/users/"+uid+":runQuery")){writes++;res.writeHead(405).end();return;}
    const chunks:Buffer[]=[];
    req.on("data",chunk=>chunks.push(Buffer.from(chunk)));
    req.on("end",()=>{
      const query=JSON.parse(Buffer.concat(chunks).toString("utf8")).structuredQuery;
      assert.equal(query.where.fieldFilter.op,"IN");
      assert.deepEqual(query.where.fieldFilter.value.arrayValue.values.map((v:{stringValue:string})=>v.stringValue),["folderName","folderParent","folderDeleted"]);
      reads++;
      const candidates=[row("folderName","root","英文學習"),row("folderName","cat","科技與人工智慧"),row("folderParent","cat","root"),row("folderName","hidden","不應回傳","other")];
      const documents=candidates.filter(d=>d.fields.ownerId.stringValue===uid).map(d=>({...d,name:d.name.replace("projects/test/","projects/taxonomy-test/")}));
      res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(documents.map(document=>({document}))));
    });
  });
  await new Promise<void>(resolve=>firestore.listen(0,"127.0.0.1",resolve));
  const address=firestore.address();assert.ok(address&&typeof address!=="string");
  const publisherToken=ADMIN;
  const server=createCoordinatorServer({databasePath:join(root,"state.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,
    publisherTarget:{project:"taxonomy-test",bucket:"taxonomy-test.appspot.com",uid},publisherToken,publisherBaseUrl:"http://127.0.0.1:"+address.port});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const a=server.address();assert.ok(a&&typeof a!=="string");const base="http://127.0.0.1:"+a.port;
  try{
    const route="/api/v1/workflows/bbc-pipeline-v1/categories";
    assert.equal((await json(base,route)).response.status,401);
    await json(base,"/api/v1/admin/workflows",admin("POST",workflow));
    const enroll=async(id:string,capabilities:string[])=>{
      const identity={worker_id:id,device_id:id,runtime_id:"test",session_id:"test",instance_id:id,platform:"win32",capabilities};
      const enrolled=await json(base,"/api/v1/admin/workers",{...admin("POST",identity),headers:{...admin("POST",identity).headers,"idempotency-key":"taxonomy-"+id}});
      assert.equal(enrolled.response.status,201);return enrolled.body.token as string;
    };
    const unrelated=await enroll("taxonomy-unrelated",["unrelated.read"]);
    assert.equal((await json(base,route,worker(unrelated,"GET"))).response.status,403);assert.equal(reads,0);
    const authorized=await enroll("taxonomy-bbc",["bbc.pipeline"]);
    const response=await json(base,route,worker(authorized,"GET"));
    assert.equal(response.response.status,200);
    assert.equal(response.body.root,"英文學習");assert.deepEqual(response.body.categories,["科技與人工智慧"]);
    assert.match(response.body.taxonomy_hash,/^[a-f0-9]{64}$/);assert.equal(response.body.aliases["國際新聞"],"國際局勢與戰爭");
    assert.equal(JSON.stringify(response.body).includes(uid),false);assert.equal(reads,0);assert.equal(writes,0);
  }finally{
    await new Promise<void>(resolve=>server.close(()=>resolve()));await new Promise<void>(resolve=>firestore.close(()=>resolve()));await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});

test("V3 prepare HTTP assembles quality receipt from stored evidence and exposes publisher status",async()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-publisher-contract-")),databasePath=join(root,"state.sqlite3"),artifactDirectory=join(root,"artifacts");
  const token="v".repeat(48),workerId="publisher-contract-http",now=Date.now();
  const db=openCoordinatorDatabase(databasePath);
  const media="a".repeat(64),subtitle="b".repeat(64),learning="c".repeat(64),comparison="d".repeat(64),decision="e".repeat(64),preflight="f".repeat(64);
  const hashes={media,subtitle,learning_content:learning},combined=hashCanonical(hashes),jobKey="HttpV3Test1",title="Synthetic V3 receipt";
  const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:media,subtitle_sha256:subtitle,comparison_sha256:comparison,decision_sha256:decision};
  const checkpoint={quality_pipeline_version:3,hashes,v3_freeze:freeze,v3_final_preflight:{status:"READY",sha256:preflight,dependency_hash:combined}};
  registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
  issueWorker(db,{worker_id:workerId,device_id:"device-http",runtime_id:"codepilot",session_id:"session-http",instance_id:"instance-http",platform:"win32",capabilities:["bbc.pipeline"]},now,token);
  const job=createJobs(db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:jobKey,title,stage:"FIREBASE_SYNCHRONIZATION",checkpoint}],now).jobs[0]!;
  const claimed=claimNextJob(db,workerId,BBC_COORDINATOR_WORKFLOW.workflow_id,120000,now)!;
  const lease={worker_id:workerId,fencing_token:claimed.fencing_token};
  for(const [type,sha,dependency_hash] of [["media",media,media],["bilingual_srt",subtitle,media],["v3_full_comparison",comparison,hashCanonical({media,subtitle})],["v3_subtitle_decision",decision,subtitle],["learning_content",learning,subtitle],["v3_final_preflight",preflight,combined]] as const)
    registerArtifact(db,job.job_id,lease,{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash,storage_key:sha.slice(0,2)+"/"+sha},now+1);
  const seed=(stage:string,type:string,dep:string,payload:Record<string,unknown>,validator_version="fixture")=>{
    const r=submitQualityReceipt(db,job.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(payload),dependency_hash:dep,validator_version,payload},now+1);
    db.prepare("UPDATE coordinator_quality_receipts SET stage=? WHERE receipt_id=?").run(stage,r.receipt_id);
  };
  seed("DOWNLOAD","media_validation",media,{full_decode:true,media_sha256:media});
  seed("SUBTITLE_REVIEW","subtitle_review",subtitle,freeze,"bbc-quality-v3");
  seed("LEARNING_CONTENT_GENERATION","learning_review",learning,{kit_validation:"valid",subtitle_sha256:subtitle,learning_content_sha256:learning});
  seed("CONTENT_VALIDATION","content_validation",combined,{ok:true,hashes,stale:false});
  seed("NATIVE_VALIDATION","native_validation",combined,{status:"PASSED",subtitle_sha256:subtitle,learning_content_sha256:learning});
  seed("LOCAL_PUBLICATION","local_publication",combined,{status:"READY",media_sha256:media,subtitle_sha256:subtitle,learning_content_sha256:learning});
  const manifest=coordinatorPublicationManifestHash({job_id:job.job_id,job_key:jobKey,title,checkpoint},listJobArtifacts(db,job.job_id) as Array<Record<string,any>>);
  db.close();
  // The synthetic blobs are deliberately absent: Publisher must stop before provider I/O.
  const publisherToken=ADMIN;
  const server=createCoordinatorServer({databasePath,artifactDirectory,adminToken:ADMIN,publisherToken,publisherTarget:{project:"demo-contract-http",bucket:"demo-contract-http.appspot.com",uid:"fixture"},
    publisherProjectionRequired:true,publisherProjectionCanaryMaterialId:"bbc_"+jobKey});

  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  try{
    const path="/api/v1/jobs/"+job.job_id+"/publications/prepare";
    const body={fencing_token:lease.fencing_token,idempotency_key:"contract-http",manifest_hash:manifest};
    const prepared=await json(base,path,worker(token,"POST",body,{"idempotency-key":"contract-http"}));
    assert.equal(prepared.response.status,202);
    const inspect=openCoordinatorDatabase(databasePath);
    try{
      const stored=inspect.prepare("SELECT payload_json,dependency_hash FROM coordinator_quality_receipts WHERE job_id=? AND receipt_type=?").get(job.job_id,"firebase_publication_quality") as {payload_json:string;dependency_hash:string};
      const payload=JSON.parse(stored.payload_json);
      assert.equal(stored.dependency_hash,manifest);
      assert.equal(payload.source,"coordinator-derived-v3");
      assert.equal(payload.quality_review_status,"PASSED");
      assert.equal(payload.quality_gate.native_validation,true);
    }finally{inspect.close();}
    const statusPath="/api/v1/jobs/"+job.job_id+"/publications/"+prepared.body.publication_id;
    const status=(await json(base,statusPath,worker(token,"GET"))).body;
    assert.equal(status.state,"REQUESTED");
    const claimRoute="/api/v1/publisher/claim",publisherRequest=(path:string,body:unknown,auth=publisherToken)=>json(base,path,{method:"POST",headers:{"content-type":"application/json","x-coordinator-publisher-token":auth},body:JSON.stringify(body)});
    assert.equal((await publisherRequest(claimRoute,{owner:"publisher-invalid"},"x")).response.status,401);
    assert.equal((await publisherRequest(claimRoute,{owner:"old-publisher"})).response.status,409);
    assert.equal((await json(base,statusPath,worker(token,"GET"))).body.state,"REQUESTED");
    const canaryDb=openCoordinatorDatabase(databasePath);
    try{const q=canaryDb.prepare("SELECT execution_attempt FROM coordinator_publications WHERE publication_id=?");assert.equal((q.get(prepared.body.publication_id) as {execution_attempt:number}).execution_attempt,0);
      assert.equal(claimPublication(canaryDb,"not-allowed",Date.now(),120_000,"bbc_other"),null);
      assert.equal((q.get(prepared.body.publication_id) as {execution_attempt:number}).execution_attempt,0);
    }finally{canaryDb.close();}
    const claim=await publisherRequest(claimRoute,{owner:"publisher-contract-test",content_projection_protocol:1});
    assert.equal(claim.response.status,200);assert.equal(claim.body.publication.publication.publication_id,prepared.body.publication_id);
    const secondClaim=await publisherRequest(claimRoute,{owner:"publisher-contract-test-2",content_projection_protocol:1});assert.equal(secondClaim.body.publication,null,"the active publication lease cannot be claimed twice");
    const afterClaim=(await json(base,statusPath,worker(token,"GET"))).body;assert.equal(afterClaim.state,"PUBLISHING");assert.equal(afterClaim.publisher_revision,null);
    const renewPath=`/api/v1/publisher/publications/${prepared.body.publication_id}/renew`;
    assert.equal((await publisherRequest(renewPath,{owner:"publisher-contract-test"})).response.status,200);
    const invalidComplete=await publisherRequest(`/api/v1/publisher/publications/${prepared.body.publication_id}/complete`,{owner:"publisher-contract-test",receipt:{schema_version:1}});
    assert.equal(invalidComplete.response.status,400,"Coordinator rejects completion without Firebase readback evidence");
    const completePath="/api/v1/publisher/publications/"+prepared.body.publication_id+"/complete";
    const work=claim.body.publication;
    const validReceipt={schema_version:1,source:"coordinator-external-publisher",publication_id:prepared.body.publication_id,
      publication_generation:work.publication.publication_generation,manifest_hash:manifest,quality_receipt_id:work.quality_receipt.receipt_id,
      verified_at:new Date().toISOString(),result:{firebase_sync_status:"VERIFIED",owner_uid:"fixture",material_id:"bbc_"+jobKey,
      readback:{media,subtitle,reviewed_learning_content:learning,learning_content:learning}}};
    const blocked=await publisherRequest(completePath,{owner:"publisher-contract-test",receipt:validReceipt});
    assert.equal(blocked.response.status,400);
    const projectionPath="/api/v1/publisher/publications/"+prepared.body.publication_id+"/projection-claim";
    assert.equal((await publisherRequest(projectionPath,{owner:"publisher-contract-test"},"x")).response.status,401);
    assert.equal((await publisherRequest(projectionPath,{owner:"wrong-owner"})).response.status,409);
    const first=(await publisherRequest(projectionPath,{owner:"publisher-contract-test"}));
    assert.equal(first.response.status,200);assert.equal(first.body.claim.executionAttempt,1);
    assert.equal(first.body.claim.materialId,"bbc_"+jobKey);
    assert.equal((await json(base,statusPath,worker(token,"GET"))).body.state,"PUBLISHING");
    const failed=await publisherRequest(`/api/v1/publisher/publications/${prepared.body.publication_id}/fail`,{owner:"publisher-contract-test",error_code:"TEST_PUBLISHER_CRASH_AFTER_EXTERNAL_WRITE"});
    assert.equal(failed.response.status,200);assert.equal(failed.body.state,"RECONCILE_REQUIRED");
    const retryDb=openCoordinatorDatabase(databasePath);
    try{retryDb.prepare("UPDATE coordinator_publications SET publisher_lease_until_ms=? WHERE publication_id=? AND state='RECONCILE_REQUIRED'").run(Date.now()-1,prepared.body.publication_id);}finally{retryDb.close();}
    const retry=await publisherRequest(claimRoute,{owner:"publisher-contract-retry",content_projection_protocol:1});
    assert.equal(retry.response.status,200);
    assert.equal(retry.body.publication.publication.execution_attempt,2);
    assert.equal((await publisherRequest(projectionPath,{owner:"publisher-contract-test"})).response.status,409);
    const live=(await publisherRequest(projectionPath,{owner:"publisher-contract-retry"})).body.claim;
    assert.equal(live.executionAttempt,2);
    const projection={schema_version:1,scope:"private",materialId:live.materialId,releaseId:"release-fixture",generation:1,manifestSha256:"a".repeat(64),pageCount:1,publicationId:live.publicationId,publicationGeneration:live.publicationGeneration,executionAttempt:live.executionAttempt};
    assert.equal((await publisherRequest(completePath,{owner:"publisher-contract-retry",receipt:{...validReceipt,content_projection:{...projection,executionAttempt:1}}})).response.status,400);
    const completed=await publisherRequest(completePath,{owner:"publisher-contract-retry",receipt:{...validReceipt,publisher_revision:"a".repeat(40),content_projection:projection}});
    assert.equal(completed.response.status,200);
    const observed=(await json(base,statusPath,worker(token,"GET"))).body;assert.equal(observed.publisher_revision,"a".repeat(40));assert.equal(observed.completed,true);
    const receiptDb=openCoordinatorDatabase(databasePath);
    try{
      const row=receiptDb.prepare("SELECT state,receipt_json FROM coordinator_publications WHERE publication_id=?").get(prepared.body.publication_id) as {state:string;receipt_json:string};
      assert.equal(row.state,"COMPLETED");
      assert.equal(JSON.parse(row.receipt_json).content_projection.executionAttempt,2);
    }finally{receiptDb.close();}
    // Platform catalog receipts also pass when publisherProjectionRequired=true without private projection,
    // while unexpected content_projection on platform scope is still rejected.
    const dbPlat=openCoordinatorDatabase(databasePath);
    try{dbPlat.prepare("UPDATE coordinator_publications SET state='PUBLISHING',publisher_owner='publisher-contract-retry',publisher_lease_until_ms=? WHERE publication_id=?").run(Date.now()+60_000,prepared.body.publication_id);}finally{dbPlat.close();}
    assert.equal((await publisherRequest(completePath,{owner:"publisher-contract-retry",receipt:{...validReceipt,catalog_scope:"platform",result:{...validReceipt.result,owner_uid:"platform",catalog_scope:"platform"},content_projection:projection}})).response.status,500);
    const platformComplete=await publisherRequest(completePath,{owner:"publisher-contract-retry",receipt:{...validReceipt,catalog_scope:"platform",publisher_revision:"a".repeat(40),result:{...validReceipt.result,owner_uid:"platform",catalog_scope:"platform"}}});
    assert.equal(platformComplete.response.status,200);

    // Unrecognized OS errors must not leak filesystem paths to the worker.
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});

test("P0.2 HTTP correction registration derives missing dependency and repairs legacy NULL only after exact replay",async()=>{
  const f=await fixture();
  const db=openCoordinatorDatabase(join(f.root,"db","state.sqlite3"));
  const now=Date.now(), workerId="p02-worker", credential="k".repeat(48), media="a".repeat(64);
  const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
  const original={schema:"bbc-full-asr-summary-v3",media_sha256:media,duration_ms:1000,windows:[],segments:[{start_ms:100,end_ms:300,text:"Incorrect"}],decoded_coverage:"full",limitations:"fixture"};
  const originalBytes=Buffer.from(JSON.stringify(original)), originalSha=hash(originalBytes);
  const correction={schema:"bbc-transcript-corrections-v1",media_sha256:media,original_artifact_sha256:originalSha,corrections:[{segment_id:"segment:0",original_text:"Incorrect",corrected_text:"Correct",reason:"Fixture demonstrates verified correction evidence.",evidence:[{type:"other",reference:"synthetic fixture",observation:"The synthetic source confirms the corrected text."}]}]};
  const correctionBytes=Buffer.from(JSON.stringify(correction)),correctionSha=hash(correctionBytes);
  const revisedBytes=Buffer.from(JSON.stringify(applyTranscriptCorrections(original,correction,originalSha))),revisedSha=hash(revisedBytes);
  const checkpoint={quality_pipeline_version:3,hashes:{media},v3_transcript_path:"ASR",v3_full_asr:{sha256:originalSha,media_sha256:media,decoded_coverage:"full"}};
  try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
    issueWorker(db,{worker_id:workerId,device_id:"p02-device",runtime_id:"codepilot",session_id:"p02-session",instance_id:"p02-instance",platform:"win32",capabilities:["bbc.pipeline"]},now,credential);
    const job=createJobs(db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"P02Test0001",title:"Synthetic correction replay",stage:"TRANSCRIPTION",checkpoint}],now).jobs[0]!;
    const claimed=claimNextJob(db,workerId,BBC_COORDINATOR_WORKFLOW.workflow_id,120000,now)!;
    assert.equal(claimed.job_id,job.job_id);
    const lease={worker_id:workerId,fencing_token:claimed.fencing_token};
    const save=(b:Buffer,sha:string)=>{const dir=join(f.root,"artifacts",sha.slice(0,2));mkdirSync(dir,{recursive:true});writeFileSync(join(dir,sha),b);};
    save(originalBytes,originalSha);save(correctionBytes,correctionSha);save(revisedBytes,revisedSha);
    for(const [sha,b] of [[originalSha,originalBytes],[revisedSha,revisedBytes]] as const)registerArtifact(db,job.job_id,lease,{sha256:sha,size_bytes:b.length,artifact_type:"asr_candidate",dependency_hash:media,storage_key:sha.slice(0,2)+"/"+sha},now+1);
    const register=(dependency?:string,fence=claimed.fencing_token)=>json(f.base,"/api/v1/jobs/"+job.job_id+"/artifacts",worker(credential,"POST",{fencing_token:fence,sha256:correctionSha,size_bytes:correctionBytes.length,artifact_type:"transcript_correction",...(dependency?{dependency_hash:dependency}:{})},{"x-bbc-agent-slot":"1"}));
    const rejected=await register("b".repeat(64));assert.ok(rejected.response.status>=400,JSON.stringify(rejected.body));
    const fresh=await register();assert.equal(fresh.response.status,201,JSON.stringify(fresh.body));assert.equal(fresh.body.created,true);
    const ref=()=>db.prepare("SELECT dependency_hash,schema_version FROM coordinator_artifact_refs WHERE job_id=? AND artifact_type='transcript_correction' AND sha256=?").get(job.job_id,correctionSha) as {dependency_hash:string|null;schema_version:string|null};
    assert.deepEqual(ref(),{dependency_hash:originalSha,schema_version:"bbc-transcript-corrections-v1"});
    // Reproduce pre-fix persisted state in the isolated test database only.
    const saved={...checkpoint,v3_original_asr_candidate:{sha256:originalSha},v3_transcript_correction:{sha256:correctionSha,original_sha256:originalSha,revised_sha256:revisedSha},v3_full_asr:{...checkpoint.v3_full_asr,sha256:revisedSha}};
    db.prepare("UPDATE coordinator_jobs SET checkpoint_json=? WHERE job_id=?").run(JSON.stringify(saved),job.job_id);
    db.prepare("UPDATE coordinator_artifact_refs SET dependency_hash=NULL,schema_version=NULL WHERE job_id=? AND artifact_type='transcript_correction'").run(job.job_id);
    assert.equal(ref().dependency_hash,null);
    const wrong=await register(revisedSha);assert.ok(wrong.response.status>=400);assert.equal(ref().dependency_hash,null);
    const stale=await register(originalSha,claimed.fencing_token+1);assert.ok(stale.response.status>=400);assert.equal(ref().dependency_hash,null);
    db.prepare("UPDATE coordinator_jobs SET checkpoint_json=? WHERE job_id=?").run(JSON.stringify({...saved,v3_full_asr:{...saved.v3_full_asr,sha256:"c".repeat(64)},v3_transcript_correction:{...saved.v3_transcript_correction,revised_sha256:"c".repeat(64)}}),job.job_id);
    const badReplay=await register();assert.ok(badReplay.response.status>=400);assert.equal(ref().dependency_hash,null);
    db.prepare("UPDATE coordinator_jobs SET checkpoint_json=? WHERE job_id=?").run(JSON.stringify(saved),job.job_id);
    const repaired=await register();assert.equal(repaired.response.status,201,JSON.stringify(repaired.body));assert.equal(repaired.body.repaired,true);
    assert.deepEqual(ref(),{dependency_hash:originalSha,schema_version:"bbc-transcript-corrections-v1"});
    const retry=await register();assert.equal(retry.response.status,201,JSON.stringify(retry.body));assert.equal(retry.body.created,false);assert.equal(retry.body.repaired,undefined);
    const events=db.prepare("SELECT COUNT(*) AS count FROM coordinator_events WHERE job_id=? AND event_type='ARTIFACT_DEPENDENCY_REPAIRED'").get(job.job_id) as {count:number};assert.equal(events.count,1);
    db.prepare("UPDATE coordinator_artifact_refs SET dependency_hash=? WHERE job_id=? AND artifact_type='transcript_correction'").run("d".repeat(64),job.job_id);
    const conflict=await register();assert.ok(conflict.response.status>=400);assert.equal(ref().dependency_hash,"d".repeat(64));
  }finally{db.close();await f.close();}
});
