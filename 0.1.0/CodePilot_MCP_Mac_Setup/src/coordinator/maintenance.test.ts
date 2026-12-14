import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ADMIN,beginMaintenance,drainCounts,effectiveSession,maintenanceHeartbeat,maintenanceStatus,transitionMaintenance,takeoverMaintenance,type Principal,type Session} from "./maintenance.js";
import {maintenanceRoute} from "./maintenance-api.js";
import {beginBbcDiscoverySweep,claimNextJob,claimPublication,createJobs,failPublication,finishBbcDiscoverySweep,issueWorker,openCoordinatorDatabase,registerWorkflow,releaseLease,renewLease} from "./store.js";
import {BBC_COORDINATOR_WORKFLOW} from "./bbc-client.js";
const N=Date.now();
const worker=(id:string):Principal=>({type:"WORKER",id});
const manual=(id="GLOBAL")=>({scope:{type:id==="GLOBAL"?"GLOBAL" as const:"WORKER" as const,id},operation_kind:"MANUAL" as const,reason_code:"TEST"});
const flow="other-workflow";
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"maintenance-v2-")),path=join(root,"db.sqlite3"),db=openCoordinatorDatabase(path);
 registerWorkflow(db,{workflow_id:flow,version:"1",stages:[{id:"DISCOVERY"}]},N);
 registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,N);
 for(const [worker_id,device_id] of [["mac","device-a"],["alias","device-a"],["win","device-b"]] as const)issueWorker(db,{worker_id,device_id,runtime_id:"runtime",session_id:"session",instance_id:worker_id,platform:worker_id==="win"?"win32":"darwin",capabilities:["bbc.pipeline","workflow.other-workflow"]},N);
 return {db,path,close(){if(db.open)db.close();rmSync(root,{recursive:true,force:true});}};
}
function step(db:ReturnType<typeof openCoordinatorDatabase>,actor:Principal,s:Session,action:Parameters<typeof transitionMaintenance>[3]["action"],now=N+1){
 return transitionMaintenance(db,actor,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,...(action==="complete"||action==="cancel"?{evidence:{kind:"NO_SIDE_EFFECTS" as const}}:{})},now);
}
test("device scope drains all aliases but not another device or server publisher",()=>{
 const f=fixture();try{
 const a=worker("mac"),b=worker("win");
 createJobs(f.db,flow,[{job_key:"job-1",title:"first"},{job_key:"job-2",title:"second"}],N);
 const job=claimNextJob(f.db,"alias",flow,30_000,N,"job-1")!;
 const s=beginMaintenance(f.db,a,manual("device-a"),N+1);
 assert.equal(effectiveSession(f.db,"alias")?.session_id,s.session_id);
 assert.equal(effectiveSession(f.db),undefined);
 assert.throws(()=>claimNextJob(f.db,"mac",flow,30_000,N+2),/MAINTENANCE_DRAINING/);
 assert.throws(()=>claimNextJob(f.db,"alias",flow,30_000,N+2),/MAINTENANCE_DRAINING/);
 assert.throws(()=>beginBbcDiscoverySweep(f.db,"alias",1,N+2),/MAINTENANCE_DRAINING/);
 assert.throws(()=>createJobs(f.db,flow,[{job_key:"bare",title:"bare"}],N+2,undefined,true,undefined,"alias"),/MAINTENANCE_DRAINING/);
 assert.equal(claimNextJob(f.db,"win",flow,30_000,N+2,"job-2")?.job_key,"job-2");
 assert.equal(drainCounts(f.db,s.scope_type==="WORKER"?{type:"WORKER",id:s.scope_id}:{type:"GLOBAL",id:"GLOBAL"},N+2).live_jobs,1);
 assert.throws(()=>step(f.db,a,s,"observe-drain",N+2),/NOT_DRAINED/);
 renewLease(f.db,job.job_id,{worker_id:"alias",fencing_token:job.fencing_token},30_000,N+3);
 releaseLease(f.db,job.job_id,{worker_id:"alias",fencing_token:job.fencing_token},N+4);
 const drained=step(f.db,a,s,"observe-drain",N+5);
 assert.equal(step(f.db,a,drained,"complete",N+6).state,"COMPLETED");
 assert.equal(maintenanceStatus(f.db,b,N+7).workers.length,1);
 assert.equal(effectiveSession(f.db,"alias"),undefined);
 }finally{f.close();}
});
test("global gate drains discovery and permits only preexisting valid sweep",()=>{
 const f=fixture();try{
 const sweep=beginBbcDiscoverySweep(f.db,"mac",1,N);assert.ok(sweep.acquired&&sweep.sweep_id);
 const s=beginMaintenance(f.db,ADMIN,manual(),N+1);
 assert.equal(claimPublication(f.db,"publisher",N+2),null);
 assert.throws(()=>beginBbcDiscoverySweep(f.db,"win",1,N+2),/MAINTENANCE_DRAINING/);
 assert.throws(()=>step(f.db,ADMIN,s,"observe-drain",N+2),/NOT_DRAINED/);
 const owner={sweep_id:sweep.sweep_id!,worker_id:"mac",agent_slot:1};
 createJobs(f.db,BBC_COORDINATOR_WORKFLOW.workflow_id,[{job_key:"abcdefghijk",title:"verified sweep",checkpoint:{published_at:new Date(N).toISOString()}}],N+3,owner,true,undefined,"mac");
 finishBbcDiscoverySweep(f.db,"mac",1,sweep.sweep_id!,false,N+4);
 const d=step(f.db,ADMIN,s,"observe-drain",N+5);
 assert.equal(step(f.db,ADMIN,d,"complete",N+6).state,"COMPLETED");
 }finally{f.close();}
});
test("scope conflicts, principals, state versions and idempotency are fenced",()=>{
 const f=fixture();try{
 const a=worker("mac"),b=worker("win");
 assert.throws(()=>beginMaintenance(f.db,a,manual(),N),/FORBIDDEN/);
 assert.throws(()=>beginMaintenance(f.db,a,manual("device-b"),N),/FORBIDDEN/);
 const prefix="/api/v2/maintenance/sessions",payload=manual("device-a");
 const r=maintenanceRoute(f.db,a,"POST",prefix,payload,"once",N).body as Session;
 assert.equal((maintenanceRoute(f.db,a,"POST",prefix,payload,"once",N+1).body as Session).session_id,r.session_id);
 assert.throws(()=>maintenanceRoute(f.db,a,"POST",prefix,{...payload,reason_code:"OTHER"},"once",N+2),/IDEMPOTENCY_CONFLICT/);
 assert.throws(()=>beginMaintenance(f.db,worker("alias"),payload,N+2),/SCOPE_CONFLICT/);
 const other=beginMaintenance(f.db,b,manual("device-b"),N+2);
 assert.throws(()=>beginMaintenance(f.db,ADMIN,manual(),N+3),/SCOPE_CONFLICT/);
 assert.throws(()=>step(f.db,worker("alias"),r,"cancel",N+3),/OWNER_MISMATCH/);
 assert.throws(()=>step(f.db,b,r,"cancel",N+3),/FORBIDDEN/);
 assert.throws(()=>transitionMaintenance(f.db,a,r.session_id,{generation:"wrong",expected_state_version:1,action:"observe-drain"},N+3),/GENERATION_MISMATCH/);
 const d=step(f.db,a,r,"observe-drain",N+4);
 assert.throws(()=>step(f.db,a,r,"complete",N+5),/STATE_VERSION_MISMATCH/);
 assert.equal(step(f.db,a,d,"complete",N+5).state,"COMPLETED");
 assert.equal(effectiveSession(f.db,"win")?.session_id,other.session_id);
 assert.throws(()=>maintenanceRoute(f.db,a,"POST",prefix+"/"+other.session_id+"/takeover",{},"takeover",N+6),/FORBIDDEN/);
 }finally{f.close();}
});
test("Publisher maintenance drains publication ownership without closing Worker admission",()=>{
 const f=fixture();try{
  createJobs(f.db,flow,[{job_key:"pub-pending",title:"publication"},{job_key:"worker-pending",title:"worker"}],N);
  const job=f.db.prepare("SELECT job_id FROM coordinator_jobs WHERE job_key='pub-pending'").get() as {job_id:string};
  f.db.prepare(`INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,created_at_ms,updated_at_ms)
   VALUES('pub-1',?,'key-1',?,'REQUESTED',?,?,?)`).run(job.job_id,"a".repeat(64),"b".repeat(64),N,N);
  const owner="publisher-a",claimed=claimPublication(f.db,owner,N+1)!;assert.equal(claimed.publication_id,"pub-1");
  const maintenance=beginMaintenance(f.db,ADMIN,{scope:{type:"PUBLISHER",id:"PUBLISHER"},operation_kind:"MANUAL",reason_code:"PUBLISHER_DEPLOY"},N+2);
  assert.equal(claimPublication(f.db,"publisher-b",N+3),null);
  assert.equal(claimNextJob(f.db,"mac",flow,30_000,N+3,"worker-pending")?.job_key,"worker-pending");
  const scope={type:maintenance.scope_type,id:maintenance.scope_id};
  assert.equal(drainCounts(f.db,scope,N+3).drained,false);
  assert.throws(()=>step(f.db,ADMIN,maintenance,"observe-drain",N+3),/NOT_DRAINED/);
  failPublication(f.db,claimed,owner,"TEMPORARY_NETWORK_FAILURE",N+4);
  const drained=step(f.db,ADMIN,maintenance,"observe-drain",N+5);
  assert.equal(drainCounts(f.db,scope,N+5).drained,true);
  assert.equal(step(f.db,ADMIN,drained,"complete",N+6).state,"COMPLETED");
  assert.equal(claimPublication(f.db,"publisher-b",N+7),null); // The row is durably queued for reconciliation; no accidental retry in this fixture.
 }finally{f.close();}
});
test("expired jobs do not block drain; stale owner and unverified deployment cannot unlock",()=>{
 const f=fixture();try{
 createJobs(f.db,flow,[{job_key:"old",title:"old"}],N);
 claimNextJob(f.db,"mac",flow,30_000,N,"old");
 const s=beginMaintenance(f.db,ADMIN,{...manual(),operation_kind:"DEPLOY",deployment_id:"deploy-1",target_revision:"a".repeat(40),previous_revision:"b".repeat(40)},N+31_000);
 const c=drainCounts(f.db,{type:"GLOBAL",id:"GLOBAL"},N+31_001);assert.equal(c.expired_jobs,1);assert.equal(c.live_jobs,0);
 const d=step(f.db,ADMIN,s,"observe-drain",N+31_002);
 assert.throws(()=>step(f.db,ADMIN,d,"complete",N+31_003),/EVIDENCE_UNAVAILABLE/);
 assert.throws(()=>step(f.db,ADMIN,d,"begin-deploy",N+31_003),/EVIDENCE_REQUIRED/);
 assert.throws(()=>maintenanceHeartbeat(f.db,ADMIN,d.session_id,d.generation,d.state_version,N+152_000),/RECOVERY_REQUIRED/);
 assert.equal(effectiveSession(f.db)?.session_id,s.session_id);
 }finally{f.close();}
});
test("v3 migration preserves jobs and imports closed admission; reopen is idempotent",()=>{
 const f=fixture();try{
 const created=createJobs(f.db,flow,[{job_key:"preserve",title:"preserve",checkpoint:{saved:true}}],N).jobs[0]!;
 f.db.exec("DROP TABLE maintenance_sessions; CREATE TABLE coordinator_maintenance(id INTEGER PRIMARY KEY,enabled INTEGER,generation TEXT,updated_at_ms INTEGER); INSERT INTO coordinator_maintenance VALUES(1,1,'legacy-generation',1)");
 f.db.pragma("user_version=3");f.db.close();
 const migrated=openCoordinatorDatabase(f.path);try{
 assert.equal(migrated.pragma("user_version",{simple:true}),5);
 const s=effectiveSession(migrated)!;assert.equal(s.state,"RECOVERY_REQUIRED");assert.match(s.evidence_json??"",/legacy-generation/);
 assert.equal((migrated.prepare("SELECT checkpoint_json FROM coordinator_jobs WHERE job_id=?").get(created.job_id) as {checkpoint_json:string}).checkpoint_json,JSON.stringify({saved:true}));
 assert.equal(migrated.prepare("SELECT 1 FROM sqlite_master WHERE name='coordinator_maintenance'").get(),undefined);
 assert.equal(migrated.pragma("integrity_check",{simple:true}),"ok");
 assert.throws(()=>claimNextJob(migrated,"mac",flow,30_000,N),/MAINTENANCE_DRAINING/);
 const second=openCoordinatorDatabase(f.path);try{assert.equal(effectiveSession(second)?.session_id,s.session_id);}finally{second.close();}
 }finally{migrated.close();}
 }finally{f.close();}
});
test("v4 Maintenance V2 migration preserves active sessions and adds PUBLISHER scope",()=>{
 const f=fixture();try{
  const prior=beginMaintenance(f.db,ADMIN,manual(),N+1);
  f.db.exec(`DROP INDEX maintenance_active_scope;
   ALTER TABLE maintenance_sessions RENAME TO maintenance_sessions_v5_fixture;
   CREATE TABLE maintenance_sessions(
    session_id TEXT PRIMARY KEY,scope_type TEXT NOT NULL CHECK(scope_type IN ('GLOBAL','WORKER')),scope_id TEXT NOT NULL,
    owner_type TEXT NOT NULL CHECK(owner_type IN ('ADMIN','WORKER')),owner_id TEXT NOT NULL,generation TEXT NOT NULL,
    operation_kind TEXT NOT NULL CHECK(operation_kind IN ('MANUAL','DEPLOY','CUTOVER')),reason_code TEXT NOT NULL,reason TEXT,
    deployment_id TEXT UNIQUE,target_revision TEXT,previous_revision TEXT,
    state TEXT NOT NULL CHECK(state IN ('DRAINING','DRAINED','DEPLOYING','VERIFYING','RECOVERY_REQUIRED','ROLLING_BACK','COMPLETED','ROLLED_BACK','CANCELLED')),
    state_version INTEGER NOT NULL CHECK(state_version>0),created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL,
    heartbeat_at_ms INTEGER NOT NULL,deadline_at_ms INTEGER NOT NULL,terminal_at_ms INTEGER,last_error_code TEXT,evidence_json TEXT,
    CHECK(scope_type<>'GLOBAL' OR scope_id='GLOBAL')) STRICT;
   INSERT INTO maintenance_sessions SELECT * FROM maintenance_sessions_v5_fixture;
   DROP TABLE maintenance_sessions_v5_fixture;
   CREATE UNIQUE INDEX maintenance_active_scope ON maintenance_sessions(scope_type,scope_id) WHERE state NOT IN ('COMPLETED','ROLLED_BACK','CANCELLED');`);
  f.db.pragma("user_version=4");f.db.close();
  const migrated=openCoordinatorDatabase(f.path);try{
   assert.equal(migrated.pragma("user_version",{simple:true}),5);
   assert.equal(effectiveSession(migrated)?.session_id,prior.session_id);
   assert.throws(()=>beginMaintenance(migrated,ADMIN,{scope:{type:"PUBLISHER",id:"PUBLISHER"},operation_kind:"MANUAL",reason_code:"PUBLISHER_DEPLOY"},N+2),/SCOPE_CONFLICT/);
   const global=effectiveSession(migrated)!;step(migrated,ADMIN,global,"cancel",N+3);
   const publisher=beginMaintenance(migrated,ADMIN,{scope:{type:"PUBLISHER",id:"PUBLISHER"},operation_kind:"MANUAL",reason_code:"PUBLISHER_DEPLOY"},N+4);
   assert.equal(publisher.scope_type,"PUBLISHER");
  }finally{migrated.close();}
 }finally{f.close();}
});

test("owner configuration-only first activation can attest the same immutable image revision",()=>{
 const f=fixture();try{
 const revision="sha256:"+"a".repeat(64);
 let s=beginMaintenance(f.db,ADMIN,{scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"DEPLOY",reason_code:"PUBLISHER_FIRST_ACTIVATION",deployment_id:"activation-fixture",target_revision:revision,previous_revision:revision},N);
 const change=(action:Parameters<typeof transitionMaintenance>[3]["action"],evidence?:Parameters<typeof transitionMaintenance>[3]["evidence"])=>{s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,...(evidence?{evidence}:{})},N+1);};
 change("observe-drain");
 const receipt={kind:"NATIVE_RECEIPT" as const,receipt_id:"activation-intent",session_id:s.session_id,generation:s.generation,deployment_id:"activation-fixture",scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:revision,observed_revision:revision,observed_at_ms:N+1,lock_held:true as const};
 change("begin-deploy",{...receipt,phase:"INTENT"});
 change("verify-deploy",{...receipt,receipt_id:"activation-verified",phase:"VERIFIED",health_ready:true,protocol:2,round_trip:true,mounts_verified:true,unrelated_services_verified:true});
 change("complete");assert.equal(s.state,"COMPLETED");
 assert.equal(maintenanceStatus(f.db,ADMIN,N+2).global.admission,"OPEN");
 }finally{f.close();}
});

test("projection recovery requires exact configuration commitment on native receipts",()=>{
 const f=fixture();try{
  const image="sha256:"+"a".repeat(64), publisher="sha256:"+"b".repeat(64);
  const commitment={previous_sha256:"1".repeat(64),target_sha256:"2".repeat(64),material_id:"bbc_fixture",publisher_image_id:publisher};
  const request={scope:{type:"GLOBAL" as const,id:"GLOBAL"},operation_kind:"DEPLOY" as const,reason_code:"PROJECTION_CONFIG_CUTOVER",deployment_id:"projection-fixture",target_revision:image,previous_revision:image,reason:JSON.stringify(commitment)};
  assert.throws(()=>beginMaintenance(f.db,ADMIN,{...request,reason:"invalid"},N),/PROJECTION_EVIDENCE_MISMATCH/);
  let s=beginMaintenance(f.db,ADMIN,request,N);
  s=step(f.db,ADMIN,s,"observe-drain",N+1);
  const off={config_sha256:commitment.previous_sha256,mode:"OFF" as const,material_id:"",publisher_image_id:publisher};
  const canary={config_sha256:commitment.target_sha256,mode:"CANARY" as const,material_id:"bbc_fixture",publisher_image_id:publisher};
  function receipt(phase:"INTENT"|"VERIFIED"|"ROLLBACK_VERIFIED",proof?:typeof off|typeof canary){
   return {kind:"NATIVE_RECEIPT" as const,phase,receipt_id:"projection-receipt",session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id!,scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:image,observed_revision:image,observed_at_ms:N+2,lock_held:true as const,health_ready:true as const,protocol:2 as const,round_trip:true as const,mounts_verified:true as const,unrelated_services_verified:true as const,...(proof?{projection_config:proof}:{})};
  }
  const run=(action:"begin-deploy"|"verify-deploy",evidence:ReturnType<typeof receipt>)=>transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,evidence},N+2);
  assert.throws(()=>run("begin-deploy",receipt("INTENT")),/PROJECTION_EVIDENCE_MISMATCH/);
  s=run("begin-deploy",receipt("INTENT",off));
  assert.throws(()=>run("verify-deploy",receipt("VERIFIED")),/PROJECTION_EVIDENCE_MISMATCH/);
  assert.throws(()=>run("verify-deploy",receipt("VERIFIED",off)),/PROJECTION_EVIDENCE_MISMATCH/);
  assert.throws(()=>run("verify-deploy",receipt("VERIFIED",{...canary,material_id:"other"})),/PROJECTION_EVIDENCE_MISMATCH/);
  s=run("verify-deploy",receipt("VERIFIED",canary));
  assert.equal(transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"complete"},N+3).state,"COMPLETED");
 }finally{f.close();}
});
test("projection recovery rejects image-only takeover and rollback release",()=>{
 const f=fixture();try{
  const image="sha256:"+"a".repeat(64),publisher="sha256:"+"b".repeat(64);
  const intent={previous_sha256:"1".repeat(64),target_sha256:"2".repeat(64),material_id:"bbc_fixture",publisher_image_id:publisher};
  let s=beginMaintenance(f.db,ADMIN,{scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"DEPLOY",reason_code:"PROJECTION_CONFIG_CUTOVER",deployment_id:"projection-recovery",target_revision:image,previous_revision:image,reason:JSON.stringify(intent)},N);
  s=step(f.db,ADMIN,s,"observe-drain",N+1);
  const off={config_sha256:intent.previous_sha256,mode:"OFF" as const,material_id:"",publisher_image_id:publisher};
  const canary={config_sha256:intent.target_sha256,mode:"CANARY" as const,material_id:"bbc_fixture",publisher_image_id:publisher};
  function native(phase:"INTENT"|"ROLLBACK_VERIFIED",proof?:typeof off|typeof canary){return {kind:"NATIVE_RECEIPT" as const,phase,receipt_id:"native-fixture",session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id!,scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:image,observed_revision:image,observed_at_ms:N+2,lock_held:true as const,health_ready:true as const,protocol:2 as const,round_trip:true as const,mounts_verified:true as const,unrelated_services_verified:true as const,...(proof?{projection_config:proof}:{})};}
  const action=(name:Parameters<typeof transitionMaintenance>[3]["action"],evidence?:Parameters<typeof transitionMaintenance>[3]["evidence"])=>transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:name,...(evidence?{evidence}:{})},N+3);
  s=action("begin-deploy",native("INTENT",off));s=action("request-recovery");
  const recovery=()=>({kind:"RECOVERY_PROOF" as const,session_id:s.session_id,generation:s.generation,receipt_id:"recovery-fixture",observed_at_ms:N+3,lock_held:true as const,prior_process_stopped:true as const,disposition:"ROLLBACK" as const,observed_revision:image,compatible_previous:true as const,backup_verified:true as const});
  const takeover=(proof:Parameters<typeof takeoverMaintenance>[3]["evidence"])=>takeoverMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,reason:"fixture recovery",evidence:proof},N+3);
  assert.throws(()=>takeover(recovery()),/PROJECTION_EVIDENCE_MISMATCH/);
  const interrupted={config_sha256:intent.target_sha256,material_id:intent.material_id,publisher_image_id:publisher,coordinator_mode:"CANARY" as const,publisher_mode:"MISSING" as const};
  assert.throws(()=>takeover({...recovery(),projection_interrupted:{...interrupted,config_sha256:"3".repeat(64)}}),/PROJECTION_EVIDENCE_MISMATCH/);
  assert.throws(()=>takeover({...recovery(),disposition:"CANCEL_UNSTARTED",projection_interrupted:interrupted}),/PROJECTION_RECOVERY_RESTRICTED/);
  s=takeover({...recovery(),projection_interrupted:interrupted});
  assert.throws(()=>action("begin-rollback",recovery()),/PROJECTION_EVIDENCE_MISMATCH/);
  assert.throws(()=>action("recover",{...recovery(),disposition:"VERIFY_TARGET",projection_interrupted:interrupted}),/PROJECTION_RECOVERY_RESTRICTED/);
  s=action("begin-rollback",{...recovery(),projection_interrupted:interrupted});
  assert.throws(()=>action("verify-deploy",native("ROLLBACK_VERIFIED")),/PROJECTION_EVIDENCE_MISMATCH/);
  assert.throws(()=>action("verify-deploy",native("ROLLBACK_VERIFIED",canary)),/PROJECTION_EVIDENCE_MISMATCH/);
  s=action("verify-deploy",native("ROLLBACK_VERIFIED",off));
  assert.equal(action("complete").state,"ROLLED_BACK");
 }finally{f.close();}
});

test("CANARY to ON requires the committed single-publication acceptance and verifies ON",()=>{
 const f=fixture();try{
  const image="sha256:"+"a".repeat(64),publisher="sha256:"+"b".repeat(64);
  const commitment={previous_sha256:"1".repeat(64),target_sha256:"2".repeat(64),material_id:"bbc_fixture",publisher_image_id:publisher,previous_mode:"CANARY",target_mode:"ON",publication_id:"pub-accept-1",acceptance_sha256:"c".repeat(64)};
  const request={scope:{type:"GLOBAL" as const,id:"GLOBAL"},operation_kind:"DEPLOY" as const,reason_code:"PROJECTION_CONFIG_CUTOVER",deployment_id:"projection-promote",target_revision:image,previous_revision:image,reason:JSON.stringify(commitment)};
  const invalid={...commitment,previous_mode:"OFF"};
  assert.throws(()=>beginMaintenance(f.db,ADMIN,{...request,reason:JSON.stringify(invalid)},N),/PROJECTION_EVIDENCE_MISMATCH/);
  const missingReceipt={...commitment,acceptance_sha256:undefined};
  assert.throws(()=>beginMaintenance(f.db,ADMIN,{...request,reason:JSON.stringify(missingReceipt)},N),/PROJECTION_EVIDENCE_MISMATCH/);
  const session=maintenanceRoute(f.db,ADMIN,"POST","/api/v2/maintenance/sessions",request,"promotion-api",N).body as Session;
  let s=step(f.db,ADMIN,session,"observe-drain",N+1);
  const previous={config_sha256:commitment.previous_sha256,mode:"CANARY" as const,material_id:commitment.material_id,publisher_image_id:publisher};
  const target={config_sha256:commitment.target_sha256,mode:"ON" as const,material_id:"",publisher_image_id:publisher};
  const receipt=(phase:"INTENT"|"VERIFIED",proof?:typeof previous|typeof target)=>({kind:"NATIVE_RECEIPT" as const,phase,receipt_id:"promotion-native-"+phase,session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id!,scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:image,observed_revision:image,observed_at_ms:N+2,lock_held:true as const,health_ready:true as const,protocol:2 as const,round_trip:true as const,mounts_verified:true as const,unrelated_services_verified:true as const,...(proof?{projection_config:proof}:{})});
  const move=(action:"begin-deploy"|"verify-deploy",evidence:ReturnType<typeof receipt>)=>{s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,evidence},N+2);return s;};
  assert.throws(()=>move("begin-deploy",receipt("INTENT")),/PROJECTION_EVIDENCE_MISMATCH/);
  s=move("begin-deploy",receipt("INTENT",previous));
  assert.throws(()=>move("verify-deploy",receipt("VERIFIED",previous)),/PROJECTION_EVIDENCE_MISMATCH/);
  s=move("verify-deploy",receipt("VERIFIED",target));
  assert.equal(transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"complete"},N+3).state,"COMPLETED");
 }finally{f.close();}
});

test("CANARY to ON rollback restores CANARY and CANCEL_UNSTARTED preserves the previous mode",()=>{
 const f=fixture();try{
  const image="sha256:"+"a".repeat(64),publisher="sha256:"+"b".repeat(64);
  const commitment={previous_sha256:"1".repeat(64),target_sha256:"2".repeat(64),material_id:"bbc_fixture",publisher_image_id:publisher,previous_mode:"CANARY",target_mode:"ON",publication_id:"pub-accept-2",acceptance_sha256:"d".repeat(64)};
  const request=(deployment_id:string)=>({scope:{type:"GLOBAL" as const,id:"GLOBAL"},operation_kind:"DEPLOY" as const,reason_code:"PROJECTION_CONFIG_CUTOVER",deployment_id,target_revision:image,previous_revision:image,reason:JSON.stringify(commitment)});
  const previous={config_sha256:commitment.previous_sha256,mode:"CANARY" as const,material_id:commitment.material_id,publisher_image_id:publisher};
  const target={config_sha256:commitment.target_sha256,mode:"ON" as const,material_id:"",publisher_image_id:publisher};
  let s=beginMaintenance(f.db,ADMIN,request("promotion-rollback"),N);
  s=step(f.db,ADMIN,s,"observe-drain",N+1);
  const receipt={kind:"NATIVE_RECEIPT" as const,receipt_id:"promotion-rollback-intent",session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id!,scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:image,observed_revision:image,observed_at_ms:N+2,lock_held:true as const,health_ready:true as const,protocol:2 as const,round_trip:true as const,mounts_verified:true as const,unrelated_services_verified:true as const,projection_config:previous};
  s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"begin-deploy",evidence:{...receipt,phase:"INTENT"}},N+2);
  s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"request-recovery"},N+3);
  const recovery=(disposition:"ROLLBACK"|"CANCEL_UNSTARTED",projection_config?:typeof previous|typeof target)=>({kind:"RECOVERY_PROOF" as const,session_id:s.session_id,generation:s.generation,receipt_id:"promotion-recovery",observed_at_ms:N+4,lock_held:true as const,prior_process_stopped:true as const,disposition,observed_revision:image,...(disposition==="CANCEL_UNSTARTED"?{no_side_effects:true as const}:{}),...(disposition==="ROLLBACK"?{compatible_previous:true as const,backup_verified:true as const}:{}),...(projection_config?{projection_config}:{})});
  const interrupt={config_sha256:commitment.target_sha256,material_id:commitment.material_id,publisher_image_id:publisher,coordinator_mode:"ON" as const,publisher_mode:"ENABLED" as const};
  s=takeoverMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,reason:"promotion failed; restore verified previous mode",evidence:{...recovery("ROLLBACK"),projection_interrupted:interrupt}},N+4);
  s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"begin-rollback",evidence:{...recovery("ROLLBACK"),generation:s.generation,projection_interrupted:interrupt}},N+5);
  const wrongRollback={...receipt,generation:s.generation,observed_at_ms:N+6,receipt_id:"promotion-rollback-wrong-mode",phase:"ROLLBACK_VERIFIED" as const,projection_config:target};
  assert.throws(()=>transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"verify-deploy",evidence:wrongRollback},N+6),/PROJECTION_EVIDENCE_MISMATCH/);
  const rollback={...receipt,generation:s.generation,observed_at_ms:N+6,receipt_id:"promotion-rollback-verified",phase:"ROLLBACK_VERIFIED" as const,projection_config:previous};
  s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"verify-deploy",evidence:rollback},N+6);
  assert.equal(transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"complete"},N+7).state,"ROLLED_BACK");

  s=beginMaintenance(f.db,ADMIN,request("promotion-cancel"),N+10);
  s=transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"request-recovery"},N+11);
  const off={config_sha256:commitment.previous_sha256,mode:"OFF" as const,material_id:"",publisher_image_id:publisher};
  const invalidCancel={...recovery("CANCEL_UNSTARTED"),projection_config:off};
  assert.throws(()=>takeoverMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,reason:"cancel before side effects",evidence:invalidCancel},N+12),/PROJECTION_EVIDENCE_MISMATCH/);
  const cancelProof={...recovery("CANCEL_UNSTARTED",previous),generation:s.generation};
  s=takeoverMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,reason:"cancel before side effects",evidence:cancelProof},N+12);
  assert.equal(transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"recover",evidence:{...cancelProof,generation:s.generation}},N+13).state,"CANCELLED");
 }finally{f.close();}
});


test("explicit CANARY cancellation requires exact old material and verified OFF; ON still requires acceptance",()=>{
 const f=fixture();try{
  const image="sha256:"+"a".repeat(64),publisher="sha256:"+"b".repeat(64);
  const commitment={previous_sha256:"1".repeat(64),target_sha256:"2".repeat(64),material_id:"bbc_fixture",publisher_image_id:publisher,previous_mode:"CANARY",target_mode:"OFF"};
  const request={scope:{type:"GLOBAL" as const,id:"GLOBAL"},operation_kind:"DEPLOY" as const,reason_code:"PROJECTION_CONFIG_CUTOVER",deployment_id:"projection-cancel",target_revision:image,previous_revision:image,reason:JSON.stringify(commitment)};
  for(const invalid of [{...commitment,previous_mode:"ON"},{...commitment,target_mode:"ON"},{...commitment,target_mode:"CANARY"},{...commitment,publication_id:"fake",acceptance_sha256:"c".repeat(64)}]){
   assert.throws(()=>beginMaintenance(f.db,ADMIN,{...request,reason:JSON.stringify(invalid)},N),/PROJECTION_EVIDENCE_MISMATCH/);
  }
  let s=beginMaintenance(f.db,ADMIN,request,N);
  s=step(f.db,ADMIN,s,"observe-drain",N+1);
  const previous={config_sha256:commitment.previous_sha256,mode:"CANARY" as const,material_id:commitment.material_id,publisher_image_id:publisher};
  const target={config_sha256:commitment.target_sha256,mode:"OFF" as const,material_id:"",publisher_image_id:publisher};
  const receipt=(phase:"INTENT"|"VERIFIED",proof:typeof previous|typeof target)=>({kind:"NATIVE_RECEIPT" as const,phase,receipt_id:"cancel-native-"+phase,session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id!,scope_type:"GLOBAL" as const,scope_id:"GLOBAL",target_revision:image,observed_revision:image,observed_at_ms:N+2,lock_held:true as const,health_ready:true as const,protocol:2 as const,round_trip:true as const,mounts_verified:true as const,unrelated_services_verified:true as const,projection_config:proof});
  const move=(action:"begin-deploy"|"verify-deploy",evidence:ReturnType<typeof receipt>)=>transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,evidence},N+2);
  assert.throws(()=>move("begin-deploy",receipt("INTENT",{...previous,material_id:"bbc_other"})),/PROJECTION_EVIDENCE_MISMATCH/);
  s=move("begin-deploy",receipt("INTENT",previous));
  assert.throws(()=>move("verify-deploy",receipt("VERIFIED",previous)),/PROJECTION_EVIDENCE_MISMATCH/);
  s=move("verify-deploy",receipt("VERIFIED",target));
  assert.equal(transitionMaintenance(f.db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action:"complete"},N+3).state,"COMPLETED");
  assert.equal(maintenanceStatus(f.db,ADMIN,N+4).global.admission,"OPEN");
 }finally{f.close();}
});
