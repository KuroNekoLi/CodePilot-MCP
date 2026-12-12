import {readContentPublicationClaim} from './store.js';
import { ADMIN, beginMaintenance, transitionMaintenance } from "./maintenance.js";
import { emergencyMaintenanceRevoke } from "./store.js";
import { beginBbcDiscoverySweep,finishBbcDiscoverySweep } from "./store.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import {
  authenticateWorker, claimNextJob, createJobs, exportProgressCsv, getBbcWorkerToolCapabilities, hashCanonical, issueWorker, listJobArtifacts, releaseLease, renewLease, getBbcWorkerPool, assertBbcAgentSlot, listWorkflowJobPage,
  getCoordinatorMaintenance, getJob, openCoordinatorDatabase, deriveV3PublicationQualityReceipt, preparePublication, registerArtifact, claimPublication, finishPublication,
  registerWorkflow, reportCheckpoint, revokeWorker, setCoordinatorMaintenance, submitQualityReceipt, failPublication, type WorkerIdentity,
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

test("heartbeat without an explicit TTL preserves the claimed lease duration",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("lease-owner"),NOW);
    createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"lease-duration",title:"Lease duration",stage:"SUBTITLE_REVIEW"}],NOW);
    const job=claimNextJob(f.db,"lease-owner",WORKFLOW.workflow_id,3_600_000,NOW)!;
    const lease={worker_id:"lease-owner",fencing_token:job.fencing_token};
    assert.equal(job.lease_until_ms,NOW+3_600_000);
    assert.equal(renewLease(f.db,job.job_id,lease,undefined,NOW+45_000).lease_until_ms,NOW+3_600_000+45_000);
    assert.equal(renewLease(f.db,job.job_id,lease,120_000,NOW+90_000).lease_until_ms,NOW+90_000+3_600_000);
    assert.equal(renewLease(f.db,job.job_id,lease,undefined,NOW+135_000).lease_until_ms,NOW+135_000+3_600_000);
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

test("V5 capability routing requires verified full ASR references and permits legacy desktop recovery",()=>{
  const f=fixture();try{
    const workflow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("cloud-transcriber",["bbc.pipeline","artifact.read","artifact.write","asr.semantic_review"]),NOW);
    issueWorker(f.db,worker("cloud-limited",["bbc.pipeline","artifact.read","artifact.write","subtitle.translate"]),NOW);
    issueWorker(f.db,worker("legacy-desktop",["bbc.pipeline"]),NOW);
    const media="a".repeat(64),transcript="b".repeat(64),win="c".repeat(64);
    const full={sha256:transcript,media_sha256:media,decoded_coverage:"full",duration_ms:2000,windows:[{window_index:0,start_ms:0,end_ms:2000,decoded_ms:2000,sha256:win}]};
    createJobs(f.db,workflow,[{job_key:"semantic-stage-1",title:"Saved ASR",stage:"TRANSCRIPTION",checkpoint:{quality_pipeline_version:3,v3_transcript_path:"ASR",v3_preflight:{duration_ms:2000},v3_full_asr:full,hashes:{media}}}],NOW);
    const claim=(id:string,now=NOW,semanticOnly=false)=>claimNextJob(f.db,id,workflow,30_000,now,undefined,1,undefined,undefined,false,["TRANSCRIPTION"],false,true,semanticOnly);
    assert.equal(claim("cloud-transcriber",NOW,true),null);
    assert.equal(claim("cloud-limited"),null);
    const legacy=claim("legacy-desktop")!;
    assert.ok(legacy);
    const lease={worker_id:"legacy-desktop",fencing_token:legacy.fencing_token};
    const artifact=(type:string,sha:string)=>registerArtifact(f.db,legacy.job_id,lease,{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash:media,storage_key:sha.slice(0,2)+"/"+sha},NOW+1);
    artifact("asr_candidate",transcript);
    artifact("v3_full_asr_window",win);
    releaseLease(f.db,legacy.job_id,lease,NOW+2);
    assert.equal(claim("cloud-limited",NOW+3),null);
    const claimed=claim("cloud-transcriber",NOW+3,true);
    assert.equal(claimed?.stage,"TRANSCRIPTION");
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
    const payload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}},quality=submitQualityReceipt(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"test",payload},NOW+1);
    const request={idempotency_key:"bbc-video-005-current",manifest_hash:manifest,target,quality_receipt_id:quality.receipt_id};
    const one=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},request,NOW+2);
    const two=preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},request,NOW+3);
    assert.equal(one.publication_id,two.publication_id);assert.throws(()=>preparePublication(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{...request,manifest_hash:"c".repeat(64)},NOW+3),/COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT/);
    assert.equal(one.state,"REQUESTED");
    assert.equal(getJob(f.db,job.job_id)?.status,"BLOCKED");
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{stage:job.stage,status:"PENDING"},NOW+4),/COORDINATOR_LEASE_LOST/);
    const publisher=claimPublication(f.db,"publisher-a",NOW+4)!;const live=readContentPublicationClaim(f.db,publisher.publication_id,"publisher-a",target,NOW+4);
    assert.equal(live.executionAttempt,1);assert.equal(live.publicationGeneration,publisher.publication_generation);assert.equal(live.leaseUntilMs,NOW+120_004);
    assert.throws(()=>readContentPublicationClaim(f.db,publisher.publication_id,"publisher-b",target,NOW+4),/OWNERSHIP_LOST/);
    assert.throws(()=>readContentPublicationClaim(f.db,publisher.publication_id,"publisher-a",{...target,uid:"other"},NOW+4),/TARGET_MISMATCH/);
    assert.throws(()=>readContentPublicationClaim(f.db,publisher.publication_id,"publisher-a",target,NOW+120_005),/OWNERSHIP_LOST/);
    assert.equal(publisher.publication_id,one.publication_id);assert.equal(claimPublication(f.db,"publisher-b",NOW+4),null);
    assert.equal(claimPublication(f.db,"publisher-b",NOW+120_005),null);
    const maintenance=beginMaintenance(f.db,ADMIN,{scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"MANUAL",reason_code:"TEST_RECONCILE"},NOW+120_005);
    emergencyMaintenanceRevoke(f.db,ADMIN,{session_id:maintenance.session_id,generation:maintenance.generation,expected_state_version:maintenance.state_version,reason:"Publisher stopped and external readback checked",resource:{kind:"PUBLISHER",publication_id:publisher.publication_id,owner:"publisher-a",publication_generation:publisher.publication_generation,execution_attempt:publisher.execution_attempt,prior_process_stopped:true,external_write_quiescent:true,readback_sha256:"a".repeat(64),observed_at_ms:NOW+120_005}},NOW+120_005);
    const drained=transitionMaintenance(f.db,ADMIN,maintenance.session_id,{generation:maintenance.generation,expected_state_version:maintenance.state_version,action:"observe-drain"},NOW+120_005);
    transitionMaintenance(f.db,ADMIN,drained.session_id,{generation:drained.generation,expected_state_version:drained.state_version,action:"complete",evidence:{kind:"NO_SIDE_EFFECTS"}},NOW+120_005);
    const recovered=claimPublication(f.db,"publisher-b",NOW+120_005)!;const nextClaim=readContentPublicationClaim(f.db,recovered.publication_id,"publisher-b",target,NOW+120_005);assert.equal(nextClaim.executionAttempt,2);assert.equal(nextClaim.publicationGeneration,live.publicationGeneration);
    assert.throws(()=>readContentPublicationClaim(f.db,publisher.publication_id,"publisher-a",target,NOW+120_005),/OWNERSHIP_LOST/);
    assert.equal(recovered.publisher_owner,"publisher-b");assert.throws(()=>finishPublication(f.db,publisher,"publisher-a",{server_generated:true},NOW+120_006),/COORDINATOR_PUBLISHER_OWNERSHIP_LOST/);
    finishPublication(f.db,recovered,"publisher-b",{server_generated:true},NOW+120_007);assert.equal(getJob(f.db,job.job_id)?.status,"COMPLETED");
  }finally{f.close();}
});

test("safe drain pauses new Publisher claims and waits for active Firebase publication",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("mac",["bbc.pipeline","workflow.other-workflow"]),NOW);createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"drain-publish-1",title:"Safe publisher drain",stage:"FIREBASE_SYNCHRONIZATION"}],NOW);
    const job=claimNextJob(f.db,"mac",WORKFLOW.workflow_id,30_000,NOW)!,manifest="c".repeat(64),target={project:"demo-test",bucket:"demo-test.appspot.com",uid:"isolated-owner",material_id:"bbc_drain-publish-1"};
    const payload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}},quality=submitQualityReceipt(f.db,job.job_id,{worker_id:"mac",fencing_token:job.fencing_token},{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"test",payload},NOW+1);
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

test("existing Coordinator schema upgrade stays closed until cutover reconciliation",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-safe-upgrade-")),path=join(root,"coordinator.sqlite3");let db=openCoordinatorDatabase(path);try{
    registerWorkflow(db,WORKFLOW,NOW);issueWorker(db,worker("mac",["bbc.pipeline","workflow.other-workflow"]),NOW);createJobs(db,WORKFLOW.workflow_id,[{job_key:"safe-upgrade-job",title:"Upgrade job"}],NOW);
    db.pragma("user_version = 2");db.close();db=openCoordinatorDatabase(path);
    const mode=getCoordinatorMaintenance(db);assert.equal(mode.enabled,true);assert.equal(mode.drained,true);
    assert.throws(()=>claimNextJob(db,"mac",WORKFLOW.workflow_id,30_000,NOW),/COORDINATOR_MAINTENANCE_DRAINING/);
    assert.throws(()=>setCoordinatorMaintenance(db,false,mode.generation,NOW+1),/RECOVERY_REQUIRED|INVALID_TRANSITION/);assert.equal(getCoordinatorMaintenance(db).enabled,true);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

function seedLegacyBbcAlias(db:ReturnType<typeof openCoordinatorDatabase>,jobId:string,key:string,aliasId:string) {
  db.prepare(`INSERT INTO coordinator_jobs(job_id,workflow_id,job_key,title,stage,status,priority,attempt,max_attempts,required_capabilities_json,available_at_ms,checkpoint_json,created_at_ms,updated_at_ms)
    SELECT ?,workflow_id,?,title,'DISCOVERY','PENDING',priority,0,max_attempts,required_capabilities_json,available_at_ms,'{}',created_at_ms,updated_at_ms FROM coordinator_jobs WHERE job_id=?`).run(aliasId,key,jobId);
}

test("BBC identity canonicalizes aliases, preserves case, and enforces uniqueness in SQLite",()=>{
  const f=fixture();try{
    const w=BBC_COORDINATOR_WORKFLOW.workflow_id;registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    const raw="cPjPv7L4mRU",first=createJobs(f.db,w,[{job_key:`bbc-${raw}`,title:"Windsor"}],NOW);
    const second=createJobs(f.db,w,[{job_key:raw,title:"Windsor duplicate"}],NOW);
    assert.equal(first.jobs[0]?.job_key,raw);assert.equal(second.jobs[0]?.job_id,first.jobs[0]?.job_id);
    assert.deepEqual(first.newly_created_job_keys,[raw]);assert.deepEqual(second.newly_created_job_keys,[]);
    assert.throws(()=>seedLegacyBbcAlias(f.db,first.jobs[0]!.job_id,`bbc-${raw}`,"direct-alias"),/UNIQUE/);
    const caseVariant=createJobs(f.db,w,[{job_key:"CPjPv7L4mRU",title:"Case distinct"}],NOW);
    assert.notEqual(caseVariant.jobs[0]?.job_id,first.jobs[0]?.job_id);
    issueWorker(f.db,worker("mac",["bbc.pipeline"]),NOW);
    assert.equal(claimNextJob(f.db,"mac",w,30_000,NOW,`bbc-${raw}`)?.job_id,first.jobs[0]?.job_id);
    const prefixId="bbc-1234567";
    assert.equal(createJobs(f.db,w,[{job_key:`bbc-${prefixId}`,title:"Prefix in raw ID"}],NOW).jobs[0]?.job_key,prefixId);
  }finally{f.close();}
});

test("additive schema V3 migration deletes only untouched duplicate aliases and preserves completed identity and checkpoint",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-bbc-dedup-")),path=join(root,"db.sqlite3");let db=openCoordinatorDatabase(path);
  try{
    const w=BBC_COORDINATOR_WORKFLOW.workflow_id;registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,NOW);
    const raw="cPjPv7L4mRU",job=createJobs(db,w,[{job_key:raw,title:"Published",stage:"FIREBASE_SYNCHRONIZATION",checkpoint:{verified:true}}],NOW).jobs[0]!;
    db.prepare("UPDATE coordinator_jobs SET status='COMPLETED' WHERE job_id=?").run(job.job_id);
    db.exec("DROP INDEX coordinator_bbc_video_identity");db.pragma("user_version = 3");
    seedLegacyBbcAlias(db,job.job_id,`bbc-${raw}`,"historical-alias");
    db.prepare("INSERT INTO coordinator_bbc_deferred_jobs VALUES(?)").run("historical-alias");
    db.prepare("INSERT INTO coordinator_idempotency VALUES(?,?,?,?,?)").run("jobs-test","legacy", "a".repeat(64),JSON.stringify({jobs:[{job_id:"historical-alias",job_key:`bbc-${raw}`}],newly_created_job_keys:[`bbc-${raw}`]}),NOW);
    db.close();db=openCoordinatorDatabase(path);
    const replay=JSON.parse((db.prepare("SELECT response_json FROM coordinator_idempotency WHERE scope='jobs-test'").get() as {response_json:string}).response_json);
    assert.equal(replay.jobs[0].job_id,job.job_id);assert.deepEqual(replay.newly_created_job_keys,[]);
    assert.equal(db.pragma("user_version",{simple:true}),5);
    assert.equal(getCoordinatorMaintenance(db).drained,true);
    assert.equal(getJob(db,job.job_id)?.status,"COMPLETED");
    assert.deepEqual(getJob(db,job.job_id)?.checkpoint,{verified:true});
    assert.equal(getJob(db,"historical-alias"),null);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='coordinator_bbc_job_archive'").get(),undefined);
    assert.equal(db.prepare("SELECT 1 FROM coordinator_bbc_deferred_jobs WHERE job_id=?").get("historical-alias"),undefined);
    assert.deepEqual(db.pragma("foreign_key_check"),[]);
    assert.equal(createJobs(db,w,[{job_key:`bbc-${raw}`,title:"Retry"}],NOW).jobs[0]?.job_id,job.job_id);
    db.close();db=openCoordinatorDatabase(path);assert.equal(getJob(db,"historical-alias"),null);
  }finally{if(db.open)db.close();rmSync(root,{recursive:true,force:true});}
});

test("additive schema V3 migration refuses to merge two progressed aliases and keeps original rows",()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-bbc-conflict-")),path=join(root,"db.sqlite3");let db=openCoordinatorDatabase(path);
  try{
    const w=BBC_COORDINATOR_WORKFLOW.workflow_id;registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,NOW);
    const raw="cPjPv7L4mRU",job=createJobs(db,w,[{job_key:raw,title:"Started",stage:"DOWNLOAD"}],NOW).jobs[0]!;
    db.exec("DROP INDEX coordinator_bbc_video_identity");db.pragma("user_version = 3");
    seedLegacyBbcAlias(db,job.job_id,`bbc-${raw}`,"progressed-alias");
    db.prepare("UPDATE coordinator_jobs SET stage='DOWNLOAD',attempt=1 WHERE job_id=?").run("progressed-alias");
    db.close();assert.throws(()=>openCoordinatorDatabase(path),/COORDINATOR_BBC_DUPLICATE_EVIDENCE_CONFLICT/);
  }finally{if(db.open)db.close();rmSync(root,{recursive:true,force:true});}
});

test("parallel alias creation from independent SQLite connections is atomic",async()=>{
  const f=fixture();try{
    const w=BBC_COORDINATOR_WORKFLOW.workflow_id;registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    const create=(key:string)=>new Promise<{jobId:string;created:number}>((resolve,reject)=>{
      const child=new Worker(`const {workerData,parentPort}=require("node:worker_threads");import(workerData.module).then(m=>{const db=m.openCoordinatorDatabase(workerData.path);try{const r=m.createJobs(db,workerData.workflow,[{job_key:workerData.key,title:"Parallel"}],workerData.now);parentPort.postMessage({jobId:r.jobs[0].job_id,created:r.newly_created_job_keys.length});}finally{db.close();}}).catch(e=>{throw e});`,{eval:true,workerData:{module:new URL("./store.js",import.meta.url).href,path:f.dbPath,workflow:w,key,now:NOW}});
      child.once("message",resolve);child.once("error",reject);child.once("exit",code=>{if(code!==0)reject(new Error(`CREATE_THREAD_EXIT_${code}`));});
    });
    const [a,b]=await Promise.all([create("cPjPv7L4mRU"),create("bbc-cPjPv7L4mRU")]);
    assert.equal(a.jobId,b.jobId);assert.equal(a.created+b.created,1);
  }finally{f.close();}
});

test("BBC compatibility CSV preserves the seven legacy columns without claiming unreconciled completion",()=>{
  const f=fixture();try{
    const workflow={workflow_id:"bbc-pipeline-v1",version:"1.0.0",stages:[{id:"DISCOVERY",completion_artifacts:[],completion_receipts:[]}]};registerWorkflow(f.db,workflow,NOW);
    createJobs(f.db,workflow.workflow_id,[{job_key:"bbc-video-compat",title:"Compatibility row",checkpoint:{source_url:"https://example.test/video",migration_provenance:{legacy_video_id:"video-compat",legacy_status:"FIREBASE_VERIFIED",reconciliation_required:true,legacy_csv_row:{index:"7",video_id:"video-compat",url:"https://example.test/video",audio:"legacy-artifact://media/sha256/abc",subtitle:"legacy-artifact://subtitle/sha256/def",status:"FIREBASE_VERIFIED",notes:"historical note"}}}}],NOW);
    const csv=exportProgressCsv(f.db,workflow.workflow_id);assert.equal(csv.split("\r\n")[0],'"index","video_id","url","audio","subtitle","status","notes"');assert.match(csv,/"7","video-compat","https:\/\/example\.test\/video","legacy-artifact:\/\/media\/sha256\/abc","legacy-artifact:\/\/subtitle\/sha256\/def","RECONCILIATION_REQUIRED","historical note; historical_status=FIREBASE_VERIFIED; coordinator=reconciliation_required; coordinator_status=PENDING"/);
  }finally{f.close();}
});

test("BBC CSV uses current status and preserves legacy audit notes",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    const statuses=["COMPLETED","FAILED","REVIEW_REQUIRED","RUNNING","RETRYABLE","PENDING","BLOCKED","CANCELLED"];
    for(const [i,status] of statuses.entries()){
      const id="csvtest"+i,legacy=status==="COMPLETED"?"FULL_TEXT_REVIEW_AUDIO_PENDING":"FIREBASE_VERIFIED";
      createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:id,title:id,checkpoint:{migration_provenance:{legacy_video_id:id,legacy_csv_row:{status:legacy,notes:'quoted "note", comma'},reconciliation_required:false}}}],NOW);
      f.db.prepare("UPDATE coordinator_jobs SET status=? WHERE workflow_id=? AND job_key=?").run(status,BBC_COORDINATOR_WORKFLOW.workflow_id,id);
      const csv=exportProgressCsv(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id);
      const line=csv.split("\r\n").find(l=>l.includes(`,"${id}",`));
      assert.ok(line?.includes(`,"${status}","quoted ""note"", comma; historical_status=${legacy}"`),line);
    }
    createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"csvnew01",title:"New video"}],NOW);
    assert.match(exportProgressCsv(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id),/,"csvnew01","","","","PENDING",""/);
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

test("today-only task pagination counts only eligible Taipei-day jobs and closes empty pages",()=>{
  const f=fixture();try{
    const now=Date.now(),flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,now);
    createJobs(f.db,flow,[
      {job_key:"TodayJob001",title:"Today",checkpoint:{source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:new Date(now).toISOString()}},
      {job_key:"OldJob00001",title:"Old",checkpoint:{source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:new Date(now-86_400_000).toISOString()}},
      {job_key:"Unknown0001",title:"Unknown"},
    ],now);
    const page=listWorkflowJobPage(f.db,{workflow_id:flow,limit:1,offset:0,today_only:true});
    assert.deepEqual(page.jobs.map(job=>job.job_key),["TodayJob001"]);assert.equal(page.summary.matching_count,1);assert.equal(page.next_offset,null);
    const empty=listWorkflowJobPage(f.db,{workflow_id:flow,limit:1,offset:0,today_only:true,status:"COMPLETED"});
    assert.equal(empty.jobs.length,0);assert.equal(empty.next_offset,null);
  }finally{f.close();}
});

for(const stage of ["DOWNLOAD","TRANSCRIPTION","FIREBASE_SYNCHRONIZATION"]){
  test(`all five BBC slots may claim ${stage}; expiration frees capacity`,async()=>{
    const f=fixture();try{
      const id=BBC_COORDINATOR_WORKFLOW.workflow_id;
      registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);issueWorker(f.db,worker("pool",["bbc.pipeline"]),NOW);
      createJobs(f.db,id,Array.from({length:6},(_,i)=>({job_key:"stage-job-"+i,title:"Stage test",stage})),NOW);
      const results=await Promise.all([1,2,3,4,5,1].map(slot=>threadClaim(f.dbPath,"pool",id,NOW,slot)));
      const claims=results.filter(Boolean) as Array<{job_id:string;stage:string;agent_slot:number}>;
      assert.equal(claims.length,5);
      assert.ok(claims.every(job=>job.stage===stage));
      assert.equal(new Set(claims.map(job=>job.job_id)).size,5);
      assert.equal(getBbcWorkerPool(f.db,"pool",NOW).active_count,5);
      assert.equal(getBbcWorkerPool(f.db,"pool",NOW+30_001).active_count,0);
      assert.ok(claimNextJob(f.db,"pool",id,30_000,NOW+30_001,undefined,1));
    }finally{f.close();}
  });
}

test("Recovery Lease is targeted, fenced, preserves retry budget and restores held state",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("mac",["bbc.pipeline"]),NOW);
    issueWorker(f.db,worker("windows",["bbc.pipeline"]),NOW);
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    createJobs(f.db,flow,[{job_key:"held-review",title:"Held",stage:"DISCOVERY",max_attempts:1},{job_key:"untouched",title:"Untouched",stage:"DISCOVERY"}],NOW);
    const original=claimNextJob(f.db,"mac",flow,30_000,NOW,"held-review")!;
    reportCheckpoint(f.db,original.job_id,{worker_id:"mac",fencing_token:original.fencing_token},{stage:original.stage,status:"REVIEW_REQUIRED",checkpoint:{doubt:"cue 165"}},NOW+1);
    assert.equal(claimNextJob(f.db,"mac",flow,30_000,NOW+2,"held-review"),null);
    const claim={jobId:original.job_id,expectedStatus:"REVIEW_REQUIRED" as const};
    assert.equal(claimNextJob(f.db,"mac",flow,30_000,NOW+2,undefined,1,{...claim,expectedStatus:"FAILED"}),null);
    const recovered=claimNextJob(f.db,"mac",flow,30_000,NOW+2,undefined,2,claim)!;
    assert.equal(recovered.attempt,original.attempt);
    assert.equal(recovered.fencing_token,original.fencing_token+1);
    assert.equal(recovered.checkpoint.doubt,"cue 165");
    assert.equal(recovered.agent_slot,2);
    assert.equal(claimNextJob(f.db,"windows",flow,30_000,NOW+3,undefined,1,claim),null);
    assert.throws(()=>reportCheckpoint(f.db,recovered.job_id,{worker_id:"mac",fencing_token:original.fencing_token},{stage:recovered.stage,status:"PENDING"},NOW+3),/COORDINATOR_LEASE_LOST/);
    const lease={worker_id:"mac",fencing_token:recovered.fencing_token};
    assert.throws(()=>reportCheckpoint(f.db,recovered.job_id,lease,{stage:recovered.stage,status:"PENDING"},NOW+3),/COORDINATOR_RECOVERY_EVIDENCE_REQUIRED/);
    releaseLease(f.db,recovered.job_id,lease,NOW+4);
    assert.equal(getJob(f.db,recovered.job_id)?.status,"REVIEW_REQUIRED");
    const again=claimNextJob(f.db,"windows",flow,30_000,NOW+5,undefined,1,claim)!;
    assert.equal(again.attempt,original.attempt);
    const expired=claimNextJob(f.db,"mac",flow,30_000,NOW+30_006,undefined,1,claim)!;
    assert.equal(expired.fencing_token,again.fencing_token+1);
    const freshLease={worker_id:"mac",fencing_token:expired.fencing_token};
    const payload={resolved:true,evidence:[{source:"synthetic unit test evidence"}]};
    submitQualityReceipt(f.db,expired.job_id,freshLease,{receipt_type:"recovery_review",receipt_sha256:hashCanonical(payload),dependency_hash:hashCanonical({stage:expired.stage}),validator_version:"recovery-test",payload},NOW+30_007);
    const advanced=reportCheckpoint(f.db,expired.job_id,freshLease,{stage:expired.stage,status:"PENDING"},NOW+30_008);
    assert.equal(advanced.status,"PENDING");
    assert.equal(advanced.stage,"DOWNLOAD");
    assert.equal(advanced.attempt,0);
  }finally{f.close();}
});

test("Recovery Lease rejects deferred, pending and unauthorized targets and honors maintenance",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("mac",["bbc.pipeline"]),NOW);
    issueWorker(f.db,worker("other"),NOW);
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    createJobs(f.db,flow,[{job_key:"blocked-video",title:"Held",stage:"DISCOVERY"}],NOW);
    const initial=claimNextJob(f.db,"mac",flow,30_000,NOW)!;
    reportCheckpoint(f.db,initial.job_id,{worker_id:"mac",fencing_token:initial.fencing_token},{stage:initial.stage,status:"BLOCKED"},NOW+1);
    const claim={jobId:initial.job_id,expectedStatus:"BLOCKED" as const};
    assert.throws(()=>claimNextJob(f.db,"other",flow,30_000,NOW+2,undefined,1,claim),/COORDINATOR_WORKFLOW_FORBIDDEN/);
    f.db.prepare("INSERT INTO coordinator_bbc_deferred_jobs(job_id) VALUES(?)").run(initial.job_id);
    assert.equal(claimNextJob(f.db,"mac",flow,30_000,NOW+2,undefined,1,claim),null);
    f.db.prepare("DELETE FROM coordinator_bbc_deferred_jobs WHERE job_id=?").run(initial.job_id);
    setCoordinatorMaintenance(f.db,true,undefined,NOW+3);
    assert.throws(()=>claimNextJob(f.db,"mac",flow,30_000,NOW+4,undefined,1,claim),/COORDINATOR_MAINTENANCE_DRAINING/);
  }finally{f.close();}
});

test("V3 adoption is sticky, requires early evidence, full window coverage, exact freeze and fenced rewind",()=>{
 const f=fixture();try{
  registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
  issueWorker(f.db,worker("v3worker",["bbc.pipeline"]),NOW);
  createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"DemoV3Test1",title:"V3 test",stage:"DOWNLOAD"}],NOW);
  let job=claimNextJob(f.db,"v3worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW)!;
  assert.ok(job);
  const media="a".repeat(64),pre="b".repeat(64),cap="c".repeat(64),win="d".repeat(64),sum="e".repeat(64),sub="f".repeat(64),comparison="1".repeat(64),decision="2".repeat(64),learning="3".repeat(64);
  const lease=()=>({worker_id:"v3worker",fencing_token:job.fencing_token});
  const patch=(checkpoint:Record<string,unknown>)=>reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"RUNNING",checkpoint},NOW+1);
  const advance=(checkpoint:Record<string,unknown>={})=>reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"PENDING",checkpoint},NOW+2);
  const claim=()=>{job=claimNextJob(f.db,"v3worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW+3)!;assert.ok(job);};
  const artifact=(type:string,sha:string,dep:string)=>registerArtifact(f.db,job.job_id,lease(),{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash:dep,storage_key:sha.slice(0,2)+"/"+sha},NOW+1);
  const receipt=(type:string,dep:string,payload:Record<string,unknown>,version="test")=>submitQualityReceipt(f.db,job.job_id,lease(),{receipt_type:type,dependency_hash:dep,receipt_sha256:hashCanonical(payload),validator_version:version,payload},NOW+1);
  artifact("media",media,media);
  patch({quality_pipeline_version:3,hashes:{media}});
  assert.throws(()=>advance({quality_pipeline_version:null}),/COORDINATOR_V3_PREFLIGHT_REQUIRED/);
  artifact("v3_publication_preflight",pre,media);artifact("v3_source_caption",cap,media);
  patch({v3_preflight:{status:"READY",sha256:pre,media_sha256:media,duration_ms:2000},v3_source_caption:{status:"UNAVAILABLE",sha256:cap}});
  receipt("media_validation",media,{ok:true});
  advance();claim();assert.equal(job.stage,"CLASSIFICATION");
  advance();claim();assert.equal(job.stage,"TRANSCRIPTION");
  artifact("v3_full_asr_window",win,media);artifact("asr_candidate",sum,media);receipt("asr_review",media,{ok:true});
  assert.throws(()=>advance(),/COORDINATOR_V3_FULL_ASR_REQUIRED/);
  const corrected="9".repeat(64),correction="8".repeat(64);artifact("asr_candidate",corrected,media);artifact("transcript_correction",correction,sum);
  patch({v3_original_asr_candidate:{sha256:sum},v3_transcript_correction:{sha256:correction,original_sha256:sum,revised_sha256:corrected},v3_full_asr:{sha256:corrected,media_sha256:media,duration_ms:2000,decoded_coverage:"full",windows:[{window_index:0,start_ms:0,end_ms:2000,decoded_ms:2000,sha256:win}]}});
  assert.throws(()=>advance(),/COORDINATOR_V3_CORRECTED_ASR_REVIEW_REQUIRED/);
  const asrReview="7".repeat(64);artifact("muse_asr_review",asrReview,corrected);receipt("asr_review",media,{ok:true,transcript_sha256:corrected,review_sha256:asrReview});
  advance();claim();assert.equal(job.stage,"SUBTITLE_GENERATION");
  artifact("bilingual_srt_candidate",sub,media);receipt("translation_review",sub,{ok:true});advance({hashes:{media,subtitle:sub}});claim();
  assert.equal(job.stage,"SUBTITLE_REVIEW");
  artifact("bilingual_srt",sub,media);receipt("subtitle_review",sub,{ok:true});
  assert.throws(()=>advance(),/COORDINATOR_V3_SUBTITLE_FREEZE_REQUIRED/);
  artifact("v3_full_comparison",comparison,hashCanonical({media,subtitle:sub}));artifact("v3_subtitle_decision",decision,sub);
  const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:media,subtitle_sha256:sub,comparison_sha256:comparison,decision_sha256:decision};
  patch({v3_freeze:freeze});assert.throws(()=>advance(),/COORDINATOR_V3_SUBTITLE_FREEZE_RECEIPT_REQUIRED/);
  receipt("subtitle_review",sub,freeze,"bbc-quality-v3");advance();claim();
  assert.equal(job.stage,"LEARNING_CONTENT_GENERATION");
  assert.throws(()=>patch({hashes:{media,subtitle:"4".repeat(64)}}),/COORDINATOR_V3_SUBTITLE_FREEZE_REQUIRED|COORDINATOR_V3_REWIND_REQUIRED/);
  artifact("learning_content_candidate",learning,"4".repeat(64));receipt("learning_review",learning,{ok:true});
  assert.throws(()=>advance({hashes:{media,subtitle:sub,learning_content:learning}}),/COORDINATOR_V3_LEARNING_DEPENDENCY_REQUIRED/);
  const oldId=job.job_id,oldFence=job.fencing_token;
  const rewound=reportCheckpoint(f.db,oldId,lease(),{stage:job.stage,status:"RUNNING",patch:{quality_v3_rewind:true}},NOW+4);
  assert.equal(rewound.stage,"SUBTITLE_REVIEW");assert.equal(rewound.status,"PENDING");
  assert.deepEqual(rewound.checkpoint.hashes,{media,subtitle:null,learning_content:null});
  assert.equal(rewound.checkpoint.v3_freeze,null);
  assert.throws(()=>reportCheckpoint(f.db,oldId,{worker_id:"v3worker",fencing_token:oldFence},{stage:"SUBTITLE_REVIEW",status:"RUNNING"},NOW+5));
  // Historical artifact references and quality receipts are not deleted.
  assert.ok(listJobArtifacts(f.db,oldId).length>=9);
 }finally{f.close();}
});

test("BBC CSV projects canonical URL and only current readback-verified artifact references",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("csvworker",["bbc.pipeline"]),NOW);
    const video="DemoV3Test1",media="a".repeat(64),subtitle="b".repeat(64),learning="c".repeat(64),manifest="d".repeat(64);
    createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:video,title:"CSV canary",stage:"FIREBASE_SYNCHRONIZATION",checkpoint:{source_url:"https://www.youtube.com/watch",hashes:{media,subtitle,learning_content:learning}}}],NOW);
    const job=claimNextJob(f.db,"csvworker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW)!;
    const lease={worker_id:"csvworker",fencing_token:job.fencing_token};
    for(const [type,sha] of [["media",media],["bilingual_srt",subtitle]]){
      registerArtifact(f.db,job.job_id,lease,{sha256:sha!,size_bytes:100,artifact_type:type!,storage_key:sha!.slice(0,2)+"/"+sha},NOW+1);
    }
    const payload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
    const quality=submitQualityReceipt(f.db,job.job_id,lease,{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"fixture",payload},NOW+2);
    preparePublication(f.db,job.job_id,lease,{idempotency_key:"csv-verified",manifest_hash:manifest,target:{project:"demo-csv",bucket:"demo-csv.appspot.com",uid:"fixture",material_id:"bbc_"+video},quality_receipt_id:quality.receipt_id},NOW+3);
    const publisher=claimPublication(f.db,"publisher",NOW+4)!;
    const receipt={source:"coordinator-server-publisher",result:{video_id:video,material_id:"bbc_"+video,firebase_sync_status:"VERIFIED",readback:{media,subtitle,learning_content:learning}}};
    const csv=()=>exportProgressCsv(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id);
    assert.ok(!csv().includes("coordinator://artifacts/sha256/"));
    finishPublication(f.db,publisher,"publisher",receipt,NOW+5);
    assert.ok(csv().includes('"'+video+'","https://www.youtube.com/watch?v='+video+'","coordinator://artifacts/sha256/'+media+'","coordinator://artifacts/sha256/'+subtitle+'","COMPLETED"'));
    const projectedUrl=csv().split("\r\n").find(l=>l.includes(',"'+video+'",'))!.split(",")[2]!.slice(1,-1);
    assert.equal(new URL(projectedUrl).searchParams.get("v"),video);
    // Fixture-only corruption simulates a stale readback: never present that role as verified.
    f.db.prepare("UPDATE coordinator_publications SET receipt_json=? WHERE publication_id=?").run(JSON.stringify({...receipt,result:{...receipt.result,readback:{media:"e".repeat(64),subtitle}}}),publisher.publication_id);
    assert.ok(!csv().includes("coordinator://artifacts/sha256/"+media));
    assert.ok(csv().includes("coordinator://artifacts/sha256/"+subtitle));
  }finally{f.close();}
});

test("historical BBC title repair is fenced, evidence-bound, idempotent and preserves content",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("repair-worker",["bbc.pipeline"]),NOW);
    const video="DemoV3Test1", title="Verified BBC report | BBC News", evidenceSha="a".repeat(64);
    const hashes={media:"b".repeat(64),subtitle:"c".repeat(64),learning_content:"d".repeat(64)};
    const seed=createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:video,title:video,stage:"LOCAL_PUBLICATION",checkpoint:{hashes,migration_provenance:{legacy_video_id:video,reconciliation_required:false},category:"news"}}],NOW).jobs[0]!;
    let job=claimNextJob(f.db,"repair-worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120000,NOW,video)!;
    let lease={worker_id:"repair-worker",fencing_token:job.fencing_token};
    const payload={video_id:video,title,channel_id:"UC16niRr50-MSBwiO3YDb3RA",availability:"public",method:"yt-dlp-source-metadata",source_artifact_sha256:evidenceSha,fencing_token:lease.fencing_token};
    const command=(receiptId:string,newTitle=title)=>({stage:"LOCAL_PUBLICATION",status:"RUNNING" as const,patch:{historical_title_repair:{title:newTitle,receipt_id:receiptId}}});
    assert.throws(()=>reportCheckpoint(f.db,seed.job_id,lease,command("missing"),NOW+1),/REPAIR_SCOPE_INVALID/);
    reportCheckpoint(f.db,seed.job_id,lease,{stage:job.stage,status:"BLOCKED"},NOW+2);
    job=claimNextJob(f.db,"repair-worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120000,NOW+3,undefined,1,{jobId:seed.job_id,expectedStatus:"BLOCKED"})!;
    const stale=lease;lease={worker_id:"repair-worker",fencing_token:job.fencing_token};
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,stale,command("missing"),NOW+4),/LEASE_LOST/);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command("missing"),NOW+4),/EVIDENCE_REQUIRED/);
    const makeReceipt=(p:Record<string,unknown>)=>submitQualityReceipt(f.db,job.job_id,lease,{receipt_type:"historical_metadata_review",receipt_sha256:hashCanonical(p),dependency_hash:evidenceSha,validator_version:"fixture",payload:p},NOW+5).receipt_id;
    const current={...payload,fencing_token:lease.fencing_token};
    const receiptId=makeReceipt(current);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command(receiptId),NOW+6),/EVIDENCE_REQUIRED/);
    registerArtifact(f.db,job.job_id,lease,{sha256:evidenceSha,size_bytes:100,artifact_type:"historical_source_metadata",storage_key:evidenceSha.slice(0,2)+"/"+evidenceSha},NOW+7);
    const invalid=makeReceipt({...current,channel_id:"wrong-channel"});
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command(invalid),NOW+8),/EVIDENCE_REQUIRED/);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command(receiptId,"X".repeat(81)),NOW+8),/INPUT_INVALID/);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{...command(receiptId),checkpoint:{hashes:{}}},NOW+8),/INPUT_INVALID/);
    const before=getJob(f.db,job.job_id)!;const repaired=reportCheckpoint(f.db,job.job_id,lease,command(receiptId),NOW+9);
    assert.equal(repaired.title,title);assert.equal(repaired.stage,before.stage);assert.equal(repaired.status,before.status);
    assert.equal(repaired.fencing_token,before.fencing_token);assert.equal(repaired.lease_until_ms,before.lease_until_ms);
    assert.deepEqual(repaired.checkpoint.hashes,hashes);assert.deepEqual(repaired.checkpoint.migration_provenance,before.checkpoint.migration_provenance);
    assert.equal(listJobArtifacts(f.db,job.job_id).length,1);
    const auditCount=()=>Number((f.db.prepare("SELECT COUNT(*) AS n FROM coordinator_events WHERE job_id=? AND event_type='HISTORICAL_BBC_TITLE_REPAIRED'").get(job.job_id) as {n:number}).n);
    assert.equal(auditCount(),1);assert.deepEqual(reportCheckpoint(f.db,job.job_id,lease,command(receiptId),NOW+10),repaired);assert.equal(auditCount(),1);
    const different="Another report";const otherReceipt=makeReceipt({...current,title:different});
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command(otherReceipt,different),NOW+11),/NOT_PLACEHOLDER/);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{stage:job.stage,status:"RUNNING",checkpoint:{historical_title_repair:null}},NOW+11),/INPUT_INVALID/);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,{stage:job.stage,status:"PENDING"},NOW+12),/RECOVERY_EVIDENCE_REQUIRED/);
    assert.equal(getJob(f.db,job.job_id)!.title,title);
    // Fixture-only history injection: even a prior failed publication must fence metadata changes.
    f.db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)")
      .run("prior-publication",job.job_id,"prior-key","e".repeat(64),"PERMANENT_FAILURE","f".repeat(64),NOW,NOW);
    assert.throws(()=>reportCheckpoint(f.db,job.job_id,lease,command(receiptId),NOW+13),/PUBLICATION_EXISTS/);
    assert.equal(auditCount(),1);
    assert.equal(getJob(f.db,job.job_id)!.title,title);
  }finally{f.close();}
});

test("Permanent category failure permits a new fenced publication generation without rewriting history",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("category-recovery",["bbc.pipeline"]),NOW);
    const video="DemoCat0001",manifest="a".repeat(64);
    const seed=createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:video,title:"Category recovery fixture",stage:"FIREBASE_SYNCHRONIZATION",checkpoint:{category:"國際新聞"}}],NOW).jobs[0]!;
    let job=claimNextJob(f.db,"category-recovery",BBC_COORDINATOR_WORKFLOW.workflow_id,120000,NOW,video)!;
    let lease={worker_id:"category-recovery",fencing_token:job.fencing_token};
    const target={project:"demo-category",bucket:"demo-category.appspot.com",uid:"fixture",material_id:"bbc_"+video};
    const receipt=(receipt_type:string,payload:Record<string,unknown>,now:number)=>submitQualityReceipt(f.db,job.job_id,lease,{receipt_type,receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"fixture",payload},now).receipt_id;
    const first=preparePublication(f.db,job.job_id,lease,{idempotency_key:"category-generation-1",manifest_hash:manifest,target,quality_receipt_id:receipt("firebase_publication_quality",{quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}},NOW+1)},NOW+2);
    const publisher=claimPublication(f.db,"publisher",NOW+3)!;
    assert.equal(first.publication_generation,1);
    failPublication(f.db,publisher,"publisher","BBC_FIREBASE_CATEGORY_TARGET_INVALID",NOW+4);
    assert.equal(getJob(f.db,job.job_id)!.status,"FAILED");
    job=claimNextJob(f.db,"category-recovery",BBC_COORDINATOR_WORKFLOW.workflow_id,120000,NOW+5,undefined,1,{jobId:seed.job_id,expectedStatus:"FAILED"})!;
    assert.ok(job);lease={worker_id:"category-recovery",fencing_token:job.fencing_token};
    // The receipt must be new and bound to the current fence, not a duplicate prior receipt.
    const quality=receipt("firebase_publication_quality",{quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true},fencing_token:lease.fencing_token,recovery_generation:2},NOW+6);
    const input={idempotency_key:"category-generation-2",manifest_hash:manifest,target,quality_receipt_id:quality};
    assert.throws(()=>preparePublication(f.db,job.job_id,lease,input,NOW+7),/RECOVERY_EVIDENCE_REQUIRED/);
    receipt("recovery_review",{resolved:true,evidence:["fixture verified unique direct-child alias"],resolution:"Verified corrected category mapping"},NOW+8);
    const second=preparePublication(f.db,job.job_id,lease,input,NOW+9);
    assert.equal(second.publication_generation,2);assert.notEqual(first.publication_id,second.publication_id);
    const history=f.db.prepare("SELECT state,manifest_hash,publication_generation,last_error_code FROM coordinator_publications WHERE job_id=? ORDER BY publication_generation").all(job.job_id);
    assert.deepEqual(history,[{state:"PERMANENT_FAILURE",manifest_hash:manifest,publication_generation:1,last_error_code:"BBC_FIREBASE_CATEGORY_TARGET_INVALID"},{state:"REQUESTED",manifest_hash:manifest,publication_generation:2,last_error_code:null}]);
    assert.equal(preparePublication(f.db,job.job_id,lease,input,NOW+10).publication_id,second.publication_id);
  }finally{f.close();}
});

test("BBC rolling retention filters old and unknown public jobs and reopens BACKLOG",()=>{
  const f=fixture();try{
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("rolling",["bbc.pipeline"]),NOW);
    const fresh={source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:new Date(NOW-1000).toISOString()};
    const old={...fresh,published_at:new Date(NOW-72*3600000-1).toISOString()};
    const boundary={...fresh,published_at:new Date(NOW-72*3600000).toISOString()};
    const result=createJobs(f.db,flow,[
      {job_key:"Recent00001",title:"recent",checkpoint:fresh},
      {job_key:"Old00000001",title:"old",checkpoint:old},
      {job_key:"Unknown0001",title:"unknown"},
      {job_key:"Foreign0001",title:"foreign",checkpoint:{...fresh,source_channel_id:"other"}},
      {job_key:"Boundary001",title:"boundary",checkpoint:boundary},
    ],NOW,undefined,true);
    assert.deepEqual(result.newly_created_job_keys,["Recent00001","Boundary001"]);
    f.db.prepare("INSERT INTO coordinator_bbc_deferred_jobs(job_id) SELECT job_id FROM coordinator_jobs WHERE workflow_id=?").run(flow);
    f.db.prepare("UPDATE coordinator_bbc_batch_state SET phase='BACKLOG' WHERE id=1").run();
    assert.equal(claimNextJob(f.db,"rolling",flow,300000,NOW),null);
    const sweep=beginBbcDiscoverySweep(f.db,"rolling",1,NOW);
    assert.equal(sweep.acquired,true);assert.ok(sweep.sweep_id);
    const added=createJobs(f.db,flow,[{job_key:"Recent00001",title:"recent",checkpoint:fresh}],NOW,{sweep_id:sweep.sweep_id,worker_id:"rolling",agent_slot:1},true);
    assert.equal(added.newly_created_job_keys.length,0);
    finishBbcDiscoverySweep(f.db,"rolling",1,sweep.sweep_id,true,NOW);
    assert.equal(claimNextJob(f.db,"rolling",flow,300000,NOW)?.job_key,"Recent00001");
  }finally{f.close();}
});

test("central retention allows all registered channels and preserves global video dedup",()=>{
  const f=fixture();try{
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    const channels=["UC16niRr50-MSBwiO3YDb3RA","UCIALMKvObZNtJ6AmdCLP7Lg","UCK7tptUDHh-RYDsdxO1-5QQ","UCupvZG-5ko_eiXAupbDfxWw"];
    const entries=channels.map((source_channel_id,i)=>({job_key:`Video00000${i}`,title:"new",checkpoint:{source_channel_id,published_at:new Date(NOW).toISOString()}}));
    const result=createJobs(f.db,flow,entries,NOW,undefined,true);
    assert.equal(result.newly_created_job_keys.length,4);
    assert.equal(createJobs(f.db,flow,[{...entries[0]!,job_key:"bbc-"+entries[0]!.job_key}],NOW,undefined,true).newly_created_job_keys.length,0);
    assert.equal(createJobs(f.db,flow,[{...entries[0]!,job_key:"Live0000001",checkpoint:{...entries[0]!.checkpoint,live_status:"is_upcoming"}}],NOW,undefined,true).newly_created_job_keys.length,0);
  }finally{f.close();}
});

test("Publisher caption path has independent receipts, exact sample coverage and sticky fallback",()=>{
 const f=fixture();try{
  registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
  issueWorker(f.db,worker("v3worker",["bbc.pipeline"]),NOW);
  createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"DemoV3Test1",title:"V3 test",stage:"DOWNLOAD"}],NOW);
  let job=claimNextJob(f.db,"v3worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW)!;
  assert.ok(job);
  const media="a".repeat(64),pre="b".repeat(64),cap="c".repeat(64),win="d".repeat(64),sum="e".repeat(64),sub="f".repeat(64),comparison="1".repeat(64),decision="2".repeat(64),learning="3".repeat(64);
  const lease=()=>({worker_id:"v3worker",fencing_token:job.fencing_token});
  const patch=(checkpoint:Record<string,unknown>)=>reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"RUNNING",checkpoint},NOW+1);
  const advance=(checkpoint:Record<string,unknown>={})=>reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"PENDING",checkpoint},NOW+2);
  const claim=()=>{job=claimNextJob(f.db,"v3worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW+3)!;assert.ok(job);};
  const artifact=(type:string,sha:string,dep:string)=>registerArtifact(f.db,job.job_id,lease(),{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash:dep,storage_key:sha.slice(0,2)+"/"+sha},NOW+1);
  const receipt=(type:string,dep:string,payload:Record<string,unknown>,version="test")=>submitQualityReceipt(f.db,job.job_id,lease(),{receipt_type:type,dependency_hash:dep,receipt_sha256:hashCanonical(payload),validator_version:version,payload},NOW+1);
  artifact("media",media,media);
  patch({quality_pipeline_version:3,hashes:{media}});
  assert.throws(()=>advance({quality_pipeline_version:null}),/COORDINATOR_V3_PREFLIGHT_REQUIRED/);
  artifact("v3_publication_preflight",pre,media);artifact("v3_source_caption",cap,media);
  patch({v3_preflight:{status:"READY",sha256:pre,media_sha256:media,duration_ms:120000},v3_source_caption:{status:"AVAILABLE",sha256:cap,kind:"human",source_state:"PROVIDED_EN",source_evidence:{metadata_field:"subtitles",video_id:"DemoV3Test1",native_language:"en-US",automatic:false,translated:false}}});
  receipt("media_validation",media,{ok:true});
  advance();claim();assert.equal(job.stage,"CLASSIFICATION");
  advance();claim();assert.equal(job.stage,"TRANSCRIPTION");
  const plan="5".repeat(64),review="6".repeat(64),s1="7".repeat(64),s2="8".repeat(64),s3="9".repeat(64);
  artifact("v3_publisher_plan",plan,media);artifact("v3_publisher_review",review,plan);
  artifact("v3_publisher_sample",s1,plan);artifact("v3_publisher_sample",s2,plan);artifact("v3_publisher_sample",s3,plan);
  const gate={status:"ACCEPTED",media_sha256:media,caption_sha256:cap,plan_sha256:plan,review_sha256:review,duration_ms:120000,samples:[
    {index:0,start_ms:0,end_ms:15000,sha256:s1},{index:1,start_ms:52500,end_ms:67500,sha256:s2},{index:2,start_ms:105000,end_ms:120000,sha256:s3}]};
  patch({v3_transcript_path:"PUBLISHER",v3_publisher_gate:{...gate,samples:gate.samples.slice(0,2)}});
  assert.throws(()=>advance(),/COORDINATOR_V3_PUBLISHER_GATE_REQUIRED/);
  patch({v3_publisher_gate:gate});
  assert.throws(()=>advance(),/COORDINATOR_V3_PUBLISHER_RECEIPT_REQUIRED/);
  receipt("publisher_caption_review",media,gate,"bbc-publisher-caption-v1");
  advance();claim();assert.equal(job.stage,"SUBTITLE_GENERATION");
  assert.throws(()=>patch({v3_transcript_path:"ASR"}),/COORDINATOR_V3_TRANSCRIPT_PATH_STICKY/);
  artifact("bilingual_srt_candidate",sub,media);receipt("translation_review",sub,{ok:true});advance({hashes:{media,subtitle:sub}});claim();
  artifact("bilingual_srt",sub,media);artifact("v3_full_comparison",comparison,hashCanonical({media,subtitle:sub}));artifact("v3_subtitle_decision",decision,sub);
  const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:media,subtitle_sha256:sub,comparison_sha256:comparison,decision_sha256:decision,transcript_path:"PUBLISHER",publisher_gate_sha256:hashCanonical(gate)};
  patch({v3_freeze:freeze});receipt("subtitle_review",sub,freeze,"bbc-quality-v3");
  assert.throws(()=>advance(),/COORDINATOR_V3_SUBTITLE_FREEZE_REQUIRED/);
  artifact("v3_publisher_comparison",comparison,hashCanonical({media,subtitle:sub}));
  advance();claim();assert.equal(job.stage,"LEARNING_CONTENT_GENERATION");
  reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"RUNNING",patch:{quality_v3_rewind:true}},NOW+3);
  claim();assert.equal(job.stage,"SUBTITLE_REVIEW");
  // A material discrepancy forces an actual return to TRANSCRIPTION instead of an ASR receipt.
  const fallback=reportCheckpoint(f.db,job.job_id,lease(),{stage:job.stage,status:"RUNNING",patch:{quality_v3_publisher_fallback:true}},NOW+4);
  assert.equal(fallback.stage,"TRANSCRIPTION");assert.equal(fallback.checkpoint.v3_transcript_path,"ASR");assert.equal(fallback.checkpoint.v3_publisher_gate,null);
  job=claimNextJob(f.db,"v3worker",BBC_COORDINATOR_WORKFLOW.workflow_id,120_000,NOW+5)!;assert.ok(job);
  assert.throws(()=>patch({v3_transcript_path:"PUBLISHER",v3_publisher_gate:gate}),/COORDINATOR_V3_PUBLISHER_FALLBACK_STICKY/);
  assert.throws(()=>advance(),/COORDINATOR_V3_FULL_ASR_REQUIRED/);
 }finally{f.close();}
});

test("discovery policy defaults to 3 days, accepts 7, rejects invalid values",async()=>{
  const {youtubeDiscoveryDays,isRecentBbcDiscovery,YOUTUBE_CHANNELS}=await import("./bbc-retention.js");
  const checkpoint={source_channel_id:YOUTUBE_CHANNELS[0]!.id,published_at:new Date(NOW-4*86400000).toISOString()};
  assert.equal(youtubeDiscoveryDays(3),3);
  assert.equal(youtubeDiscoveryDays("7"),7);
  assert.equal(isRecentBbcDiscovery(checkpoint,NOW,3),false);
  assert.equal(isRecentBbcDiscovery(checkpoint,NOW,7),true);
  for(const invalid of [0,31,3.5,"",null,"seven"])assert.throws(()=>youtubeDiscoveryDays(invalid),/YOUTUBE_DISCOVERY_DAYS_INVALID/);
});

test("central configured retention governs admission and sweep negotiation",()=>{
  const f=fixture();const previous=process.env.YOUTUBE_DISCOVERY_DAYS;
  try{
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("configworker",["bbc.pipeline"]),NOW);
    const candidate={job_key:"FourDays001",title:"four days old",checkpoint:{source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:new Date(NOW-4*86400000).toISOString()}};
    delete process.env.YOUTUBE_DISCOVERY_DAYS;
    assert.equal(createJobs(f.db,flow,[candidate],NOW,undefined,true).newly_created_job_keys.length,0);
    process.env.YOUTUBE_DISCOVERY_DAYS="7";
    const sweep=beginBbcDiscoverySweep(f.db,"configworker",1,NOW);
    assert.equal(sweep.discovery_policy?.retention_days,7);
    assert.equal(createJobs(f.db,flow,[candidate],NOW,{sweep_id:sweep.sweep_id!,worker_id:"configworker",agent_slot:1},true).newly_created_job_keys.length,1);
    finishBbcDiscoverySweep(f.db,"configworker",1,sweep.sweep_id!,true,NOW);
    process.env.YOUTUBE_DISCOVERY_DAYS="3";
    assert.equal(createJobs(f.db,flow,[{...candidate,job_key:"FourDays002"}],NOW,undefined,true).newly_created_job_keys.length,0);
    assert.equal((f.db.prepare("SELECT COUNT(*) AS count FROM coordinator_jobs WHERE workflow_id=?").get(flow) as {count:number}).count,1);
  }finally{if(previous===undefined)delete process.env.YOUTUBE_DISCOVERY_DAYS;else process.env.YOUTUBE_DISCOVERY_DAYS=previous;f.close();}
});

test("publisher preference is bounded by the age of eligible work",()=>{
  const f=fixture();try{
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("priorityworker",["bbc.pipeline"]),NOW);
    createJobs(f.db,flow,[{job_key:"Standard001",title:"standard",stage:"TRANSCRIPTION"}],NOW-1000);
    createJobs(f.db,flow,[{job_key:"Publisher01",title:"publisher",stage:"TRANSCRIPTION",checkpoint:{v3_source_caption:{source_state:"PROVIDED_EN",status:"AVAILABLE"}}}],NOW);
    const fast=claimNextJob(f.db,"priorityworker",flow,300000,NOW)!;
    assert.equal(fast.job_key,"Publisher01");
    reportCheckpoint(f.db,fast.job_id,{worker_id:"priorityworker",fencing_token:fast.fencing_token},{stage:fast.stage,status:"REVIEW_REQUIRED"},NOW+1);
    createJobs(f.db,flow,[{job_key:"Publisher02",title:"fresh publisher",stage:"TRANSCRIPTION",checkpoint:{v3_source_caption:{source_state:"PROVIDED_EN",status:"AVAILABLE"}}}],NOW+7*3600000);
    assert.equal(claimNextJob(f.db,"priorityworker",flow,300000,NOW+7*3600000)?.job_key,"Standard001");
  }finally{f.close();}
});

test("scoped source claims never take another channel's work",()=>{
  const f=fixture();try{
    const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("scoped",["bbc.pipeline"]),NOW);
    const cnn="UCupvZG-5ko_eiXAupbDfxWw",bbc="UC16niRr50-MSBwiO3YDb3RA";
    createJobs(f.db,flow,[{job_key:"SourceBBC01",title:"bbc",checkpoint:{source_channel_id:bbc}},{job_key:"SourceCNN01",title:"cnn",checkpoint:{source_channel_id:cnn}}],NOW);
    assert.equal(claimNextJob(f.db,"scoped",flow,300000,NOW,"SourceBBC01",1,undefined,cnn),null);
    const claim=claimNextJob(f.db,"scoped",flow,300000,NOW,undefined,1,undefined,cnn)!;
    assert.equal(claim.job_key,"SourceCNN01");
    assert.throws(()=>reportCheckpoint(f.db,claim.job_id,{worker_id:"scoped",fencing_token:claim.fencing_token},{stage:"DISCOVERY",status:"RUNNING",checkpoint:{source_channel_id:bbc}},NOW+1),/SOURCE_CHANNEL_STICKY/);
  }finally{f.close();}
});


test("explicit Taipei date ranges admit historical jobs only under a valid sweep",async()=>{
 const {resolveYoutubeDateRange,youtubeDateBounds,isYoutubeDiscoveryInRange}=await import("./bbc-retention.js");
 const now=Date.parse("2026-12-08T16:05:00Z");
 assert.deepEqual(resolveYoutubeDateRange("today",undefined,undefined,now),{start_date:"2026-12-09",end_date:"2026-12-09"});
 assert.deepEqual(resolveYoutubeDateRange("yesterday",undefined,undefined,now),{start_date:"2026-12-08",end_date:"2026-12-08"});
 const range=resolveYoutubeDateRange("range","2026-11-01","2026-11-02",now);
 assert.deepEqual(youtubeDateBounds(range,now),{from:Date.parse("2026-10-31T16:00:00Z"),until:Date.parse("2026-11-02T16:00:00Z")});
 const checkpoint={source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:"2026-11-01T00:00:00Z"};
 assert.equal(isYoutubeDiscoveryInRange({...checkpoint,published_at:"2026-10-31T16:00:00Z"},now,range),true);
 assert.equal(isYoutubeDiscoveryInRange({...checkpoint,published_at:"2026-11-02T16:00:00Z"},now,range),false);
 assert.equal(isYoutubeDiscoveryInRange({...checkpoint,live_status:"is_live"},now,range),false);
 assert.throws(()=>resolveYoutubeDateRange("range","2026-02-30","2026-03-01",now),/DATE_RANGE_INVALID/);
 assert.throws(()=>resolveYoutubeDateRange("range","2026-01-01","2026-02-01",now),/DATE_RANGE_INVALID/);
 assert.throws(()=>resolveYoutubeDateRange("range","2026-12-10","2026-12-10",now),/DATE_RANGE_INVALID/);
 const f=fixture();try{
  const flow=BBC_COORDINATOR_WORKFLOW.workflow_id;
  registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,now);
  issueWorker(f.db,worker("range-worker",["bbc.pipeline"]),now);
  const entry={job_key:"Range000001",title:"requested history",checkpoint};
  assert.equal(createJobs(f.db,flow,[entry],now,undefined,true).newly_created_job_keys.length,0);
  assert.throws(()=>createJobs(f.db,flow,[entry],now,undefined,true,range),/DATE_RANGE_INVALID/);
  const sweep=beginBbcDiscoverySweep(f.db,"range-worker",1,now);
  assert.ok(sweep.sweep_id);
  const scope={sweep_id:sweep.sweep_id!,worker_id:"range-worker",agent_slot:1};
  const result=createJobs(f.db,flow,[entry,{...entry,job_key:"Wrong000001",checkpoint:{...checkpoint,published_at:"2026-11-03T00:00:00Z"}},{...entry,job_key:"NoDate00001",checkpoint:{source_channel_id:checkpoint.source_channel_id}}],now,scope,true,range);
  assert.deepEqual(result.newly_created_job_keys,[entry.job_key]);
  assert.deepEqual(result.jobs[0]!.checkpoint.requested_date_range,range);
  assert.equal(createJobs(f.db,flow,[entry],now,scope,true,range).newly_created_job_keys.length,0);
  assert.throws(()=>createJobs(f.db,flow,[entry],now,{...scope,agent_slot:2},true,range),/SWEEP_LOST/);
  finishBbcDiscoverySweep(f.db,"range-worker",1,sweep.sweep_id!,false,now);
  assert.equal(claimNextJob(f.db,"range-worker",flow,300000,now,entry.job_key)?.job_key,entry.job_key);
 }finally{f.close();}
});

test("Publisher receipt contract rejects incomplete or false gates before ownership transfer",()=>{
  const f=fixture();try{
    issueWorker(f.db,worker("receipt-contract",["elp.native.validate"]),NOW);
    const job=createJobs(f.db,WORKFLOW.workflow_id,[{job_key:"receipt-contract-1",title:"Contract test",stage:"FIREBASE_SYNCHRONIZATION"}],NOW).jobs[0]!;
    const claimed=claimNextJob(f.db,"receipt-contract",WORKFLOW.workflow_id,120000,NOW)!;
    const lease={worker_id:"receipt-contract",fencing_token:claimed.fencing_token};
    const manifest="a".repeat(64);
    const submit=(payload:Record<string,unknown>)=>submitQualityReceipt(f.db,job.job_id,lease,{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"fixture",payload},NOW+1);
    for(const payload of [
      {status:"READY"},
      {quality_review_status:"PASSED"},
      {quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true}},
      {quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:"true",content_validation:true}},
      {quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:false}},
    ])assert.throws(()=>submit(payload),/COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID/);
    assert.equal(getJob(f.db,job.job_id)?.status,"RUNNING");
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM coordinator_publications").get() as {n:number}).n,0);
    const valid={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
    const r=submit(valid);
    const request={idempotency_key:"receipt-contract-1",manifest_hash:manifest,target:{project:"demo-contract",bucket:"demo-contract.appspot.com",uid:"fixture",material_id:"bbc_receipt-contract-1"},quality_receipt_id:r.receipt_id};
    // Fixture-only historical malformed receipt: prepare must catch persisted bad data too.
    const malformed={status:"READY"};
    f.db.prepare("UPDATE coordinator_quality_receipts SET payload_json=?,receipt_sha256=? WHERE receipt_id=?").run(JSON.stringify(malformed),hashCanonical(malformed),r.receipt_id);
    assert.throws(()=>preparePublication(f.db,job.job_id,lease,request,NOW+2),/COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID/);
    assert.equal(getJob(f.db,job.job_id)?.status,"RUNNING");
    const corrected=submit({...valid,schema_version:1});
    assert.equal(preparePublication(f.db,job.job_id,lease,{...request,quality_receipt_id:corrected.receipt_id},NOW+3).state,"REQUESTED");
  }finally{f.close();}
});

test("V3 Publisher assembles a manifest/fence-bound receipt from exact prior stage evidence",()=>{
  const f=fixture();try{
    registerWorkflow(f.db,BBC_COORDINATOR_WORKFLOW,NOW);
    issueWorker(f.db,worker("derive-v3",["bbc.pipeline"]),NOW);
    const media="a".repeat(64),subtitle="b".repeat(64),learning="c".repeat(64),comparison="d".repeat(64),decision="e".repeat(64),preflight="f".repeat(64),manifest="1".repeat(64);
    const hashes={media,subtitle,learning_content:learning},combined=hashCanonical(hashes);
    const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:media,subtitle_sha256:subtitle,comparison_sha256:comparison,decision_sha256:decision};
    const job=createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"DeriveV3abc",title:"Receipt fixture",stage:"FIREBASE_SYNCHRONIZATION",checkpoint:{quality_pipeline_version:3,hashes,v3_freeze:freeze,v3_final_preflight:{status:"READY",sha256:preflight,dependency_hash:combined}}}],NOW).jobs[0]!;
    const claimed=claimNextJob(f.db,"derive-v3",BBC_COORDINATOR_WORKFLOW.workflow_id,120000,NOW)!;
    const lease={worker_id:"derive-v3",fencing_token:claimed.fencing_token};
    const artifact=(type:string,sha:string,dependency_hash:string)=>registerArtifact(f.db,job.job_id,lease,{sha256:sha,size_bytes:100,artifact_type:type,dependency_hash,storage_key:sha.slice(0,2)+"/"+sha},NOW+1);
    artifact("bilingual_srt",subtitle,media);artifact("v3_full_comparison",comparison,hashCanonical({media,subtitle}));artifact("v3_subtitle_decision",decision,subtitle);artifact("learning_content",learning,subtitle);artifact("v3_final_preflight",preflight,combined);
    // Rehydrate prior-stage records in this isolated fixture, not in production.
    const evidence=(stage:string,type:string,dep:string,payload:Record<string,unknown>,validator_version="fixture")=>{
      const r=submitQualityReceipt(f.db,job.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(payload),dependency_hash:dep,validator_version,payload},NOW+1);
      f.db.prepare("UPDATE coordinator_quality_receipts SET stage=? WHERE receipt_id=?").run(stage,r.receipt_id);
      return r.receipt_id;
    };
    evidence("DOWNLOAD","media_validation",media,{status:"PASS",full_decode:false});
    evidence("SUBTITLE_REVIEW","subtitle_review",subtitle,freeze,"bbc-quality-v3");
    assert.throws(()=>deriveV3PublicationQualityReceipt(f.db,job.job_id,lease,manifest,NOW+2),/EVIDENCE_REQUIRED:media_validation/);
    evidence("DOWNLOAD","media_validation",media,{full_decode:true,media_sha256:media});
    evidence("LEARNING_CONTENT_GENERATION","learning_review",learning,{kit_validation:"valid",subtitle_sha256:"9".repeat(64)});
    evidence("CONTENT_VALIDATION","content_validation",combined,{ok:true,stale:false});
    evidence("LOCAL_PUBLICATION","local_publication",combined,{status:"READY"});
    assert.throws(()=>deriveV3PublicationQualityReceipt(f.db,job.job_id,lease,manifest,NOW+2),/EVIDENCE_REQUIRED:learning_review/);
    evidence("LEARNING_CONTENT_GENERATION","learning_review",learning,{kit_validation:"valid",subtitle_sha256:subtitle});
    evidence("NATIVE_VALIDATION","native_validation","9".repeat(64),{status:"PASSED"});
    assert.throws(()=>deriveV3PublicationQualityReceipt(f.db,job.job_id,lease,manifest,NOW+2),/EVIDENCE_REQUIRED:native_validation/);
    const native=evidence("NATIVE_VALIDATION","native_validation",combined,{status:"PASSED",subtitle_sha256:subtitle,learning_content_sha256:learning});
    assert.throws(()=>deriveV3PublicationQualityReceipt(f.db,job.job_id,{...lease,fencing_token:lease.fencing_token+1},manifest,NOW+2),/LEASE_LOST/);
    const receipt=deriveV3PublicationQualityReceipt(f.db,job.job_id,lease,manifest,NOW+2);
    const again=deriveV3PublicationQualityReceipt(f.db,job.job_id,lease,manifest,NOW+3);
    assert.equal(again.receipt_id,receipt.receipt_id);
    const saved=f.db.prepare("SELECT payload_json FROM coordinator_quality_receipts WHERE receipt_id=?").get(receipt.receipt_id) as {payload_json:string};
    const payload=JSON.parse(saved.payload_json);
    assert.equal(payload.manifest_hash,manifest);assert.equal(payload.fencing_token,lease.fencing_token);
    assert.equal(payload.native_validation_receipt_id,native);assert.equal(payload.quality_gate.native_validation,true);
    assert.equal(preparePublication(f.db,job.job_id,lease,{idempotency_key:"derive-v3-1",manifest_hash:manifest,target:{project:"demo-derived",bucket:"demo-derived.appspot.com",uid:"fixture",material_id:"bbc_DeriveV3abc"},quality_receipt_id:receipt.receipt_id},NOW+4).state,"REQUESTED");
  }finally{f.close();}
});
