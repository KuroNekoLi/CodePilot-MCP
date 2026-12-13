import type Database from "better-sqlite3";
import { randomUUID, createHash } from "node:crypto";
import { PROJECTION_REASON, projectionIntent, projectionExpectedMode, verifyProjectionProof, verifyInterruptedProjection, type ProjectionProof, type InterruptedProjection } from "./projection-maintenance-contract.js";

export const MAINTENANCE_PROTOCOL = 2;
const ACTIVE = "state NOT IN ('COMPLETED','ROLLED_BACK','CANCELLED')";
export type Scope = {type:"GLOBAL"|"WORKER"|"PUBLISHER";id:string};
export type Principal = {type:"ADMIN"|"WORKER";id:string};
export type State = "DRAINING"|"DRAINED"|"DEPLOYING"|"VERIFYING"|"RECOVERY_REQUIRED"|"ROLLING_BACK"|"COMPLETED"|"ROLLED_BACK"|"CANCELLED";
export type Session = {
 session_id:string;scope_type:Scope["type"];scope_id:string;owner_type:Principal["type"];owner_id:string;generation:string;
 operation_kind:"MANUAL"|"DEPLOY"|"CUTOVER";reason_code:string;reason:string|null;deployment_id:string|null;
 target_revision:string|null;previous_revision:string|null;state:State;state_version:number;created_at_ms:number;
 updated_at_ms:number;heartbeat_at_ms:number;deadline_at_ms:number;terminal_at_ms:number|null;last_error_code:string|null;
 evidence_json:string|null;
};
export type Begin = {scope:Scope;operation_kind:Session["operation_kind"];reason_code:string;reason?:string;deployment_id?:string;target_revision?:string;previous_revision?:string};
export type Transition = {generation:string;expected_state_version:number;action:"observe-drain"|"cancel"|"complete"|"request-recovery"|"begin-deploy"|"verify-deploy"|"begin-rollback"|"recover";evidence?:MaintenanceEvidence};
export type NativeReceipt = {kind:"NATIVE_RECEIPT";phase:"INTENT"|"VERIFIED"|"ROLLBACK_VERIFIED";receipt_id:string;session_id:string;generation:string;deployment_id:string;scope_type:Scope["type"];scope_id:string;target_revision:string;observed_revision:string;observed_at_ms:number;lock_held:true;health_ready?:true;protocol?:2;round_trip?:true;mounts_verified?:true;unrelated_services_verified?:true;projection_config?:ProjectionProof};
export type RecoveryProof = {kind:"RECOVERY_PROOF";session_id:string;generation:string;receipt_id:string;observed_at_ms:number;lock_held:true;prior_process_stopped:true;disposition:"RESUME_DRAIN"|"CANCEL_UNSTARTED"|"RESUME_DEPLOY"|"VERIFY_TARGET"|"ROLLBACK";observed_revision?:string;no_side_effects?:true;compatible_previous?:true;backup_verified?:true;projection_config?:ProjectionProof;projection_interrupted?:InterruptedProjection};
export type CutoverProof = {kind:"CUTOVER_PROOF";session_id:string;generation:string;receipt_id:string;observed_at_ms:number;lock_held:true;prior_process_stopped:true;legacy_generation:string;deployment_id:string;target_revision:string;previous_revision:string;backup_verified:true;schema:4;protocol:2;health_ready:true;round_trip:true;mounts_verified:true;unrelated_services_verified:true;devices:Array<{device_id:string;status:"VERIFIED"|"DEFERRED";target_revision?:string;observed_revision?:string;protocol?:2;round_trip?:true;old_process_stopped:true;reason?:string}>};
export type MaintenanceEvidence = {kind:"NO_SIDE_EFFECTS"}|NativeReceipt|RecoveryProof|CutoverProof;
type Takeover = {generation:string;expected_state_version:number;reason:string;evidence:RecoveryProof};
function recoveryBinding(s:Session,e:RecoveryProof|CutoverProof|undefined,now:number){
 if(!e||e.session_id!==s.session_id||e.generation!==s.generation||!id.test(e.receipt_id)||e.lock_held!==true||e.prior_process_stopped!==true||!Number.isSafeInteger(e.observed_at_ms)||e.observed_at_ms<s.created_at_ms-30_000||e.observed_at_ms<now-120_000||e.observed_at_ms>now+30_000)throw Error("MAINTENANCE_EVIDENCE_MISMATCH");
}

function verifyNativeReceipt(s:Session,evidence:MaintenanceEvidence|undefined,phase:NativeReceipt["phase"],now:number):NativeReceipt{
 if(!evidence||evidence.kind!=="NATIVE_RECEIPT")throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
 const e=evidence;
 if(e.phase!==phase||!id.test(e.receipt_id)||e.session_id!==s.session_id||e.generation!==s.generation||e.deployment_id!==s.deployment_id||e.scope_type!==s.scope_type||e.scope_id!==s.scope_id||e.target_revision!==s.target_revision||e.lock_held!==true||!Number.isSafeInteger(e.observed_at_ms)||e.observed_at_ms<s.created_at_ms-30_000||e.observed_at_ms<now-120_000||e.observed_at_ms>now+30_000)throw Error("MAINTENANCE_EVIDENCE_MISMATCH");
 if(phase==="INTENT"&&e.observed_revision!==s.previous_revision)throw Error("MAINTENANCE_EVIDENCE_MISMATCH");
 if(phase!=="INTENT"&&(e.observed_revision!==(phase==="ROLLBACK_VERIFIED"?s.previous_revision:s.target_revision)||e.health_ready!==true||e.protocol!==2||e.round_trip!==true||(s.scope_type==="GLOBAL"&&(e.mounts_verified!==true||e.unrelated_services_verified!==true))))throw Error("MAINTENANCE_EVIDENCE_MISMATCH");
 verifyProjectionProof(s,e.projection_config,projectionExpectedMode(s,phase==="VERIFIED"?"target":"previous"));
 return e;
}
export const ADMIN:Principal={type:"ADMIN",id:"coordinator-admin"};
const id=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const revision=/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/;
const terminal=(s:State)=>["COMPLETED","ROLLED_BACK","CANCELLED"].includes(s);
function count(db:Database.Database,sql:string,...args:unknown[]){return Number((db.prepare(sql).get(...args) as {n:number}).n);}
export function deviceForWorker(db:Database.Database,workerId:string){
 const w=db.prepare("SELECT device_id FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) as {device_id:string}|undefined;
 if(!w||!id.test(w.device_id))throw Error("MAINTENANCE_WORKER_FORBIDDEN");return w.device_id;
}
export function activeSession(db:Database.Database,scope:Scope):Session|undefined{
 return db.prepare("SELECT * FROM maintenance_sessions WHERE scope_type=? AND scope_id=? AND "+ACTIVE).get(scope.type,scope.id) as Session|undefined;
}
const globalScope:Scope={type:"GLOBAL",id:"GLOBAL"};
export function effectiveSession(db:Database.Database,workerId?:string){
 const global=activeSession(db,globalScope);
 if(workerId===undefined)return global;
 const device=deviceForWorker(db,workerId);
 return global??activeSession(db,{type:"WORKER",id:device});
}
export function assertAdmission(db:Database.Database,workerId?:string){
 if(effectiveSession(db,workerId))throw Error("COORDINATOR_MAINTENANCE_DRAINING");
}
export function drainCounts(db:Database.Database,scope:Scope,now=Date.now()){
 if(scope.type==="PUBLISHER"){
  const live_publisher=count(db,"SELECT COUNT(*) n FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING') AND publisher_lease_until_ms>?",now);
  const unresolved_publisher=count(db,"SELECT COUNT(*) n FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING') AND (publisher_lease_until_ms IS NULL OR publisher_lease_until_ms<=?)",now);
  return {live_jobs:0,expired_jobs:0,live_publisher,unresolved_publisher,live_discovery:0,live_count:live_publisher,drained:live_publisher===0&&unresolved_publisher===0};
 }
 const filter=scope.type==="WORKER"?" AND lease_owner IN (SELECT worker_id FROM coordinator_workers WHERE device_id=?)":"";
 const args=scope.type==="WORKER"?[scope.id]:[];
 const live_jobs=count(db,"SELECT COUNT(*) n FROM coordinator_jobs WHERE status='RUNNING' AND lease_until_ms>?"+filter,now,...args);
 const expired_jobs=count(db,"SELECT COUNT(*) n FROM coordinator_jobs WHERE status='RUNNING' AND (lease_until_ms IS NULL OR lease_until_ms<=?)"+filter,now,...args);
 const live_publisher=scope.type==="GLOBAL"?count(db,"SELECT COUNT(*) n FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING') AND publisher_lease_until_ms>?",now):0;
 const unresolved_publisher=scope.type==="GLOBAL"?count(db,"SELECT COUNT(*) n FROM coordinator_publications WHERE state IN ('PUBLISHING','VERIFYING') AND (publisher_lease_until_ms IS NULL OR publisher_lease_until_ms<=?)",now):0;
 const discoveryFilter=scope.type==="WORKER"?" AND discovery_worker_id IN (SELECT worker_id FROM coordinator_workers WHERE device_id=?)":"";
 const live_discovery=count(db,"SELECT COUNT(*) n FROM coordinator_bbc_batch_state WHERE discovery_sweep_id IS NOT NULL AND discovery_lease_until_ms>?"+discoveryFilter,now,...args);
 return {live_jobs,expired_jobs,live_publisher,unresolved_publisher,live_discovery,live_count:live_jobs+live_publisher+live_discovery,drained:live_jobs+live_publisher+live_discovery===0&&unresolved_publisher===0};
}
function audit(db:Database.Database,actor:Principal,s:Session,action:string,now:number,previous?:State){
 db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,?)")
 .run(randomUUID(),"system","MAINTENANCE_V2_"+action,JSON.stringify({actor,session_id:s.session_id,scope:{type:s.scope_type,id:s.scope_id},generation:s.generation,previous_state:previous??null,state:s.state,state_version:s.state_version,reason_code:s.reason_code,evidence_hash:s.evidence_json?createHash("sha256").update(s.evidence_json).digest("hex"):null}),now);
}
function insert(db:Database.Database,actor:Principal,input:Begin,state:State,now:number,evidence?:string):Session{
 const session_id=randomUUID(),generation=randomUUID();
 db.prepare(`INSERT INTO maintenance_sessions(session_id,scope_type,scope_id,owner_type,owner_id,generation,operation_kind,reason_code,reason,deployment_id,target_revision,previous_revision,state,state_version,created_at_ms,updated_at_ms,heartbeat_at_ms,deadline_at_ms,evidence_json)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?)`).run(session_id,input.scope.type,input.scope.id,actor.type,actor.id,generation,input.operation_kind,input.reason_code,input.reason??null,input.deployment_id??null,input.target_revision??null,input.previous_revision??null,state,now,now,now,now+1_800_000,evidence??null);
 const s=getSession(db,session_id);audit(db,actor,s,"BEGIN",now);return s;
}
export function initializeMaintenance(db:Database.Database,schemaVersion:number,now=Date.now()){
 if(schemaVersion>=4){if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='maintenance_sessions'").get()||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='maintenance_active_scope'").get())throw Error("MAINTENANCE_SCHEMA_MISSING");return;}
 db.transaction(()=>{
 db.exec(`CREATE TABLE IF NOT EXISTS maintenance_sessions(
 session_id TEXT PRIMARY KEY,scope_type TEXT NOT NULL CHECK(scope_type IN ('GLOBAL','WORKER','PUBLISHER')),scope_id TEXT NOT NULL,
 owner_type TEXT NOT NULL CHECK(owner_type IN ('ADMIN','WORKER')),owner_id TEXT NOT NULL,generation TEXT NOT NULL,
 operation_kind TEXT NOT NULL CHECK(operation_kind IN ('MANUAL','DEPLOY','CUTOVER')),reason_code TEXT NOT NULL,reason TEXT,
 deployment_id TEXT UNIQUE,target_revision TEXT,previous_revision TEXT,
 state TEXT NOT NULL CHECK(state IN ('DRAINING','DRAINED','DEPLOYING','VERIFYING','RECOVERY_REQUIRED','ROLLING_BACK','COMPLETED','ROLLED_BACK','CANCELLED')),
 state_version INTEGER NOT NULL CHECK(state_version>0),created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL,
 heartbeat_at_ms INTEGER NOT NULL,deadline_at_ms INTEGER NOT NULL,terminal_at_ms INTEGER,last_error_code TEXT,evidence_json TEXT,
 CHECK(scope_type<>'GLOBAL' OR scope_id='GLOBAL'),CHECK(scope_type<>'PUBLISHER' OR scope_id='PUBLISHER')) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS maintenance_active_scope ON maintenance_sessions(scope_type,scope_id) WHERE ${ACTIVE};`);
 if(schemaVersion>0&&schemaVersion<4&&!activeSession(db,globalScope)){
  const legacy=db.prepare("SELECT enabled,generation,updated_at_ms FROM coordinator_maintenance WHERE id=1").get() as {enabled:number;generation:string;updated_at_ms:number}|undefined;
  // An upgrade is itself a maintenance operation, even if V1 was OFF.
  // Do not let old scripts reopen admission before supervised cutover.
  insert(db,ADMIN,{scope:globalScope,operation_kind:"CUTOVER",reason_code:"SCHEMA_UPGRADE"},"RECOVERY_REQUIRED",now,JSON.stringify({legacy:legacy??null,from_schema:schemaVersion,devices:(db.prepare("SELECT DISTINCT device_id FROM coordinator_workers WHERE revoked_at_ms IS NULL ORDER BY device_id").all() as {device_id:string}[]).map(x=>x.device_id)}));
 }
 if(schemaVersion<4)db.exec("DROP TABLE IF EXISTS coordinator_maintenance");
 }).immediate();
}
function authorizeScope(db:Database.Database,actor:Principal,scope:Scope){
 if(!id.test(scope.id)||!["GLOBAL","WORKER","PUBLISHER"].includes(scope.type)||(scope.type==="GLOBAL"&&scope.id!=="GLOBAL")||(scope.type==="PUBLISHER"&&scope.id!=="PUBLISHER"))throw Error("MAINTENANCE_INVALID_REQUEST");
 if(actor.type==="WORKER"&&(scope.type!=="WORKER"||deviceForWorker(db,actor.id)!==scope.id))throw Error("MAINTENANCE_FORBIDDEN");
 if(scope.type==="PUBLISHER"&&actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
 if(scope.type==="WORKER"&&!db.prepare("SELECT 1 FROM coordinator_workers WHERE device_id=? AND revoked_at_ms IS NULL").get(scope.id))throw Error("MAINTENANCE_DEVICE_NOT_FOUND");
}
export function beginMaintenance(db:Database.Database,actor:Principal,input:Begin,now=Date.now()){
 return db.transaction(()=>{
 authorizeScope(db,actor,input.scope);
 if(input.operation_kind==="CUTOVER")throw Error("MAINTENANCE_INVALID_REQUEST");
 if(actor.type==="WORKER"&&input.operation_kind!=="MANUAL")throw Error("MAINTENANCE_FORBIDDEN");
 if(!id.test(input.reason_code)||(input.reason?.length??0)>500||(!["MANUAL","DEPLOY","CUTOVER"].includes(input.operation_kind))||
 (input.deployment_id!==undefined&&!id.test(input.deployment_id))||
 (input.target_revision!==undefined&&!revision.test(input.target_revision))||(input.previous_revision!==undefined&&!revision.test(input.previous_revision))||
 (input.operation_kind==="DEPLOY"&&(!input.deployment_id||!input.target_revision||!input.previous_revision)))throw Error("MAINTENANCE_INVALID_REQUEST");
 if(input.reason_code===PROJECTION_REASON){
  if(actor.type!=="ADMIN"||input.operation_kind!=="DEPLOY")throw Error("MAINTENANCE_FORBIDDEN");
  projectionIntent({...input,scope_type:input.scope.type,scope_id:input.scope.id});
 }
 if(input.scope.type==="GLOBAL"?count(db,"SELECT COUNT(*) n FROM maintenance_sessions WHERE "+ACTIVE)>0:!!activeSession(db,globalScope)||!!activeSession(db,input.scope))throw Error("MAINTENANCE_SCOPE_CONFLICT");
 if(input.deployment_id&&db.prepare("SELECT 1 FROM maintenance_sessions WHERE deployment_id=?").get(input.deployment_id))throw Error("MAINTENANCE_DEPLOYMENT_CONFLICT");
 return insert(db,actor,input,"DRAINING",now);
 }).immediate();
}
export function getSession(db:Database.Database,idValue:string):Session{
 const s=db.prepare("SELECT * FROM maintenance_sessions WHERE session_id=?").get(idValue) as Session|undefined;
 if(!s)throw Error("MAINTENANCE_SESSION_NOT_FOUND");return s;
}
function scopeOf(s:Session):Scope{return {type:s.scope_type,id:s.scope_id};}
export function visibleSession(db:Database.Database,actor:Principal,idValue:string){
 const s=getSession(db,idValue);
 if(actor.type==="WORKER"&&(s.scope_type!=="GLOBAL"&&s.scope_id!==deviceForWorker(db,actor.id)))throw Error("MAINTENANCE_SESSION_NOT_FOUND");
 return projectSession(s,actor);
}
function projectSession(s:Session|undefined,actor:Principal){
 if(!s)return null;
 const {evidence_json,owner_id,reason,...rest}=s;
 const own=actor.type===s.owner_type&&actor.id===owner_id;
 return {...rest,scope:{type:s.scope_type,id:s.scope_id},owner:actor.type==="ADMIN"||own?{type:s.owner_type,id:owner_id}:null,reason:actor.type==="ADMIN"||own?reason:null,evidence_present:evidence_json!==null};
}
function owned(db:Database.Database,actor:Principal,idValue:string,generation:string,version:number){
 const s=getSession(db,idValue);
 authorizeScope(db,actor,scopeOf(s));
 if(s.owner_type!==actor.type||s.owner_id!==actor.id)throw Error("MAINTENANCE_OWNER_MISMATCH");
 if(s.generation!==generation)throw Error("MAINTENANCE_GENERATION_MISMATCH");
 if(s.state_version!==version)throw Error("MAINTENANCE_STATE_VERSION_MISMATCH");
 if(terminal(s.state))throw Error("MAINTENANCE_INVALID_TRANSITION");
 return s;
}
export function scanStaleMaintenance(db:Database.Database,now=Date.now()){
 return db.transaction(()=>{
  const stale=db.prepare("SELECT * FROM maintenance_sessions WHERE "+ACTIVE+" AND state<>'RECOVERY_REQUIRED' AND (heartbeat_at_ms<=? OR deadline_at_ms<=?)").all(now-120_000,now) as Session[];
  for(const s of stale){
   db.prepare("UPDATE maintenance_sessions SET state='RECOVERY_REQUIRED',state_version=state_version+1,updated_at_ms=?,last_error_code=? WHERE session_id=?").run(now,now>=s.deadline_at_ms?"DEADLINE_EXPIRED":"OWNER_HEARTBEAT_EXPIRED",s.session_id);
   audit(db,ADMIN,getSession(db,s.session_id),"STALE_OWNER",now,s.state);
  }
  return stale.length;
 }).immediate();
}
export function takeoverMaintenance(db:Database.Database,actor:Principal,sessionId:string,input:Takeover,now=Date.now()){
 if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
 return db.transaction(()=>{
  const s=getSession(db,sessionId);
  if(s.generation!==input.generation)throw Error("MAINTENANCE_GENERATION_MISMATCH");
  if(s.state_version!==input.expected_state_version)throw Error("MAINTENANCE_STATE_VERSION_MISMATCH");
  if(terminal(s.state)||s.state!=="RECOVERY_REQUIRED"&&now-s.heartbeat_at_ms<120_000&&now<s.deadline_at_ms)throw Error("MAINTENANCE_RECOVERY_REQUIRED");
  if(!input.reason.trim()||input.reason.length>500||input.evidence.kind!=="RECOVERY_PROOF")throw Error("MAINTENANCE_INVALID_REQUEST");
  recoveryBinding(s,input.evidence,now);
  if(s.reason_code===PROJECTION_REASON){
   if(input.evidence.disposition!=="ROLLBACK"&&input.evidence.disposition!=="CANCEL_UNSTARTED")throw Error("MAINTENANCE_PROJECTION_RECOVERY_RESTRICTED");
   if(input.evidence.disposition==="CANCEL_UNSTARTED"&&(s.evidence_json!==null||input.evidence.no_side_effects!==true))throw Error("MAINTENANCE_PROJECTION_RECOVERY_RESTRICTED");
   if(input.evidence.projection_interrupted!==undefined){
    if(input.evidence.disposition!=="ROLLBACK"||input.evidence.projection_config!==undefined||input.evidence.compatible_previous!==true||input.evidence.backup_verified!==true||input.evidence.observed_revision!==s.previous_revision||!drainCounts(db,scopeOf(s),now).drained)throw Error("MAINTENANCE_PROJECTION_RECOVERY_RESTRICTED");
    verifyInterruptedProjection(s,input.evidence.projection_interrupted);
   }else verifyProjectionProof(s,input.evidence.projection_config,input.evidence.disposition==="CANCEL_UNSTARTED"?projectionExpectedMode(s,"previous"):"EITHER");
  }
  const generation=randomUUID();
  db.prepare("UPDATE maintenance_sessions SET owner_type='ADMIN',owner_id=?,generation=?,state='RECOVERY_REQUIRED',state_version=state_version+1,updated_at_ms=?,heartbeat_at_ms=?,deadline_at_ms=?,last_error_code='ADMIN_TAKEOVER' WHERE session_id=?").run(actor.id,generation,now,now,now+1_800_000,s.session_id);
  const result=getSession(db,sessionId);
  audit(db,actor,result,"TAKEOVER",now,s.state);
  db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,?)").run(randomUUID(),"system","MAINTENANCE_V2_TAKEOVER_EVIDENCE",JSON.stringify({session_id:sessionId,old_generation:s.generation,new_generation:generation,reason:input.reason,evidence:input.evidence}),now);
  return result;
 }).immediate();
}
function verifyCutover(db:Database.Database,s:Session,e:CutoverProof,now:number){
 recoveryBinding(s,e,now);
 const migration=JSON.parse(s.evidence_json??"null"),legacy=migration?.legacy;
 if(s.operation_kind!=="CUTOVER"||s.scope_type!=="GLOBAL"||!legacy||legacy.enabled!==1||legacy.generation!==e.legacy_generation||!id.test(e.deployment_id)||!revision.test(e.target_revision)||!revision.test(e.previous_revision)||e.target_revision===e.previous_revision||e.backup_verified!==true||e.schema!==4||e.protocol!==2||e.health_ready!==true||e.round_trip!==true||e.mounts_verified!==true||e.unrelated_services_verified!==true)throw Error("MAINTENANCE_CUTOVER_EVIDENCE_MISMATCH");
 const registered=(db.prepare("SELECT DISTINCT device_id FROM coordinator_workers WHERE revoked_at_ms IS NULL ORDER BY device_id").all() as {device_id:string}[]).map(x=>x.device_id);
 const expected=[...new Set<string>([...(Array.isArray(migration.devices)?migration.devices:registered),...registered])].sort();
 const observed=e.devices.map(x=>x.device_id).sort();
 if(expected.length!==observed.length||expected.some((x,i)=>x!==observed[i])||e.devices.some(d=>d.old_process_stopped!==true||d.status==="VERIFIED"&&(!registered.includes(d.device_id)||!d.target_revision||!revision.test(d.target_revision)||d.observed_revision!==d.target_revision||d.protocol!==2||d.round_trip!==true)||d.status==="DEFERRED"&&!d.reason?.trim()))throw Error("MAINTENANCE_CUTOVER_DEVICE_EVIDENCE_REQUIRED");
 // Explicitly deferred devices must have every existing registration revoked before release.
 if(e.devices.some(d=>d.status==="DEFERRED"&&registered.includes(d.device_id)))throw Error("MAINTENANCE_CUTOVER_DEFERRED_DEVICE_MUST_REVOKE");
}
export function maintenanceHeartbeat(db:Database.Database,actor:Principal,idValue:string,generation:string,version:number,now=Date.now()){
 return db.transaction(()=>{
 const s=owned(db,actor,idValue,generation,version);
 if(s.state==="RECOVERY_REQUIRED"||now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms)throw Error("MAINTENANCE_RECOVERY_REQUIRED");
 db.prepare("UPDATE maintenance_sessions SET heartbeat_at_ms=?,updated_at_ms=? WHERE session_id=?").run(now,now,idValue);
 return getSession(db,idValue);
 }).immediate();
}
export function transitionMaintenance(db:Database.Database,actor:Principal,idValue:string,input:Transition,now=Date.now()){
 return db.transaction(()=>{
 const s=owned(db,actor,idValue,input.generation,input.expected_state_version);
 if(!["request-recovery","recover","begin-rollback"].includes(input.action)&&(s.state==="RECOVERY_REQUIRED"||now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms))throw Error("MAINTENANCE_RECOVERY_REQUIRED");
 const leases=drainCounts(db,scopeOf(s),now);let next:State;let renewedDeadline=false;
 switch(input.action){
 case "observe-drain":
  if(s.state!=="DRAINING")throw Error("MAINTENANCE_INVALID_TRANSITION");
  if(!leases.drained)throw Error("MAINTENANCE_NOT_DRAINED");next="DRAINED";break;
 case "complete":
  if(!leases.drained)throw Error("MAINTENANCE_NOT_DRAINED");
  if(s.operation_kind==="MANUAL"){
   if(s.state!=="DRAINED")throw Error("MAINTENANCE_INVALID_TRANSITION");
   if(input.evidence?.kind!=="NO_SIDE_EFFECTS")throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
  }else{
   if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
   if(s.operation_kind!=="DEPLOY"||s.state!=="VERIFYING"||!s.evidence_json)throw Error("MAINTENANCE_EVIDENCE_UNAVAILABLE");
   if(input.evidence!==undefined)throw Error("MAINTENANCE_INVALID_REQUEST");
   const saved=JSON.parse(s.evidence_json) as NativeReceipt;
   verifyNativeReceipt(s,saved,saved.phase==="ROLLBACK_VERIFIED"?"ROLLBACK_VERIFIED":"VERIFIED",now);
   if(saved.phase==="ROLLBACK_VERIFIED"){next="ROLLED_BACK";break;}
  }
  next="COMPLETED";break;
 case "cancel":
  if(!["DRAINING","DRAINED"].includes(s.state))throw Error("MAINTENANCE_INVALID_TRANSITION");
  if(s.operation_kind!=="MANUAL")throw Error("MAINTENANCE_EVIDENCE_UNAVAILABLE");
  if(input.evidence?.kind!=="NO_SIDE_EFFECTS")throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
  next="CANCELLED";break;
 case "request-recovery": if(s.state==="RECOVERY_REQUIRED"||input.evidence!==undefined)throw Error("MAINTENANCE_INVALID_TRANSITION");next="RECOVERY_REQUIRED";break;
 case "begin-deploy":
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  if(s.operation_kind!=="DEPLOY"||s.state!=="DRAINED")throw Error("MAINTENANCE_INVALID_TRANSITION");
  if(!leases.drained)throw Error("MAINTENANCE_NOT_DRAINED");
  verifyNativeReceipt(s,input.evidence,"INTENT",now);next="DEPLOYING";break;
 case "verify-deploy":
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  if(s.operation_kind!=="DEPLOY"||!["DEPLOYING","ROLLING_BACK"].includes(s.state))throw Error("MAINTENANCE_INVALID_TRANSITION");
  if(!leases.drained)throw Error("MAINTENANCE_NOT_DRAINED");
  verifyNativeReceipt(s,input.evidence,s.state==="ROLLING_BACK"?"ROLLBACK_VERIFIED":"VERIFIED",now);next="VERIFYING";break;
 case "begin-rollback":{
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  if(s.state==="RECOVERY_REQUIRED"&&(s.last_error_code!=="ADMIN_TAKEOVER"||now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms)||s.state!=="RECOVERY_REQUIRED"&&(now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms))throw Error("MAINTENANCE_TAKEOVER_REQUIRED");
  if(s.operation_kind!=="DEPLOY"||!["DEPLOYING","VERIFYING","RECOVERY_REQUIRED"].includes(s.state)||!leases.drained)throw Error("MAINTENANCE_INVALID_TRANSITION");
  const e=input.evidence;
  if(e?.kind!=="RECOVERY_PROOF"||e.disposition!=="ROLLBACK"||e.compatible_previous!==true||e.backup_verified!==true||![s.previous_revision,s.target_revision].includes(e.observed_revision??null))throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
  recoveryBinding(s,e,now);
  if(s.reason_code===PROJECTION_REASON){
   if(e.projection_interrupted!==undefined){
    if(e.projection_config!==undefined)throw Error("MAINTENANCE_PROJECTION_RECOVERY_RESTRICTED");
    verifyInterruptedProjection(s,e.projection_interrupted);
   }else verifyProjectionProof(s,e.projection_config,"EITHER");
  }
  next="ROLLING_BACK";renewedDeadline=true;break;
 }
 case "recover":{
  if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
  if(s.state!=="RECOVERY_REQUIRED")throw Error("MAINTENANCE_INVALID_TRANSITION");
  if(s.last_error_code!=="ADMIN_TAKEOVER"||now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms)throw Error("MAINTENANCE_TAKEOVER_REQUIRED");
  const e=input.evidence;
  if(s.reason_code===PROJECTION_REASON){
   if(e?.kind!=="RECOVERY_PROOF"||e.disposition!=="CANCEL_UNSTARTED"||e.projection_interrupted!==undefined||e.no_side_effects!==true||s.evidence_json!==null)throw Error("MAINTENANCE_PROJECTION_RECOVERY_RESTRICTED");
   verifyProjectionProof(s,e.projection_config,projectionExpectedMode(s,"previous"));
  }
  if(e?.kind==="CUTOVER_PROOF"){
   if(!leases.drained)throw Error("MAINTENANCE_NOT_DRAINED");
   verifyCutover(db,s,e,now);
   db.prepare("UPDATE maintenance_sessions SET deployment_id=?,target_revision=?,previous_revision=? WHERE session_id=?").run(e.deployment_id,e.target_revision,e.previous_revision,s.session_id);
   next="COMPLETED";break;
  }
  if(e?.kind!=="RECOVERY_PROOF"||s.operation_kind==="CUTOVER")throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
  recoveryBinding(s,e,now);
  if(e.disposition==="RESUME_DRAIN"&&(s.operation_kind==="MANUAL"||e.no_side_effects===true&&e.observed_revision===s.previous_revision)){next="DRAINING";}
  else if(e.disposition==="CANCEL_UNSTARTED"&&e.no_side_effects===true&&(s.operation_kind==="MANUAL"||e.observed_revision===s.previous_revision)){next="CANCELLED";}
  else if(s.operation_kind==="DEPLOY"&&leases.drained&&e.disposition==="RESUME_DEPLOY"&&e.observed_revision===s.previous_revision&&e.no_side_effects===true){next="DRAINED";}
  else if(s.operation_kind==="DEPLOY"&&leases.drained&&e.disposition==="VERIFY_TARGET"&&e.observed_revision===s.target_revision){next="DEPLOYING";}
  else throw Error("MAINTENANCE_EVIDENCE_MISMATCH");
  renewedDeadline=!terminal(next);break;
 }
 default:throw Error("MAINTENANCE_INVALID_TRANSITION");
 }
 db.prepare("UPDATE maintenance_sessions SET state=?,state_version=state_version+1,updated_at_ms=?,heartbeat_at_ms=?,terminal_at_ms=?,evidence_json=COALESCE(?,evidence_json),last_error_code=? WHERE session_id=?")
 .run(next,now,now,terminal(next)?now:null,input.evidence?JSON.stringify(input.evidence):null,next==="RECOVERY_REQUIRED"?"OWNER_REQUESTED_RECOVERY":null,idValue);
 if(renewedDeadline)db.prepare("UPDATE maintenance_sessions SET deadline_at_ms=? WHERE session_id=?").run(now+1_800_000,idValue);
 const updated=getSession(db,idValue);audit(db,actor,updated,input.action.toUpperCase().replaceAll("-","_"),now,s.state);
 if(input.evidence?.kind==="RECOVERY_PROOF"||input.evidence?.kind==="CUTOVER_PROOF")db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,?)").run(randomUUID(),"system","MAINTENANCE_V2_RECOVERY_EVIDENCE",JSON.stringify({session_id:idValue,generation:s.generation,action:input.action,evidence:input.evidence}),now);
 return updated;
 }).immediate();
}
export function maintenanceStatus(db:Database.Database,actor:Principal,now=Date.now()){
 return db.transaction(()=>{
 const global=activeSession(db,globalScope),device=actor.type==="WORKER"?deviceForWorker(db,actor.id):undefined;
 const devices=device?[device]:(db.prepare("SELECT DISTINCT device_id FROM coordinator_workers WHERE revoked_at_ms IS NULL ORDER BY device_id").all() as {device_id:string}[]).map(x=>x.device_id);
 const workers=devices.map(device_id=>{const scope:Scope={type:"WORKER",id:device_id},local=activeSession(db,scope),effective=global??local;return {device_id,active_session:projectSession(local,actor),effective_admission:effective?"BLOCKED":"OPEN",blockers:effective?[{code:"COORDINATOR_MAINTENANCE_DRAINING",session_id:effective.session_id,scope:{type:effective.scope_type,id:effective.scope_id}}]:[],leases:drainCounts(db,scope,now)};});
 const publisherScope:Scope={type:"PUBLISHER",id:"PUBLISHER"},publisher=activeSession(db,publisherScope);
 return {maintenance_protocol:MAINTENANCE_PROTOCOL,authority:"vps-coordinator",evaluated_at_ms:now,global:{active_session:projectSession(global,actor),admission:global?"BLOCKED":"OPEN"},publisher:{active_session:projectSession(publisher,actor),admission:global||publisher?"BLOCKED":"OPEN",leases:drainCounts(db,publisherScope,now)},workers,central_leases:drainCounts(db,globalScope,now),host_observations:{deployment_lock:"UNKNOWN",observed_at_ms:null},required_worker_protocol:MAINTENANCE_PROTOCOL};
 })();
}
// Read-only compatibility projection for internal callers; never a second authority.
export function globalMaintenanceProjection(db:Database.Database,now=Date.now()){
 const s=activeSession(db,globalScope),c=drainCounts(db,globalScope,now);
 return {enabled:!!s,generation:s?.generation??"none",updated_at_ms:s?.updated_at_ms??0,running_count:c.live_count,running_job_count:c.live_jobs,expired_job_count:c.expired_jobs,publishing_count:c.live_publisher,discovery_sweep_count:c.live_discovery,unresolved_publisher:c.unresolved_publisher,drained:!!s&&c.drained};
}
