import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCoordinatorDatabase, registerWorkflow, issueWorker, createJobs, claimNextJob } from '../dist/coordinator/store.js';
import { ADMIN, beginMaintenance, effectiveSession, maintenanceStatus, transitionMaintenance } from '../dist/coordinator/maintenance.js';
import { maintenanceRoute } from '../dist/coordinator/maintenance-api.js';
import { validateNativeRequest } from '../dist/coordinator/maintenance-native-admin.js';
import { runOwnedDeployment,journalWriter } from './maintenance-supervisor.mjs';
import { superviseWorkerRelease,assertWorkerDeployment,readWorkerJournal } from './worker-native-deployment.mjs';
const target='a'.repeat(40),previous='b'.repeat(40),flow='test-workflow';
const worker=id=>({type:'WORKER',id});
const scope={type:'WORKER',id:'device-a'};
const publisherScope={type:'PUBLISHER',id:'PUBLISHER'};
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'maintenance-v2-native-')),db=openCoordinatorDatabase(join(root,'db.sqlite'));
 t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
 registerWorkflow(db,{workflow_id:flow,version:'1',stages:[{id:'DISCOVERY'}]});
 for(const [worker_id,device_id] of [['mac','device-a'],['alias','device-a'],['win','device-b']])issueWorker(db,{worker_id,device_id,runtime_id:'runtime',session_id:'session',instance_id:worker_id,platform:worker_id==='win'?'win32':'darwin',capabilities:['workflow.test-workflow']});
 return {root,db,request:async r=>maintenanceRoute(db,ADMIN,r.method,r.path,r.body,r.key).body,readCentral:()=>maintenanceStatus(db,worker('mac'))};
}
const prev=()=>({revision:previous,lock_held:true});
const verified=()=>({revision:target,lock_held:true,health_ready:true,protocol:2,round_trip:true});
test('worker native supervisor scopes admission to device and completes verified deployment',async t=>{
 const f=fixture(t);let pin=false,installed=false;
 createJobs(f.db,flow,[{job_key:'job-a',title:'Job A'},{job_key:'job-b',title:'Job B'}]);
 const s=await superviseWorkerRelease({...f,configDir:f.root,root:f.root,previousRevision:previous,targetRevision:target,observePrevious:prev,
  install:async session=>{
   installed=true;assert.equal(session.state,'DEPLOYING');
   const j=readWorkerJournal(f.root);
   assert.equal(j.session.session_id,session.session_id);
   assertWorkerDeployment(f.readCentral(),session,target);
   assert.throws(()=>claimNextJob(f.db,'alias',flow,30000),/MAINTENANCE_DRAINING/);
   assert.ok(claimNextJob(f.db,'win',flow,30000));
  },observeTarget:verified,savePin:()=>{pin=true;}
 });
 assert.ok(installed&&pin);assert.equal(s.state,'COMPLETED');assert.equal(effectiveSession(f.db,'mac'),undefined);
 const journal=JSON.parse(readFileSync(join(f.root,'maintenance-deployment-v2.json'),'utf8'));
 assert.equal(journal.state,'COMPLETED');assert.equal(JSON.parse(s.evidence_json).observed_revision,target);
 assert.ok(claimNextJob(f.db,'mac',flow,30000));
});
test('publisher native supervisor blocks only publication admission and leaves worker claims open',async t=>{
 const f=fixture(t);let installed=false;
 createJobs(f.db,flow,[{job_key:'worker-during-publisher-deploy',title:'Worker remains available'}]);
 const s=await runOwnedDeployment({...f,scope:publisherScope,targetRevision:target,previousRevision:previous,observePrevious:prev,
  install:async session=>{
   installed=true;assert.equal(session.scope_type,'PUBLISHER');
   const status=f.readCentral();assert.equal(status.publisher.active_session.session_id,session.session_id);
   assert.equal(status.publisher.admission,'BLOCKED');assert.equal(status.global.admission,'OPEN');
   assert.ok(claimNextJob(f.db,'win',flow,30000));
  },verify:verified,writeJournal:journalWriter(f.root)
 });
 assert.ok(installed);assert.equal(s.state,'COMPLETED');
 assert.equal(effectiveSession(f.db,'mac'),undefined);assert.equal(effectiveSession(f.db,'win'),undefined);
 assert.equal(f.readCentral().global.admission,'OPEN');
});
test('failure after native intent retains the central barrier and recovery journal',async t=>{
 const f=fixture(t);
 await assert.rejects(runOwnedDeployment({request:f.request,scope,targetRevision:target,previousRevision:previous,observePrevious:prev,install:()=>{throw Error('TEST_INSTALL_FAILED');},verify:verified,writeJournal:journalWriter(f.root)}),/TEST_INSTALL_FAILED/);
 assert.equal(effectiveSession(f.db,'mac')?.state,'RECOVERY_REQUIRED');assert.equal(effectiveSession(f.db,'win'),undefined);
 const j=JSON.parse(readFileSync(join(f.root,'maintenance-deployment-v2.json'),'utf8'));
 assert.equal(j.state,'RECOVERY_REQUIRED');assert.equal(j.session.state,'RECOVERY_REQUIRED');
 assert.throws(()=>journalWriter(f.root),/RECOVERY_REQUIRED/);
});
test('lost begin response retains request identity and never starts the installer',async t=>{
 const f=fixture(t);let installed=false;
 await assert.rejects(runOwnedDeployment({request:async r=>{const v=await f.request(r);if(r.path.endsWith('/sessions')&&r.method==='POST')throw Error('TEST_RESPONSE_LOST');return v;},scope,targetRevision:target,previousRevision:previous,observePrevious:prev,install:()=>{installed=true;},verify:verified,writeJournal:journalWriter(f.root)}),/TEST_RESPONSE_LOST/);
 const j=JSON.parse(readFileSync(join(f.root,'maintenance-deployment-v2.json'),'utf8'));
 assert.equal(installed,false);assert.equal(j.pending_request.action,'begin');assert.ok(j.pending_request.key);
 assert.equal(effectiveSession(f.db,'mac').deployment_id,j.input.deployment_id);
});
test('global verification requires mount and unrelated-service evidence, as well as matching identity',async t=>{
 const f=fixture(t);
 assert.throws(()=>beginMaintenance(f.db,worker('mac'),{scope,operation_kind:'DEPLOY',reason_code:'TEST',deployment_id:'x',target_revision:target,previous_revision:previous}),/FORBIDDEN/);
 const s=beginMaintenance(f.db,ADMIN,{scope:{type:'GLOBAL',id:'GLOBAL'},operation_kind:'DEPLOY',reason_code:'TEST',deployment_id:'deploy-global',target_revision:target,previous_revision:previous});
 const step=(x,action,evidence)=>transitionMaintenance(f.db,ADMIN,x.session_id,{generation:x.generation,expected_state_version:x.state_version,action,...(evidence?{evidence}:{})});
 const d=step(s,'observe-drain');
 const receipt={kind:'NATIVE_RECEIPT',phase:'INTENT',receipt_id:'intent',session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id,scope_type:'GLOBAL',scope_id:'GLOBAL',target_revision:target,observed_revision:previous,observed_at_ms:Date.now(),lock_held:true};
 assert.throws(()=>step(d,'begin-deploy',{...receipt,observed_revision:target}),/EVIDENCE_MISMATCH/);
 const dep=step(d,'begin-deploy',receipt);
 const proof={...receipt,phase:'VERIFIED',receipt_id:'verified',observed_revision:target,health_ready:true,protocol:2,round_trip:true};
 assert.throws(()=>step(dep,'verify-deploy',proof),/EVIDENCE_MISMATCH/);
 assert.throws(()=>step(dep,'verify-deploy',{...proof,generation:'wrong',mounts_verified:true,unrelated_services_verified:true}),/EVIDENCE_MISMATCH/);
 const v=step(dep,'verify-deploy',{...proof,mounts_verified:true,unrelated_services_verified:true});
 assert.throws(()=>step(v,'complete',{kind:'NO_SIDE_EFFECTS'}),/INVALID_REQUEST/);
 assert.equal(step(v,'complete').state,'COMPLETED');
});
test('fixed native admin transport rejects arbitrary endpoints, methods and fields',()=>{
 assert.equal(validateNativeRequest({method:'GET',path:'/api/v2/maintenance/status'}).method,'GET');
 for(const request of [{method:'GET',path:'https://example.com/'},{method:'POST',path:'/api/v1/admin/workers',key:'x',body:{}},{method:'GET',path:'/api/v2/maintenance/status',extra:1},{method:'GET',path:'/api/v2/maintenance/sessions/00000000-0000-4000-8000-000000000000/heartbeat'}])assert.throws(()=>validateNativeRequest(request),/INVALID_REQUEST/);
});

test('definite scope conflict leaves no new session and allows a later attempt',async t=>{
 const f=fixture(t);
 const existing=beginMaintenance(f.db,ADMIN,{scope,operation_kind:'MANUAL',reason_code:'OTHER'});
 await assert.rejects(runOwnedDeployment({request:f.request,scope,targetRevision:target,previousRevision:previous,observePrevious:prev,install:()=>assert.fail('no install'),verify:verified,writeJournal:journalWriter(f.root)}),/SCOPE_CONFLICT/);
 const j=JSON.parse(readFileSync(join(f.root,'maintenance-deployment-v2.json'),'utf8'));
 assert.equal(j.state,'NOT_STARTED');assert.equal(j.pending_request,null);assert.equal(effectiveSession(f.db,'mac').session_id,existing.session_id);
 assert.doesNotThrow(()=>journalWriter(f.root));
});

import {readWorkerRestartJournal,assertWorkerRestart} from './worker-native-deployment.mjs';
test('same-release restart drains only the worker scope and never changes release pins',async t=>{
 const f=fixture(t);let installed=false;
 createJobs(f.db,flow,[{job_key:'restart-a',title:'Restart A'},{job_key:'restart-b',title:'Restart B'}]);
 const s=await superviseWorkerRelease({...f,configDir:f.root,root:f.root,previousRevision:previous,targetRevision:previous,restart:true,observePrevious:prev,
  install:async session=>{
   installed=true;assert.equal(session.state,'DRAINED');assert.equal(session.operation_kind,'MANUAL');
   const j=readWorkerRestartJournal(f.root);
   assertWorkerRestart(f.readCentral(),j.session,previous);
   assert.throws(()=>assertWorkerRestart(f.readCentral(),j.session,target),/RESTART_UNVERIFIED/);
   assert.throws(()=>claimNextJob(f.db,'alias',flow,30000),/MAINTENANCE_DRAINING/);
   assert.ok(claimNextJob(f.db,'win',flow,30000));
  },observeTarget:()=>({revision:previous,lock_held:true,health_ready:true})
 });
 assert.equal(installed,true);assert.equal(s.state,'COMPLETED');assert.equal(s.target_revision,s.previous_revision);
 assert.equal(effectiveSession(f.db,'mac'),undefined);
});
test('same-release restart failure retains recovery barrier and does not reopen admission',async t=>{
 const f=fixture(t);
 await assert.rejects(superviseWorkerRelease({...f,configDir:f.root,root:f.root,previousRevision:previous,targetRevision:previous,restart:true,observePrevious:prev,
  install:async session=>{assertWorkerRestart(f.readCentral(),session,previous);throw Error('TEST_RESTART_FAILED');},
  observeTarget:()=>({revision:previous,lock_held:true,health_ready:true})
 }),/TEST_RESTART_FAILED/);
 assert.equal(effectiveSession(f.db,'mac').state,'RECOVERY_REQUIRED');
 assert.equal(effectiveSession(f.db,'win'),undefined);
});
test('restart mode rejects different revision or global scope',async t=>{
 const f=fixture(t),base={request:f.request,scope,targetRevision:previous,previousRevision:previous,restart:true,observePrevious:prev,install:()=>assert.fail('no install'),verify:verified,writeJournal:journalWriter(f.root)};
 await assert.rejects(runOwnedDeployment({...base,targetRevision:target}),/ARGUMENTS_INVALID/);
 await assert.rejects(runOwnedDeployment({...base,scope:{type:'GLOBAL',id:'GLOBAL'}}),/ARGUMENTS_INVALID/);
});