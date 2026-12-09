import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {openCoordinatorDatabase,registerWorkflow,issueWorker,createJobs,claimNextJob,hashCanonical} from '../dist/coordinator/store.js';
import {ADMIN,beginMaintenance,effectiveSession,scanStaleMaintenance,takeoverMaintenance,transitionMaintenance,maintenanceStatus} from '../dist/coordinator/maintenance.js';
import {maintenanceRoute} from '../dist/coordinator/maintenance-api.js';
import {superviseWorkerRelease,superviseCutoverWorker,assertCutoverWorker} from './worker-native-deployment.mjs';
const scope={type:'GLOBAL',id:'GLOBAL'},flow='maintenance-race',now=Date.now();
const manual=(scopeOverride=scope)=>({scope:scopeOverride,operation_kind:'MANUAL',reason_code:'FAULT_TEST'});
const sha=x=>createHash('sha256').update(x).digest('hex');
const here=fileURLToPath(import.meta.url);
if(process.argv[2]==='child'){
 const db=openCoordinatorDatabase(process.argv[3]),action=process.argv[4];
 process.send({ready:true});
 process.once('message',()=>{
  try{
   let result;
   if(action==='claim')result=claimNextJob(db,'mac',flow,30000,Date.now());
   else result=beginMaintenance(db,ADMIN,manual(),Date.now());
   process.send({ok:true,result});
  }catch(e){process.send({ok:false,code:e.message});}
  if(action!=='hold'){db.close();process.disconnect();}
 });
}else{
 function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'maintenance-p0-')),path=join(root,'db.sqlite'),db=openCoordinatorDatabase(path);
  t.after(()=>{if(db.open)db.close();rmSync(root,{recursive:true,force:true});});
  registerWorkflow(db,{workflow_id:flow,version:'1',stages:[{id:'DISCOVERY'}]},now);
  for(const [worker_id,device_id] of [['mac','device-a'],['alias','device-a'],['win','device-b']])issueWorker(db,{worker_id,device_id,runtime_id:'runtime',session_id:'session',instance_id:worker_id,platform:worker_id==='win'?'win32':'darwin',capabilities:['workflow.maintenance-race']},now);
  createJobs(db,flow,[{job_key:'job-a',title:'job-a',checkpoint:{saved:true}},{job_key:'job-b',title:'job-b'}],now);
  return {root,path,db};
 }
 async function child(t,path,action){
  const p=fork(here,['child',path,action],{execArgv:[],stdio:['ignore','ignore','pipe','ipc']});
  t.after(()=>{if(p.exitCode===null&&!p.killed)p.kill();});
  const [ready]=await once(p,'message');assert.equal(ready.ready,true);
  return {p,go:()=>{const message=once(p,'message');p.send('go');return message.then(x=>x[0]);}};
 }
 test('P0-03: actual OS processes race begin/claim on independent SQLite connections',async t=>{
  for(let i=0;i<12;i++){
   const f=fixture(t);
   const [a,b]=await Promise.all([child(t,f.path,'begin'),child(t,f.path,'claim')]);
   const [entered,claim]=await Promise.all([a.go(),b.go()]);
   assert.equal(entered.ok,true,JSON.stringify(entered));
   assert.ok(claim.ok&&claim.result?.status==='RUNNING'||!claim.ok&&/MAINTENANCE_DRAINING/.test(claim.code),JSON.stringify(claim));
   assert.equal(effectiveSession(f.db)?.session_id,entered.result.session_id);
   assert.throws(()=>claimNextJob(f.db,'alias',flow,30000,Date.now()),/MAINTENANCE_DRAINING/);
   assert.equal(maintenanceStatus(f.db,ADMIN).central_leases.live_jobs,claim.ok?1:0);
  }
 });
 test('P0-05: simultaneous global begin has exactly one owner',async t=>{
  const f=fixture(t),[a,b]=await Promise.all([child(t,f.path,'begin'),child(t,f.path,'begin')]);
  const results=await Promise.all([a.go(),b.go()]);
  assert.equal(results.filter(x=>x.ok).length,1);
  assert.equal(results.filter(x=>!x.ok&&/SCOPE_CONFLICT/.test(x.code)).length,1);
 });
 test('P0-08: kill a real owner process, reopen database, persist stale state and cancel with proof',async t=>{
  const f=fixture(t),owner=await child(t,f.path,'hold'),r=await owner.go();
  assert.equal(r.ok,true);
  const exit=once(owner.p,'exit');owner.p.kill();await exit;
  f.db.close();
  const db=openCoordinatorDatabase(f.path);
  try{
   const s=effectiveSession(db),later=s.heartbeat_at_ms+120000;
   assert.equal(s.session_id,r.result.session_id);
   assert.equal(scanStaleMaintenance(db,later),1);
   const stale=effectiveSession(db);assert.equal(stale.state,'RECOVERY_REQUIRED');
   const proof=(s,at)=>({kind:'RECOVERY_PROOF',session_id:s.session_id,generation:s.generation,receipt_id:'fixture-proof',observed_at_ms:at,lock_held:true,prior_process_stopped:true,disposition:'CANCEL_UNSTARTED',no_side_effects:true});
   const taken=takeoverMaintenance(db,ADMIN,stale.session_id,{generation:stale.generation,expected_state_version:stale.state_version,reason:'Fixture process terminated',evidence:proof(stale,later)},later);
   assert.equal(transitionMaintenance(db,ADMIN,taken.session_id,{generation:taken.generation,expected_state_version:taken.state_version,action:'recover',evidence:proof(taken,later+1)},later+1).state,'CANCELLED');
  }finally{db.close();}
 });
 test('P0-14: V3 ON and OFF migration preserves job, worker, artifact, quality and publication rows',t=>{
  for(const enabled of [0,1]){
   const f=fixture(t),{db}=f,job=db.prepare('SELECT job_id FROM coordinator_jobs LIMIT 1').get(),bytes=Buffer.from('fixture artifact'),digest=sha(bytes),artifact=join(f.root,'fixture.bin');
   writeFileSync(artifact,bytes);
   db.prepare('INSERT INTO coordinator_artifacts VALUES(?,?,?,?)').run(digest,bytes.length,'fixture.bin',now);
   db.prepare('INSERT INTO coordinator_artifact_refs(sha256,workflow_id,job_id,stage,artifact_type,producer_worker_id,created_at_ms) VALUES(?,?,?,?,?,?,?)').run(digest,flow,job.job_id,'DISCOVERY','fixture','mac',now);
   db.prepare('INSERT INTO coordinator_quality_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('receipt',job.job_id,'DISCOVERY','fixture',digest,digest,'v1','{}','mac',0,now);
   db.prepare('INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,receipt_json,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?)').run('publication',job.job_id,'fixture',digest,'COMPLETED',digest,'{}',now,now);
   const tables=['coordinator_jobs','coordinator_workers','coordinator_artifacts','coordinator_artifact_refs','coordinator_quality_receipts','coordinator_publications'];
   const snapshot=d=>Object.fromEntries(tables.map(table=>[table,hashCanonical(d.prepare('SELECT * FROM '+table+' ORDER BY 1').all())]));
   const before=snapshot(db);
   db.exec('DROP TABLE maintenance_sessions; CREATE TABLE coordinator_maintenance(id INTEGER PRIMARY KEY,enabled INTEGER,generation TEXT,updated_at_ms INTEGER)');
   db.prepare('INSERT INTO coordinator_maintenance VALUES(1,?,?,?)').run(enabled,'legacy-generation',now);
   db.pragma('user_version=3');db.close();
   const migrated=openCoordinatorDatabase(f.path);
   try{
    assert.equal(migrated.pragma('user_version',{simple:true}),4);
    assert.equal(migrated.pragma('integrity_check',{simple:true}),'ok');
    assert.deepEqual(migrated.pragma('foreign_key_check'),[]);
    assert.deepEqual(snapshot(migrated),before);
    assert.equal(sha(readFileSync(artifact)),digest);
    const s=effectiveSession(migrated);assert.equal(s.state,'RECOVERY_REQUIRED');
    assert.equal(JSON.parse(s.evidence_json).legacy.enabled,enabled);
    assert.deepEqual(JSON.parse(s.evidence_json).devices,['device-a','device-b']);
   }finally{migrated.close();}
  }
 });
 test('P0-18: existing host mutex blocks another supervisor without modifying journal',async t=>{
  const f=fixture(t),lock=join(f.root,'release-cutover.lock');
  mkdirSync(lock);let writes=0;
  await assert.rejects(superviseWorkerRelease({configDir:f.root,root:f.root,previousRevision:'a'.repeat(40),targetRevision:'b'.repeat(40),readCentral:()=>maintenanceStatus(f.db,{type:'WORKER',id:'mac'}),observePrevious:()=>{writes++;},install:()=>{writes++;},observeTarget:()=>{writes++;},request:async r=>maintenanceRoute(f.db,ADMIN,r.method,r.path,r.body,r.key).body}),/RELEASE_CUTOVER_LOCKED/);
  assert.equal(writes,0);assert.equal(effectiveSession(f.db),undefined);
 });

test('P0-16: subordinate cutover installer requires matching closed global session and never releases it',async t=>{
 const f=fixture(t);
 f.db.exec("DROP TABLE maintenance_sessions; CREATE TABLE coordinator_maintenance(id INTEGER PRIMARY KEY,enabled INTEGER,generation TEXT,updated_at_ms INTEGER); INSERT INTO coordinator_maintenance VALUES(1,1,'legacy-gen',1)");
 f.db.pragma('user_version=3');f.db.close();
 const db=openCoordinatorDatabase(f.path);
 try{
  const s=effectiveSession(db),target='a'.repeat(40),previous='b'.repeat(40);
  const readCentral=()=>maintenanceStatus(db,{type:'WORKER',id:'mac'}),readAdmin=()=>maintenanceStatus(db,ADMIN);
  let switches=0;
  const input={configDir:f.root,sessionId:s.session_id,generation:s.generation,targetRevision:target,previousRevision:previous,readCentral,readAdmin,observeStopped:()=>true,install:()=>{switches++;assert.throws(()=>claimNextJob(db,'win',flow,30000,Date.now()),/MAINTENANCE_DRAINING/);},observeTarget:()=>({revision:target,health_ready:true})};
  await assert.rejects(superviseCutoverWorker({...input,generation:'wrong'}),/SESSION_UNVERIFIED/);
  await assert.rejects(superviseCutoverWorker({...input,observeStopped:()=>false}),/OLD_PROCESS_NOT_STOPPED/);
  assert.equal(switches,0);
  const proof=await superviseCutoverWorker(input);
  assert.equal(switches,1);assert.equal(proof.device_id,'device-a');assert.equal(proof.observed_revision,target);assert.equal(proof.old_process_stopped,true);
  assert.equal(effectiveSession(db).session_id,s.session_id);
  assert.equal(JSON.parse(readFileSync(join(f.root,'cutover-worker-v2.json'),'utf8')).state,'VERIFIED');
  await assert.rejects(superviseCutoverWorker(input),/JOURNAL_RECONCILE_REQUIRED/);
 }finally{db.close();}
});
test('P0-16: interrupted subordinate cutover keeps global barrier and journal',async t=>{
 const f=fixture(t);f.db.exec("DROP TABLE maintenance_sessions; CREATE TABLE coordinator_maintenance(id INTEGER PRIMARY KEY,enabled INTEGER,generation TEXT,updated_at_ms INTEGER); INSERT INTO coordinator_maintenance VALUES(1,1,'legacy-gen',1)");f.db.pragma('user_version=3');f.db.close();
 const db=openCoordinatorDatabase(f.path);try{
  const s=effectiveSession(db);
  await assert.rejects(superviseCutoverWorker({configDir:f.root,sessionId:s.session_id,generation:s.generation,targetRevision:'a'.repeat(40),previousRevision:'b'.repeat(40),readCentral:()=>maintenanceStatus(db,{type:'WORKER',id:'mac'}),readAdmin:()=>maintenanceStatus(db,ADMIN),observeStopped:()=>true,install:()=>{throw Error('INJECTED_INSTALL_FAILURE');},observeTarget:()=>assert.fail()}),/INJECTED_INSTALL_FAILURE/);
  assert.equal(effectiveSession(db).session_id,s.session_id);
  assert.equal(JSON.parse(readFileSync(join(f.root,'cutover-worker-v2.json'),'utf8')).state,'RECOVERY_REQUIRED');
 }finally{db.close();}
});

}
