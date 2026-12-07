import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import {
  authenticateWorker, claimNextJob, createJobs, exportProgressCsv, getBbcWorkerToolCapabilities, hashCanonical, issueWorker, listJobArtifacts, releaseLease, getBbcWorkerPool, assertBbcAgentSlot, listWorkflowJobPage,
  getCoordinatorMaintenance, getJob, openCoordinatorDatabase, preparePublication, registerArtifact, claimPublication, finishPublication,
  registerWorkflow, reportCheckpoint, revokeWorker, setCoordinatorMaintenance, submitQualityReceipt, type WorkerIdentity,
} from "./store.js";

const NOW=1_800_000_000_000;
const WORKFLOW={workflow_id:"other-workflow",version:"1.0.0",stages:[
  {id:"SUBTITLE_REVIEW",completion_artifacts:["bilingual_srt"],completion_receipts:["subtitle_review"]},
  {id:"NATIVE_VALIDATION",required_capabilities:["elp.native.validate"],completion_receipts:["native_validation"]},
  {id:"FIREBASE_SYNCHRONIZATION",completion_receipts:["firebase_readback"]},
  {id:"FINAL_VERIFICATION",completion_receipts:["final_verification"]},
]};
function worker(id:string,capabilities:string[]=["workflow.other-workflow"]):WorkerIdentity{return {worker_id:id,device_id:`device-${id}`,runtime_id:"codepilot",session_id:"session-1",instance_id:`instance-${id}`,platform:"darwin",capabilities};}
function fixture(){const root=mkdtempSync(join(tmpdir(),"coordinator-test-")),dbPath=join(root,"db","coordinator.sqlite3"),db=openCoordinatorDatabase(dbPath);registerWorkflow(db,WORKFLOW,NOW);return {root,db,dbPath,close(){db.close();rmSync(root,{recursive:true,force:true});}};}
function threadClaim(databasePath:string,workerId:string,workflowId:string,now:number,agentSlot?:number):Promise<unknown>{
  return new Promise((resolve,reject)=>{const child=new Worker(new URL("./claim-child.js",import.meta.url),{workerData:{databasePath,workerId,workflowId,now,agentSlot}});child.once("message",resolve);child.once("error",reject);child.once("exit",code=>{if(code!==0)reject(new Error(`CLAIM_THREAD_EXIT_${code}`));});});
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

test("Coordinator prioritizes the furthest-progressed eligible stage",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("mac",["bbc.pipeline"]),NOW);
    createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[
      {job_key:"pending-discovery",title:"Earlier stage",stage:"DISCOVERY"},
      {job_key:"near-complete",title:"Near completion",stage:"FINAL_VERIFICATION"},
    ],NOW);
    assert.equal(claimNextJob(f.db,"mac",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW)?.job_key,"near-complete");
  }finally{f.close();}
});

test("checkpoint RETRYABLE is bounded and REVIEW_REQUIRED jobs stay isolated from later claims",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("mac",["bbc.pipeline"]),NOW);
    createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[
      {job_key:"needs-review",title:"Hold for evidence",stage:"DISCOVERY",max_attempts:1},
      {job_key:"next-video",title:"Continue batch",stage:"DISCOVERY",max_attempts:1},
    ],NOW);
    const first=claimNextJob(f.db,"mac",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW)!;
    const review=reportCheckpoint(f.db,first.job_id,{worker_id:"mac",fencing_token:first.fencing_token},{stage:first.stage,status:"REVIEW_REQUIRED",checkpoint:{quality_convergence:{unresolved:[{severity:"P1",cue:4,reason:"name spelling unconfirmed"}]}}},NOW+1);
    assert.equal(review.status,"REVIEW_REQUIRED");assert.equal(review.lease_owner,null);
    const next=claimNextJob(f.db,"mac",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+2)!;
    assert.notEqual(next.job_id,first.job_id);
    const failed=reportCheckpoint(f.db,next.job_id,{worker_id:"mac",fencing_token:next.fencing_token},{stage:next.stage,status:"RETRYABLE"},NOW+3);
    assert.equal(failed.status,"FAILED");assert.equal(failed.lease_owner,null);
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
    issueWorker(f.db,worker("windows",["workflow.other-workflow","asr.cpu"]),NOW);issueWorker(f.db,worker("mac",["elp.native.validate"]),NOW);
    createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"bbc-video-003",title:"BBC video",stage:"NATIVE_VALIDATION"}],NOW);
    assert.equal(claimNextJob(f.db,"windows",WORKFLOW.workflow_id,30_000,NOW),null);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW);assert.equal(job?.lease_owner,"mac");
  }finally{f.close();}
});

test("unreconciled BBC migration candidates remain unavailable to every worker",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac",["bbc.pipeline","workflow.other-workflow"]),NOW);
    createJobs(f.db,WORKFLOW.workflow_id,[
      {job_key:"bbc-migrated-ambiguous",title:"Historical item",checkpoint:{migration_provenance:{reconciliation_required:true,legacy_status:"COMPLETED"}}},
      {job_key:"bbc-new-unprocessed",title:"New item"},
    ],NOW);
    assert.equal(claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW, "bbc-migrated-ambiguous"),null);
    const eligible=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW,"bbc-new-unprocessed");
    assert.equal(eligible?.job_key,"bbc-new-unprocessed");
    assert.equal(eligible?.lease_owner,"mac");
  }finally{f.close();}
});

test("BBC authorization lets a stage-limited legacy worker continue across all stages",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-bbc-routing-")),db=openCoordinatorDatabase(join(root,"coordinator.sqlite3"));try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,NOW);issueWorker(db,worker("asr-only",["asr"]),NOW);
    createJobs(db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"bbc-video-007",title:"BBC item"}],NOW);
    const first=claimNextJob(db,"asr-only",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW)!;assert.equal(first.stage,"DISCOVERY");
    const next=reportCheckpoint(db,first.job_id,{worker_id:"asr-only",fencing_token:first.fencing_token},{stage:"DISCOVERY",status:"PENDING"},NOW+1);assert.equal(next.stage,"DOWNLOAD");assert.equal(next.attempt,0);
    const downloading=claimNextJob(db,"asr-only",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+2)!;assert.equal(downloading.stage,"DOWNLOAD");assert.equal(downloading.attempt,1);
    const mediaHash="f".repeat(64),receiptPayload={decoded:true},receiptHash=hashCanonical(receiptPayload);
    submitQualityReceipt(db,downloading.job_id,{worker_id:"asr-only",fencing_token:downloading.fencing_token},{receipt_type:"media_validation",receipt_sha256:receiptHash,dependency_hash:mediaHash,validator_version:"test",payload:receiptPayload},NOW+3);
    const classified=reportCheckpoint(db,downloading.job_id,{worker_id:"asr-only",fencing_token:downloading.fencing_token},{stage:"DOWNLOAD",status:"PENDING",checkpoint:{hashes:{media:mediaHash}}},NOW+4);assert.equal(classified.stage,"CLASSIFICATION");assert.equal(classified.attempt,0);
    const nextStage=claimNextJob(db,"asr-only",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+5)!;assert.equal(nextStage.stage,"CLASSIFICATION");assert.equal(nextStage.attempt,1);
    assert.deepEqual(getBbcWorkerToolCapabilities(db,"asr-only"),["asr"]);
    assert.equal(BBC_COORDINATOR_WORKFLOW.stages.every(stage=>!("required_capabilities" in stage)),true);
    assert.throws(()=>claimNextJob(db,"unregistered",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+6),/COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED/);
    createJobs(db,BBC_COORDINATOR_WORKFLOW.workflow_id,BBC_COORDINATOR_WORKFLOW.stages.map((stage,index)=>({job_key:`bbc-stage-${index}`,title:stage.id,stage:stage.id})),NOW+7);
    releaseLease(db,nextStage.job_id,{worker_id:"asr-only",fencing_token:nextStage.fencing_token},NOW+7);
    for(const stage of BBC_COORDINATOR_WORKFLOW.stages){const job=claimNextJob(db,"asr-only",BBC_COORDINATOR_WORKFLOW.workflow_id,30_000,NOW+8,`bbc-stage-${BBC_COORDINATOR_WORKFLOW.stages.indexOf(stage)}`);assert.equal(job?.stage,stage.id);assert.ok(job);releaseLease(db,job.job_id,{worker_id:"asr-only",fencing_token:job.fencing_token},NOW+9);}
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
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!;const manifest="b".repeat(64),target={project:"demo-test",bucket:"demo-test.appspot.com",uid:"isolated-owner",material_id:"bbc_bbc-video-005"};
    const payload={quality_review_status:"PASSED"},quality=submitQualityReceipt(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"test",payload},NOW+1);
    const request={idempotency_key:"bbc-video-005-current",manifest_hash:manifest,target,quality_receipt_id:quality.receipt_id};
    const one=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},request,NOW+2);
    const two=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},request,NOW+3);
    assert.equal(one.publication_id,two.publication_id);assert.throws(()=>preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{...request,manifest_hash:"c".repeat(64)},NOW+3),/COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT/);
    assert.equal(one.state,"REQUESTED");
    assert.equal(getJob(f.db,job.job_id)?.status,"BLOCKED");
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{stage:job.stage,status:"PENDING"},NOW+4),/COORDINATOR_LEASE_LOST/);
    const publisher=claimPublication(f.db,"publisher-a",NOW+4)!;assert.equal(publisher.publication_id,one.publication_id);assert.equal(claimPublication(f.db,"publisher-b",NOW+4),null);
    const recovered=claimPublication(f.db,"publisher-b",NOW+120_005)!;assert.equal(recovered.publisher_owner,"publisher-b");assert.throws(()=>finishPublication(f.db,publisher,"publisher-a",{server_generated:true},NOW+120_006),/COORDINATOR_PUBLISHER_OWNERSHIP_LOST/);
    finishPublication(f.db,recovered,"publisher-b",{server_generated:true},NOW+120_007);assert.equal(getJob(f.db,job.job_id)?.status,"COMPLETED");
  }finally{f.close();}
});

test("safe drain pauses new Publisher claims and waits for active Firebase publication",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac",["bbc.pipeline","workflow.other-workflow"]),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"drain-publish-1",title:"Safe publisher drain",stage:"FIREBASE_SYNCHRONIZATION"}],NOW);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!,manifest="c".repeat(64),target={project:"demo-test",bucket:"demo-test.appspot.com",uid:"isolated-owner",material_id:"bbc_drain-publish-1"};
    const payload={quality_review_status:"PASSED"},quality=submitQualityReceipt(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"test",payload},NOW+1);
    const prepared=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{idempotency_key:"drain-publish-1",manifest_hash:manifest,target,quality_receipt_id:quality.receipt_id},NOW+2);
    const initial=setCoordinatorMaintenance(f.db,true,undefined,NOW+3);assert.equal(initial.drained,true);assert.equal(claimPublication(f.db,"publisher-a",NOW+4),null);
    setCoordinatorMaintenance(f.db,false,initial.generation,NOW+5);const publisher=claimPublication(f.db,"publisher-a",NOW+6)!;assert.equal(publisher.publication_id,prepared.publication_id);
    const draining=setCoordinatorMaintenance(f.db,true,undefined,NOW+7),snapshot=getCoordinatorMaintenance(f.db,NOW+7);assert.equal(snapshot.publishing_count,1);assert.equal(snapshot.drained,false);
    assert.equal(claimPublication(f.db,"publisher-b",NOW+8),null);assert.throws(()=>setCoordinatorMaintenance(f.db,false,draining.generation,NOW+9),/COORDINATOR_MAINTENANCE_NOT_DRAINED/);
    finishPublication(f.db,publisher,"publisher-a",{server_generated:true,readback_verified:true},NOW+10);
    assert.equal(getCoordinatorMaintenance(f.db,NOW+11).drained,true);setCoordinatorMaintenance(f.db,false,draining.generation,NOW+12);
    assert.equal(getJob(f.db,job.job_id)?.status,"COMPLETED");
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

test("existing Coordinator schema upgrade starts in safe drain and keeps the database writable after authorized exit",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-safe-upgrade-")),path=join(root,"coordinator.sqlite3");let db=openCoordinatorDatabase(path);try{
    registerWorkflow(db,WORKFLOW,NOW);issueWorker(db,worker("mac",["bbc.pipeline","workflow.other-workflow"]),NOW);createJobs(db,WORKFLOW.workflow_id,[{job_key:"safe-upgrade-job",title:"Upgrade job"}],NOW);
    db.pragma("user_version = 2");db.close();db=openCoordinatorDatabase(path);
    const mode=getCoordinatorMaintenance(db);assert.equal(mode.enabled,true);assert.equal(mode.drained,true);
    assert.throws(()=>claimNextJob(db,"mac",WORKFLOW.workflow_id,30_000,NOW),/COORDINATOR_MAINTENANCE_DRAINING/);
    setCoordinatorMaintenance(db,false,mode.generation,NOW+1);assert.equal(claimNextJob(db,"mac",WORKFLOW.workflow_id,30_000,NOW+2)?.job_key,"safe-upgrade-job");
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test("BBC compatibility CSV preserves the seven legacy columns without claiming unreconciled completion",()=>{
  const f=fixture();try{
    const workflow={workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[{id:"DISCOVERY",completion_artifacts:[],completion_receipts:[]}]};registerWorkflow(f.db,workflow,NOW);
    createJobs(f.db,workflow.workflow_id,[{job_key:"bbc-video-compat",title:"Compatibility row",checkpoint:{source_url:"https://example.test/video",migration_provenance:{legacy_video_id:"video-compat",legacy_status:"FIREBASE_VERIFIED",reconciliation_required:true,legacy_csv_row:{index:"7",video_id:"video-compat",url:"https://example.test/video",audio:"legacy-artifact://media/sha256/abc",subtitle:"legacy-artifact://subtitle/sha256/def",status:"FIREBASE_VERIFIED",notes:"historical note"}}}}],NOW);
    const csv=exportProgressCsv(f.db,workflow.workflow_id);assert.equal(csv.split("\r\n")[0],'"index","video_id","url","audio","subtitle","status","notes"');assert.match(csv,/"7","video-compat","https:\/\/example\.test\/video","legacy-artifact:\/\/media\/sha256\/abc","legacy-artifact:\/\/subtitle\/sha256\/def","RECONCILIATION_REQUIRED","historical note; historical_status=FIREBASE_VERIFIED; coordinator=reconciliation_required"/);
  }finally{f.close();}
});

test("five parallel agent slots on one BBC Worker claim distinct jobs; duplicate slot cannot claim",async()=>{
  const f=fixture();try{
    const id=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("pool",["bbc.pipeline"]),NOW);
    createJobs(f.db,id,Array.from({length:6},(_,i)=>({job_key:"pool-job-"+i,title:"Pool test",stage:"CONTENT_VALIDATION"})),NOW);
    const result=await Promise.all([1,2,3,4,5,1].map(slot=>threadClaim(f.dbPath,"pool",id,NOW,slot)));
    const claims=result.filter(Boolean) as Array<{job_id:string;agent_slot:number;fencing_token:number}>;
    assert.equal(claims.length,5);assert.equal(new Set(claims.map(x=>x.job_id)).size,5);
    assert.equal(new Set(claims.map(x=>x.agent_slot)).size,5);
    assert.equal(getBbcWorkerPool(f.db,"pool",NOW).active_count,5);
    const first=claims.find(x=>x.agent_slot===1)!;
    assert.throws(()=>assertBbcAgentSlot(f.db,first.job_id,"pool",first.fencing_token,2),/AGENT_SLOT_CONFLICT/);
    assertBbcAgentSlot(f.db,first.job_id,"pool",first.fencing_token,1);
    assert.throws(()=>claimNextJob(f.db,"pool",id,30_000,NOW,undefined,6),/AGENT_SLOT_INVALID/);
    const page=listWorkflowJobPage(f.db,{workflow_id:id,limit:2,offset:0});
    assert.equal(page.summary.total_count,6);assert.equal(page.summary.status_counts.RUNNING,5);assert.equal(page.next_offset,2);
    releaseLease(f.db,first.job_id,{worker_id:"pool",fencing_token:first.fencing_token},NOW+1);
    assert.ok(claimNextJob(f.db,"pool",id,30_000,NOW+2,undefined,1));
    const mode=setCoordinatorMaintenance(f.db,true,undefined,NOW+3);
    assert.equal(mode.drained,false);assert.throws(()=>claimNextJob(f.db,"pool",id,30_000,NOW+4,undefined,2),/MAINTENANCE_DRAINING/);
  }finally{f.close();}
});

test("stage caps skip saturated stages before candidate selection, and expired leases free slots",()=>{
  const f=fixture();try{
    const id=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);issueWorker(f.db,worker("pool",["bbc.pipeline"]),NOW);
    createJobs(f.db,id,[...Array.from({length:4},(_,i)=>({job_key:"download-"+i,title:"Download",stage:"DOWNLOAD"})),
      {job_key:"asr-0",title:"ASR",stage:"TRANSCRIPTION"},{job_key:"asr-1",title:"ASR",stage:"TRANSCRIPTION"},
      {job_key:"text-0",title:"Text",stage:"SUBTITLE_REVIEW"}],NOW);
    for(let slot=1;slot<=3;slot++)assert.ok(claimNextJob(f.db,"pool",id,30_000,NOW,"download-"+(slot-1),slot));
    assert.equal(claimNextJob(f.db,"pool",id,30_000,NOW,"download-3",4),null);
    assert.ok(claimNextJob(f.db,"pool",id,30_000,NOW,"asr-0",4));
    assert.equal(claimNextJob(f.db,"pool",id,30_000,NOW,"asr-1",5),null);
    assert.equal(claimNextJob(f.db,"pool",id,30_000,NOW,undefined,5)?.job_key,"text-0");
    assert.equal(getBbcWorkerPool(f.db,"pool",NOW+30_001).active_count,0);
    assert.ok(claimNextJob(f.db,"pool",id,30_000,NOW+30_001,"download-3",1));
  }finally{f.close();}
});
