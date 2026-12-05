import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import {
  authenticateWorker, claimNextJob, createJobs, hashCanonical, issueWorker, listJobArtifacts,
  getJob, openCoordinatorDatabase, preparePublication, registerArtifact,
  registerWorkflow, reportCheckpoint, revokeWorker, submitQualityReceipt, recoverBbcCoordinatorStage, beginBbcPublication, resumeBbcPublication, completeBbcPublication, markBbcPublicationAmbiguous, assertBbcPublisherOwnership, exportProgressCsv, releaseLease, type WorkerIdentity,
} from "./store.js";

const NOW=1_800_000_000_000;
const WORKFLOW={workflow_id:"bbc-pipeline",version:"1.0.0",stages:[
  {id:"SUBTITLE_REVIEW",completion_artifacts:["bilingual_srt"],completion_receipts:["subtitle_review"]},
  {id:"NATIVE_VALIDATION",required_capabilities:["elp.native.validate"],completion_receipts:["native_validation"]},
  {id:"FIREBASE_SYNCHRONIZATION",completion_receipts:["firebase_readback"]},
  {id:"FINAL_VERIFICATION",completion_receipts:["final_verification"]},
]};
function worker(id:string,capabilities:string[]=[]):WorkerIdentity{return {worker_id:id,device_id:`device-${id}`,runtime_id:"codepilot",session_id:"session-1",instance_id:`instance-${id}`,platform:"darwin",capabilities};}
function fixture(){const root=mkdtempSync(join(tmpdir(),"coordinator-test-")),dbPath=join(root,"db","coordinator.sqlite3"),db=openCoordinatorDatabase(dbPath);registerWorkflow(db,WORKFLOW,NOW);return {root,db,dbPath,close(){db.close();rmSync(root,{recursive:true,force:true});}};}
function threadClaim(databasePath:string,workerId:string,workflowId:string,now:number):Promise<unknown>{
  return new Promise((resolve,reject)=>{const child=new Worker(new URL("./claim-child.js",import.meta.url),{workerData:{databasePath,workerId,workflowId,now}});child.once("message",resolve);child.once("error",reject);child.once("exit",code=>{if(code!==0)reject(new Error(`CLAIM_THREAD_EXIT_${code}`));});});
}

test("workflow and per-device credentials are idempotent and independently revocable",()=>{
  const f=fixture();try{
    const macToken="m".repeat(48),windowsToken="w".repeat(48);
    issueWorker(f.db,worker("mac"),NOW,macToken);issueWorker(f.db,worker("windows"),NOW,windowsToken);
    assert.equal(authenticateWorker(f.db,macToken,NOW+1).worker_id,"mac");
    assert.equal(authenticateWorker(f.db,windowsToken,NOW+2).worker_id,"windows");
    assert.throws(()=>issueWorker(f.db,worker("mac"),NOW,"other-secret"),/COORDINATOR_WORKER_EXISTS/);
    revokeWorker(f.db,"mac",NOW+3);
    assert.throws(()=>authenticateWorker(f.db,macToken,NOW+4),/COORDINATOR_AUTH_(INVALID|REQUIRED)/);
    assert.equal(authenticateWorker(f.db,windowsToken,NOW+5).worker_id,"windows");
  }finally{f.close();}
});

test("parallel workers receive one atomic claim and a monotonically increasing fencing token",async()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac"),NOW);issueWorker(f.db,worker("windows"),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-001",title:"BBC video"}],NOW);
    const [a,b]=await Promise.all([threadClaim(f.dbPath,"mac",WORKFLOW.workflow_id,NOW),threadClaim(f.dbPath,"windows",WORKFLOW.workflow_id,NOW)]);
    const claims=[a,b].filter(Boolean);assert.equal(claims.length,1);assert.equal((claims[0] as {fencing_token:number}).fencing_token,1);
    const job=claims[0] as {job_id:string;lease_owner:string};assert.ok(["mac","windows"].includes(job.lease_owner));
  }finally{f.close();}
});

test("expired lease is recovered using coordinator time and rejects the stale worker",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac"),NOW);issueWorker(f.db,worker("windows"),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-002",title:"BBC video"}],NOW);
    const first=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!;
    assert.equal(claimNextJob(f.db,"windows",WORKFLOW.workflow_id,30_000,NOW+30_001),null);
    const second=claimNextJob(f.db,"windows",WORKFLOW.workflow_id,30_000,NOW+32_002)!;
    assert.equal(second.fencing_token,first.fencing_token+1);
    assert.equal(second.lease_owner,"windows");
    assert.throws(()=>reportCheckpoint(f.db,first.job_id,{worker_id:"mac",fencing_token:first.fencing_token},{stage:first.stage,status:"PENDING"},NOW+32_003),/COORDINATOR_LEASE_LOST/);
  }finally{f.close();}
});

test("capability routing waits for the platform that can run a required validation",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("windows",["asr.cpu"]),NOW);issueWorker(f.db,worker("mac",["elp.native.validate"]),NOW);
    createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-003",title:"BBC video",stage:"NATIVE_VALIDATION"}],NOW);
    assert.equal(claimNextJob(f.db,"windows",WORKFLOW.workflow_id,30_000,NOW),null);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW);assert.equal(job?.lease_owner,"mac");
  }finally{f.close();}
});

test("BBC stage transition hands discovery work to a worker with the declared next-stage capability",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-bbc-routing-")),db=openCoordinatorDatabase(join(root,"coordinator.sqlite3"));try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,NOW);issueWorker(db,worker("discovery",["bbc.pipeline"]),NOW);issueWorker(db,worker("downloader",["youtube.download"]),NOW);
    createJobs(db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"bbc-video-007",title:"BBC item"}],NOW);
    const first=claimNextJob(db,"discovery",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW)!;assert.equal(first.stage,"DISCOVERY");
    const next=reportCheckpoint(db,first.job_id,{worker_id:"discovery",fencing_token:first.fencing_token},{stage:"DISCOVERY",status:"PENDING"},NOW+1);assert.equal(next.stage,"DOWNLOAD");
    assert.equal(claimNextJob(db,"discovery",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+2),null);
    assert.equal(claimNextJob(db,"downloader",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+2)?.stage,"DOWNLOAD");
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test("checkpoint manifests deduplicate artifact bytes and require verified quality receipts before stage advance",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac"),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-004",title:"BBC video"}],NOW);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!;
    const sha="a".repeat(64),payload={reviewed:true,validator_version:"subtitle-review-2"},receiptHash=hashCanonical(payload);
    registerArtifact(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{sha256:sha,size_bytes:100,artifact_type:"bilingual_srt",storage_key:`${sha.slice(0,2)}/${sha}`},NOW+1);
    assert.equal(listJobArtifacts(f.db,job.job_id).length,1);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{stage:job.stage,status:"PENDING"},NOW+2),/COORDINATOR_STAGE_GATES_INCOMPLETE/);
    submitQualityReceipt(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{receipt_type:"subtitle_review",receipt_sha256:receiptHash,dependency_hash:sha,validator_version:"subtitle-review-2",payload},NOW+3);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{stage:job.stage,status:"PENDING",checkpoint:{hashes:{subtitle:"e".repeat(64)}}},NOW+3),/COORDINATOR_STAGE_GATES_INCOMPLETE/);
    const next=reportCheckpoint(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{stage:job.stage,status:"PENDING",checkpoint:{artifact_manifest:[{sha256:sha}],hashes:{subtitle:sha}}},NOW+4);
    assert.equal(next.stage,"NATIVE_VALIDATION");assert.deepEqual(next.required_capabilities,["elp.native.validate"]);
  }finally{f.close();}
});

test("publication request is idempotent and worker-provided Firebase readback is not an authority",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac",["elp.native.validate"]),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-005",title:"BBC video",stage:"FIREBASE_SYNCHRONIZATION"}],NOW);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!;const manifest="b".repeat(64);
    const one=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{idempotency_key:"bbc-video-005-current",manifest_hash:manifest},NOW+1);
    const two=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{idempotency_key:"bbc-video-005-current",manifest_hash:manifest},NOW+2);
    assert.equal(one.publication_id,two.publication_id);assert.throws(()=>preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{idempotency_key:"bbc-video-005-current",manifest_hash:"c".repeat(64)},NOW+3),/COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT/);
    assert.equal(one.state,"REQUESTED");
  }finally{f.close();}
});

test("SQLite online backup reopens with its jobs and checkpoints intact",async()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac"),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-006",title:"Persisted BBC video",checkpoint:{artifact_manifest:[{sha256:"d".repeat(64)}]}}],NOW);
    const before=getJob(f.db,String((f.db.prepare("SELECT job_id FROM coordinator_jobs WHERE job_key=?").get("bbc-video-006") as {job_id:string}).job_id))!;
    const backupPath=join(f.root,"snapshot.sqlite3");await f.db.backup(backupPath);
    const restored=openCoordinatorDatabase(backupPath);try{const after=getJob(restored,before.job_id);assert.deepEqual(after,before);assert.equal(Number(restored.pragma("integrity_check",{simple:true})==="ok"),1);}finally{restored.close();}
  }finally{f.close();}
});

function centralBbcFixture(legacy=false){
  const root=mkdtempSync(join(tmpdir(),"bbc-integrated-test-")),db=openCoordinatorDatabase(join(root,"state.sqlite3"));
  const wf=BBC_COORDINATOR_WORKFLOW;
  const old={...wf,stages:wf.stages.map(s=>s.id==="FIREBASE_SYNCHRONIZATION"?{...s,required_capabilities:["firebase.publish","firebase.readback"]}:s.id==="FINAL_VERIFICATION"?{...s,required_capabilities:["firebase.readback"]}:s)};
  registerWorkflow(db,legacy?old:wf,NOW);
  if(legacy)registerWorkflow(db,wf,NOW+1);
  const caps=["elp.kit.validate","elp.native.validate","bbc.library.write","bbc.pipeline"];
  issueWorker(db,worker("new-worker",caps),NOW);
  issueWorker(db,worker("old-worker",[...caps,"firebase.publish","firebase.readback"]),NOW);
  const hashes={media:"a".repeat(64),subtitle:"b".repeat(64),learning_content:"c".repeat(64)};
  const manifest=hashCanonical(hashes);
  const [job]=createJobs(db,wf.workflow_id,[{job_key:"BbcTest12345",title:"Test material",stage:"CONTENT_VALIDATION",max_attempts:20,checkpoint:{hashes}}],NOW);
  for(const [i,stage,type] of [[0,"CONTENT_VALIDATION","content_validation"],[1,"NATIVE_VALIDATION","native_validation"],[2,"LOCAL_PUBLICATION","local_publication"]] as const){
    const claim=claimNextJob(db,"new-worker",wf.workflow_id,30_000,NOW+2+i*10)!;
    const lease={worker_id:"new-worker",fencing_token:claim.fencing_token};
    if(i===0)for(const [kind,sha] of [["audio",hashes.media],["bilingual_srt",hashes.subtitle],["learning_content",hashes.learning_content]] as const)
      registerArtifact(db,job!.job_id,lease,{sha256:sha,size_bytes:10,artifact_type:kind,storage_key:sha.slice(0,2)+"/"+sha},NOW+3);
    const payload={passed:true,stage};
    submitQualityReceipt(db,job!.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"test-v1",payload},NOW+4+i*10);
    reportCheckpoint(db,job!.job_id,lease,{stage,status:"PENDING"},NOW+5+i*10);
  }
  const cfg={project:"demo-bbc",bucket:"demo-bbc.appspot.com",uid:"test-owner"};
  return {root,db,jobId:job!.job_id,hashes,manifest,cfg,wf,close(){db.close();rmSync(root,{recursive:true,force:true});}};
}

test("legacy worker and v1 definition are compatible but cannot submit publisher receipts or skip Firebase",()=>{
  const f=centralBbcFixture(true);try{
    const job=claimNextJob(f.db,"old-worker",f.wf.workflow_id,30_000,NOW+40)!;
    assert.deepEqual(job.required_capabilities,["bbc.pipeline"]);
    const lease={worker_id:"old-worker",fencing_token:job.fencing_token};
    assert.throws(()=>reportCheckpoint(f.db,f.jobId,lease,{stage:"FIREBASE_SYNCHRONIZATION",status:"PENDING"},NOW+41),/SERVER_PUBLICATION_REQUIRED/);
    const payload={verified:true};
    assert.throws(()=>submitQualityReceipt(f.db,f.jobId,lease,{receipt_type:"firebase_readback",receipt_sha256:hashCanonical(payload),dependency_hash:f.manifest,validator_version:"legacy",payload},NOW+41),/SERVER_RECEIPT_FORBIDDEN/);
    releaseLease(f.db,f.jobId,lease,NOW+42);
    const next=claimNextJob(f.db,"new-worker",f.wf.workflow_id,30_000,NOW+43)!;
    assert.equal(next.stage,"FIREBASE_SYNCHRONIZATION");
    assert.throws(()=>reportCheckpoint(f.db,f.jobId,lease,{stage:next.stage,status:"RUNNING"},NOW+44),/LEASE_LOST/);
  }finally{f.close();}
});
test("central recovery only repairs unleased historical final rows with complete bound local evidence",()=>{
  const f=centralBbcFixture();try{
    const job=claimNextJob(f.db,"old-worker",f.wf.workflow_id,30_000,NOW+40)!;
    assert.throws(()=>recoverBbcCoordinatorStage(f.db,f.jobId,NOW+41),/NOT_ELIGIBLE/);
    releaseLease(f.db,f.jobId,{worker_id:"old-worker",fencing_token:job.fencing_token},NOW+42);
    // Historical fault injection in the isolated fixture only.
    f.db.prepare("UPDATE coordinator_jobs SET stage='FINAL_VERIFICATION',status='REVIEW_REQUIRED' WHERE job_id=?").run(f.jobId);
    const restored=recoverBbcCoordinatorStage(f.db,f.jobId,NOW+43);
    assert.equal(restored.stage,"FIREBASE_SYNCHRONIZATION");assert.equal(restored.status,"RETRYABLE");
    assert.throws(()=>recoverBbcCoordinatorStage(f.db,f.jobId,NOW+44),/NOT_ELIGIBLE/);
  }finally{f.close();}
});
test("server-owned publication validates manifest, fences worker, commits readback and projects CSV from one ledger",()=>{
  const f=centralBbcFixture();try{
    const job=claimNextJob(f.db,"new-worker",f.wf.workflow_id,30_000,NOW+40)!;
    const lease={worker_id:"new-worker",fencing_token:job.fencing_token};
    const request={idempotency_key:"fixture-key",manifest_hash:f.manifest};
    assert.throws(()=>beginBbcPublication(f.db,f.jobId,lease,{...request,manifest_hash:"f".repeat(64)},f.cfg,NOW+41),/MANIFEST_MISMATCH/);
    const intent=beginBbcPublication(f.db,f.jobId,lease,request,f.cfg,NOW+42);
    assert.throws(()=>beginBbcPublication(f.db,f.jobId,lease,request,f.cfg,NOW+43),/STATE_INVALID/);
    assert.throws(()=>reportCheckpoint(f.db,f.jobId,lease,{stage:job.stage,status:"RUNNING",checkpoint:{hashes:{media:"d".repeat(64)}}},NOW+43),/PUBLICATION_CONFLICT/);
    const readback={...f.hashes,...Object.fromEntries(["asset_index","material_index","subtitle_en","subtitle_zh","learning_index","materialTitle"].map(k=>[k,"e".repeat(64)]))};
    const receipt={owner_uid:f.cfg.uid,video_id:job.job_key,material_id:"bbc_"+job.job_key,firebase_sync_status:"VERIFIED",readback,publication_generation:intent.generation,manifest_hash:f.manifest,learning_storage_path:["users",f.cfg.uid,"learning","bbc_"+job.job_key,f.hashes.learning_content].join("/"),remote_fence_sha256:hashCanonical({generation:intent.generation,manifestHash:intent.manifest_hash,ownerId:intent.target.uid,materialId:intent.target.material_id,publicationId:intent.publication_id})};
    assert.throws(()=>completeBbcPublication(f.db,intent,{...receipt,readback:f.hashes},NOW+44),/READBACK_REQUIRED/);
    assert.throws(()=>completeBbcPublication(f.db,intent,{...receipt,learning_storage_path:["users",f.cfg.uid,"learning","bbc_"+job.job_key,"current"].join("/")},NOW+44),/IMMUTABLE_LEARNING_PATH_REQUIRED/);
    assert.throws(()=>completeBbcPublication(f.db,intent,{...receipt,owner_uid:"wrong"},NOW+44),/MISMATCH/);
    releaseLease(f.db,f.jobId,lease,NOW+44);
    assert.equal(claimNextJob(f.db,"old-worker",f.wf.workflow_id,30_000,NOW+45),null);
    const done=completeBbcPublication(f.db,intent,receipt,NOW+46);
    assert.equal(done.stage,"FINAL_VERIFICATION");assert.equal(done.status,"COMPLETED");
    const csv=exportProgressCsv(f.db,f.wf.workflow_id);
    assert.ok(csv.includes("firebase_sync_receipt_sha256"));assert.ok(csv.includes(hashCanonical(receipt)));assert.ok(csv.includes("COMPLETED"));
    assert.throws(()=>completeBbcPublication(f.db,intent,receipt,NOW+47),/LEASE_LOST/);
  }finally{f.close();}
});
test("ambiguous central publisher outcome is durable, cannot be replayed or claimed by a worker",()=>{
  const f=centralBbcFixture();try{
    const job=claimNextJob(f.db,"new-worker",f.wf.workflow_id,30_000,NOW+40)!;
    const lease={worker_id:"new-worker",fencing_token:job.fencing_token};
    const intent=beginBbcPublication(f.db,f.jobId,lease,{idempotency_key:"ambiguous-key",manifest_hash:f.manifest},f.cfg,NOW+41);
    markBbcPublicationAmbiguous(f.db,intent,NOW+42);
    assert.throws(()=>resumeBbcPublication(f.db,f.jobId,f.cfg,NOW+43),/NOT_ELIGIBLE/);
    assert.throws(()=>assertBbcPublisherOwnership(f.db,intent,NOW+43),/LEASE_LOST/);
    releaseLease(f.db,f.jobId,lease,NOW+44);
    assert.equal(claimNextJob(f.db,"old-worker",f.wf.workflow_id,30_000,NOW+45),null);
    const row=f.db.prepare("SELECT state FROM coordinator_publications WHERE publication_id=?").get(intent.publication_id) as {state:string};
    assert.equal(row.state,"RECONCILE_REQUIRED");
    assert.throws(()=>resumeBbcPublication(f.db,f.jobId,{...f.cfg,uid:"other"},NOW+46),/CONFLICT/);
    const resumed=resumeBbcPublication(f.db,f.jobId,f.cfg,NOW+47);
    assert.equal(resumed.generation,intent.generation);
    assert.equal(resumed.publication_id,intent.publication_id);
    assert.notEqual(resumed.publisher_owner,intent.publisher_owner);
    assert.throws(()=>assertBbcPublisherOwnership(f.db,intent,NOW+48),/LEASE_LOST/);
    assert.throws(()=>resumeBbcPublication(f.db,f.jobId,f.cfg,NOW+48),/NOT_ELIGIBLE/);

  }finally{f.close();}
});
