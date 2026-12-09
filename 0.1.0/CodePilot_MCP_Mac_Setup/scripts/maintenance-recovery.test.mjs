import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ADMIN,beginMaintenance,effectiveSession,drainCounts,scanStaleMaintenance,takeoverMaintenance,transitionMaintenance,maintenanceHeartbeat} from '../dist/coordinator/maintenance.js';
import {maintenanceRoute} from '../dist/coordinator/maintenance-api.js';
import {nativeAdminRequest} from '../dist/coordinator/maintenance-native-admin.js';
import {openCoordinatorDatabase,registerWorkflow,issueWorker,createJobs,claimNextJob,renewLease,beginBbcDiscoverySweep,finishBbcDiscoverySweep,emergencyMaintenanceRevoke,getJob,revokeWorker,claimPublication} from '../dist/coordinator/store.js';
import {BBC_COORDINATOR_WORKFLOW} from '../dist/coordinator/bbc-client.js';
import {reconcileDeploymentJournal} from './maintenance-reconcile.mjs';
const N=Date.now(),target='a'.repeat(40),previous='b'.repeat(40),scope={type:'GLOBAL',id:'GLOBAL'},worker=id=>({type:'WORKER',id});
const flow='test-workflow',prefix='/api/v2/maintenance';
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'maintenance-recovery-')),path=join(root,'db.sqlite'),db=openCoordinatorDatabase(path);
 t.after(()=>{if(db.open)db.close();rmSync(root,{recursive:true,force:true});});
 registerWorkflow(db,{workflow_id:flow,version:'1',stages:[{id:'DISCOVERY'}]},N);
 registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,N);
 for(const [worker_id,device_id] of [['mac','device-a'],['win','device-b']])issueWorker(db,{worker_id,device_id,runtime_id:'runtime',session_id:'session',instance_id:worker_id,platform:worker_id==='win'?'win32':'darwin',capabilities:['workflow.test-workflow','bbc.pipeline']},N);
 return {db,path,request:async r=>maintenanceRoute(db,ADMIN,r.method,r.path,r.body,r.key,N+1).body};
}
const manual=(scopeOverride=scope)=>({scope:scopeOverride,operation_kind:'MANUAL',reason_code:'TEST'});
const deploy={scope,operation_kind:'DEPLOY',reason_code:'TEST',deployment_id:'deploy-1',target_revision:target,previous_revision:previous};
const step=(db,s,action,evidence,now=N+1)=>transitionMaintenance(db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,action,...(evidence?{evidence}:{})},now);
const proof=(s,disposition='RESUME_DRAIN',now=N+1,extra={})=>({kind:'RECOVERY_PROOF',session_id:s.session_id,generation:s.generation,receipt_id:'proof-1',observed_at_ms:now,lock_held:true,prior_process_stopped:true,disposition,...extra});
const take=(db,s,now=N+1)=>takeoverMaintenance(db,ADMIN,s.session_id,{generation:s.generation,expected_state_version:s.state_version,reason:'Test verified native recovery',evidence:proof(s,'RESUME_DRAIN',now)},now);
const receipt=(s,phase,observed,now=N+1)=>({kind:'NATIVE_RECEIPT',phase,receipt_id:'receipt-1',session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id,scope_type:s.scope_type,scope_id:s.scope_id,target_revision:s.target_revision,observed_revision:observed,observed_at_ms:now,lock_held:true,...(phase==='INTENT'?{}:{health_ready:true,protocol:2,round_trip:true,mounts_verified:true,unrelated_services_verified:true})});
test('stale scan persists recovery; takeover rotates generation and rejects previous owner',t=>{
 const {db}=fixture(t),actor=worker('mac');
 const s=beginMaintenance(db,actor,manual({type:'WORKER',id:'device-a'}),N);
 assert.equal(scanStaleMaintenance(db,N+119999),0);
 assert.equal(scanStaleMaintenance(db,N+120000),1);
 assert.equal(scanStaleMaintenance(db,N+120001),0);
 const stale=effectiveSession(db,'mac');
 assert.equal(stale.state,'RECOVERY_REQUIRED');assert.equal(effectiveSession(db,'win'),undefined);
 assert.throws(()=>takeoverMaintenance(db,actor,s.session_id,{generation:stale.generation,expected_state_version:stale.state_version,reason:'x',evidence:proof(stale,'RESUME_DRAIN',N+120001)},N+120001),/FORBIDDEN/);
 const owned=take(db,stale,N+120002);
 assert.notEqual(owned.generation,s.generation);
 assert.throws(()=>maintenanceHeartbeat(db,ADMIN,s.session_id,s.generation,owned.state_version,N+120003),/GENERATION_MISMATCH/);
 const resumed=step(db,owned,'recover',proof(owned,'RESUME_DRAIN',N+120003),N+120003);
 const d=step(db,resumed,'observe-drain',undefined,N+120004);
 assert.equal(step(db,d,'complete',{kind:'NO_SIDE_EFFECTS'},N+120005).state,'COMPLETED');
});
test('fresh owner cannot be taken over and stale proof never opens admission',t=>{
 const {db}=fixture(t),s=beginMaintenance(db,ADMIN,manual(),N);
 assert.throws(()=>take(db,s),/RECOVERY_REQUIRED/);
 const stale=step(db,s,'request-recovery');
 const owned=take(db,stale,N+2);
 assert.throws(()=>step(db,owned,'recover',proof(owned,'CANCEL_UNSTARTED',N+3),N+3),/EVIDENCE_MISMATCH/);
 assert.throws(()=>step(db,owned,'recover',proof(owned,'CANCEL_UNSTARTED',N+3,{no_side_effects:true}),N+120003),/TAKEOVER_REQUIRED/);
 assert.equal(effectiveSession(db).state,'RECOVERY_REQUIRED');
});
test('verified compatible rollback releases only after previous target readback',t=>{
 const {db}=fixture(t),s=beginMaintenance(db,ADMIN,deploy,N);
 const d=step(db,s,'observe-drain'),dep=step(db,d,'begin-deploy',receipt(d,'INTENT',previous));
 const stale=step(db,dep,'request-recovery'),owned=take(db,stale,N+2);
 const e=proof(owned,'ROLLBACK',N+3,{observed_revision:target,compatible_previous:true,backup_verified:true});
 const rb=step(db,owned,'begin-rollback',e,N+3);
 assert.throws(()=>step(db,rb,'verify-deploy',receipt(rb,'ROLLBACK_VERIFIED',target,N+4),N+4),/EVIDENCE_MISMATCH/);
 const verifying=step(db,rb,'verify-deploy',receipt(rb,'ROLLBACK_VERIFIED',previous,N+4),N+4);
 assert.equal(step(db,verifying,'complete',undefined,N+5).state,'ROLLED_BACK');
 assert.equal(effectiveSession(db),undefined);
});
test('exact job and discovery revocation fences late writes and preserves checkpoints',t=>{
 const {db}=fixture(t);
 createJobs(db,flow,[{job_key:'work',title:'work',checkpoint:{saved:true}}],N);
 const job=claimNextJob(db,'mac',flow,30000,N,'work');
 const sweep=beginBbcDiscoverySweep(db,'mac',1,N);
 const s=beginMaintenance(db,ADMIN,manual({type:'WORKER',id:'device-a'}),N+1);
 const base={session_id:s.session_id,generation:s.generation,expected_state_version:s.state_version,reason:'Test emergency'};
 const resource={kind:'JOB',job_id:job.job_id,worker_id:'mac',fencing_token:job.fencing_token};
 assert.throws(()=>emergencyMaintenanceRevoke(db,worker('mac'),{...base,resource},N+2),/FORBIDDEN/);
 assert.throws(()=>emergencyMaintenanceRevoke(db,ADMIN,{...base,resource:{...resource,worker_id:'win'}},N+2),/FORBIDDEN/);
 assert.equal(emergencyMaintenanceRevoke(db,ADMIN,{...base,resource},N+2).disposition,'RETRYABLE');
 const after=getJob(db,job.job_id);assert.equal(after.fencing_token,job.fencing_token+1);assert.equal(after.checkpoint.saved,true);
 assert.throws(()=>renewLease(db,job.job_id,{worker_id:'mac',fencing_token:job.fencing_token},30000,N+3),/LEASE_LOST/);
 const discovery={kind:'DISCOVERY',sweep_id:sweep.sweep_id,worker_id:'mac',agent_slot:1};
 assert.equal(emergencyMaintenanceRevoke(db,ADMIN,{...base,resource:discovery},N+3).disposition,'DISCOVERY_REVOKED');
 assert.throws(()=>finishBbcDiscoverySweep(db,'mac',1,sweep.sweep_id,true,N+4),/SWEEP_LOST/);
 assert.equal(drainCounts(db,s.scope_type==='WORKER'?{type:'WORKER',id:s.scope_id}:scope,N+4).drained,true);
 assert.equal(effectiveSession(db,'mac').session_id,s.session_id);
});
test('expired publisher blocks drain until explicit external-write reconciliation evidence',t=>{
 const {db}=fixture(t);
 const job=createJobs(db,flow,[{job_key:'pub',title:'pub'}],N).jobs[0];
 db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,publication_generation,execution_attempt,publisher_owner,publisher_lease_until_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run('pub-1',job.job_id,'test-key','a'.repeat(64),'PUBLISHING','b'.repeat(64),1,2,'publisher-1',N-1,N-2,N-2);
 const s=beginMaintenance(db,ADMIN,manual(),N);
 assert.equal(drainCounts(db,scope,N+1).unresolved_publisher,1);
 assert.throws(()=>step(db,s,'observe-drain'),/NOT_DRAINED/);
 const base={session_id:s.session_id,generation:s.generation,expected_state_version:s.state_version,reason:'External publisher reconciliation'};
 const resource={kind:'PUBLISHER',publication_id:'pub-1',owner:'publisher-1',publication_generation:1,execution_attempt:2,prior_process_stopped:true,external_write_quiescent:true,readback_sha256:'c'.repeat(64),observed_at_ms:N+1};
 assert.throws(()=>emergencyMaintenanceRevoke(db,ADMIN,{...base,resource:{...resource,external_write_quiescent:false}},N+2),/EVIDENCE_REQUIRED/);
 assert.throws(()=>emergencyMaintenanceRevoke(db,ADMIN,{...base,resource:{...resource,execution_attempt:1}},N+2),/LEASE_STALE/);
 assert.equal(emergencyMaintenanceRevoke(db,ADMIN,{...base,resource},N+2).disposition,'RECONCILE_REQUIRED');
 assert.equal(claimPublication(db,'another',N+3),null);
 assert.equal(drainCounts(db,scope,N+3).drained,true);
 assert.equal(db.prepare('SELECT state FROM coordinator_publications WHERE publication_id=?').get('pub-1').state,'RECONCILE_REQUIRED');
});
test('migrated cutover requires full inventory and explicit deferral with revoked registration',t=>{
 const f=fixture(t);
 f.db.exec("DROP TABLE maintenance_sessions; CREATE TABLE coordinator_maintenance(id INTEGER PRIMARY KEY,enabled INTEGER,generation TEXT,updated_at_ms INTEGER); INSERT INTO coordinator_maintenance VALUES(1,1,'legacy-gen',1)");
 f.db.pragma('user_version=3');f.db.close();
 const db=openCoordinatorDatabase(f.path);try{
 const now=Date.now(),s=effectiveSession(db),owned=take(db,s,now);
 const base={kind:'CUTOVER_PROOF',session_id:s.session_id,generation:owned.generation,receipt_id:'cutover-receipt',observed_at_ms:now,lock_held:true,prior_process_stopped:true,legacy_generation:'legacy-gen',deployment_id:'cutover-1',target_revision:target,previous_revision:previous,backup_verified:true,schema:4,protocol:2,health_ready:true,round_trip:true,mounts_verified:true,unrelated_services_verified:true};
 const verified={device_id:'device-a',status:'VERIFIED',target_revision:target,observed_revision:target,protocol:2,round_trip:true,old_process_stopped:true};
 const deferred={device_id:'device-b',status:'DEFERRED',old_process_stopped:true,reason:'offline and old registration revoked'};
 assert.throws(()=>step(db,owned,'recover',{...base,devices:[verified]},now),/DEVICE_EVIDENCE_REQUIRED/);
 assert.throws(()=>step(db,owned,'recover',{...base,devices:[verified,deferred]},now),/MUST_REVOKE/);
 revokeWorker(db,'win',now);
 assert.equal(step(db,owned,'recover',{...base,devices:[verified,deferred]},now).state,'COMPLETED');
 assert.equal(effectiveSession(db),undefined);
 }finally{db.close();}
});
test('journal reconciliation reads committed begin without replay or mutation',async t=>{
 const {db,request}=fixture(t);
 const created=await request({method:'POST',path:prefix+'/sessions',key:'lost-begin',body:deploy});
 const journal={schema_version:2,input:deploy,session:null,pending_request:{action:'begin',key:'lost-begin'}};
 const result=await reconcileDeploymentJournal(journal,r=>{assert.equal(r.method,'GET');return request(r);});
 assert.equal(result.operation,'COMMITTED');assert.equal(result.session_id,created.session_id);assert.equal(result.mutation_performed,false);
 await assert.rejects(reconcileDeploymentJournal({...journal,input:{...deploy,target_revision:'c'.repeat(40)}},request),/OPERATION_MISMATCH/);
 assert.throws(()=>maintenanceRoute(db,worker('mac'),'GET',prefix+'/operations/lost-begin',undefined,undefined,N+1),/FORBIDDEN/);
});
test('native admin transport uses exact URL and preserves structured HTTP error',async()=>{
 const request={method:'GET',path:prefix+'/status'};
 await assert.rejects(nativeAdminRequest(request,'synthetic-fixture',async(url)=>{
  assert.equal(String(url),'http://127.0.0.1:8090'+prefix+'/status');
  return new Response(JSON.stringify({error:{code:'MAINTENANCE_SCOPE_CONFLICT'}}),{status:409});
 }),/MAINTENANCE_SCOPE_CONFLICT/);
});

test('lost completion response is resolved by read-only operation lookup, not a second unlock',async t=>{
 const {db,request}=fixture(t);
 const s=await request({method:'POST',path:prefix+'/sessions',key:'begin-complete',body:deploy});
 const d=step(db,s,'observe-drain'),dep=step(db,d,'begin-deploy',receipt(d,'INTENT',previous));
 const v=step(db,dep,'verify-deploy',receipt(dep,'VERIFIED',target));
 const body={generation:v.generation,expected_state_version:v.state_version,action:'complete'};
 await request({method:'POST',path:prefix+'/sessions/'+v.session_id+'/transition',key:'lost-complete',body});
 const result=await reconcileDeploymentJournal({schema_version:2,input:deploy,session:v,pending_request:{action:'complete',key:'lost-complete'}},r=>{assert.equal(r.method,'GET');return request(r);});
 assert.equal(result.operation,'COMMITTED');assert.equal(result.state,'COMPLETED');assert.equal(result.mutation_performed,false);
 assert.equal(effectiveSession(db),undefined);
});
test('offline inspection reports unknown admission and never changes maintenance state',t=>{
 const {db,path}=fixture(t);
 const s=beginMaintenance(db,ADMIN,manual(),N);
 const before=db.prepare('SELECT * FROM maintenance_sessions').all();
 const script=fileURLToPath(new URL('./maintenance-offline-inspect.py',import.meta.url));
 const python=process.platform==='win32'?'python.exe':'python3';
 const r=spawnSync(python,['-B',script,'--database',path],{encoding:'utf8',timeout:10000});
 assert.equal(r.status,0,r.stderr);const info=JSON.parse(r.stdout);
 assert.equal(info.admission,'UNKNOWN');assert.equal(info.mutation_performed,false);
 assert.equal(info.sessions[0].session_id,s.session_id);
 assert.deepEqual(db.prepare('SELECT * FROM maintenance_sessions').all(),before);
});
