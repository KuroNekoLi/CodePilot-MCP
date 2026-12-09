import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {APPROVED_REF,approvedRevision,readAutoConfig,readAutoPin,saveAutoPin,assertNoRecovery,releaseRoot} from './runtime-auto-update.mjs';
const old='a'.repeat(40),next='b'.repeat(40);
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'runtime-auto-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
test('approval parser accepts exact release ref only, not main or ambiguous responses',()=>{
 assert.equal(approvedRevision(next+'\t'+APPROVED_REF+'\n'),next);
 for(const value of ['',next+'\trefs/heads/main',next+'\t'+APPROVED_REF+'\n'+old+'\t'+APPROVED_REF,'abc\t'+APPROVED_REF])assert.throws(()=>approvedRevision(value),/NOT_APPROVED/);
});
test('auto mode needs explicit local owner config and rejects arbitrary fields',t=>{
 const dir=fixture(t),file=join(dir,'automatic-runtime-update.json');
 assert.throws(()=>readAutoConfig(dir),/NOT_PROVISIONED/);
 const cfg={schema:1,enabled:true,ssh_target:'ubuntu@example.test',ssh_identity:join(dir,'identity')};
 writeFileSync(file,JSON.stringify({...cfg,enabled:false}),{mode:0o600});
 assert.throws(()=>readAutoConfig(dir),/NOT_PROVISIONED/);
 writeFileSync(file,JSON.stringify({...cfg,command:'arbitrary'}));
 assert.throws(()=>readAutoConfig(dir),/NOT_PROVISIONED/);
 writeFileSync(file,JSON.stringify(cfg));assert.deepEqual(readAutoConfig(dir),cfg);
});
test('verified pin advances only from expected previous revision',t=>{
 const dir=fixture(t);
 saveAutoPin(dir,old,next);
 assert.equal(readAutoPin(dir).commit,next);
 assert.throws(()=>saveAutoPin(dir,old,'c'.repeat(40)),/PIN_MISMATCH/);
 assert.equal(readAutoPin(dir).commit,next);
});
test('host lock or unresolved journal blocks the independent updater',t=>{
 const dir=fixture(t);
 assert.doesNotThrow(()=>assertNoRecovery(dir));
 const lock=join(dir,'release-cutover.lock');mkdirSync(lock);
 assert.throws(()=>assertNoRecovery(dir),/HOST_LOCK_HELD/);rmSync(lock,{recursive:true});
 const journal=join(dir,'maintenance-deployment-v2.json');
 writeFileSync(journal,JSON.stringify({state:'RECOVERY_REQUIRED'}));
 assert.throws(()=>assertNoRecovery(dir),/RECOVERY_REQUIRED/);
 writeFileSync(journal,JSON.stringify({state:'COMPLETED'}));assert.doesNotThrow(()=>assertNoRecovery(dir));
 writeFileSync(join(dir,'cutover-worker-v2.json'),JSON.stringify({state:'INSTALLING'}));
 assert.throws(()=>assertNoRecovery(dir),/RECOVERY_REQUIRED/);
});

import {MAC_LABEL,WINDOWS_TASK,macSchedule,windowsSchedule} from './runtime-auto-update-install.mjs';
test('macOS LaunchAgent uses an independent label and one minute interval',t=>{
 const dir=fixture(t),node=join(dir,'node'),script=join(dir,'runtime & updater.mjs');
 const plan=macSchedule(node,script,dir);
 assert.match(plan,/StartInterval<\/key><integer>60/);
 assert.match(plan,/com\.codepilot\.runtime-auto-v2/);
 assert.match(plan,/runtime &amp; updater/);
 assert.throws(()=>macSchedule('relative-node',script,dir),/PATH_INVALID/);
});
test('Windows task runs as current interactive user, never elevated, with no overlapping update',t=>{
 const dir=fixture(t),node=join(dir,'node.exe'),script=join(dir,'runtime updater.mjs');
 const host=join(dir,'wscript.exe'),launcher=join(dir,'silent launcher.vbs');
 const plan=windowsSchedule(node,script,'S-1-5-21-1-2-3-1001','2026-12-09T08:00:00.000Z',host,launcher);
 assert.match(plan,/<Interval>PT1M<\/Interval>/);
 assert.match(plan,/<LogonType>InteractiveToken<\/LogonType>/);
 assert.match(plan,/<RunLevel>LeastPrivilege<\/RunLevel>/);
 assert.match(plan,/<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
 assert.match(plan,/wscript\.exe<\/Command>/);
 assert.ok(plan.includes('//B //NoLogo'));
 assert.match(plan,/silent launcher\.vbs/);
 assert.match(plan,/&quot;.*runtime updater\.mjs&quot;/);
 assert.throws(()=>windowsSchedule(node,script,'SYSTEM','2026-12-09T08:00:00.000Z',host,launcher),/IDENTITY_INVALID/);
});

import {ownerAdminRequest} from './worker-native-deployment.mjs';
test('reuse existing immutable platform-specific release directory layout',t=>{
 const home=fixture(t);
 assert.equal(releaseRoot(old,home,'darwin'),join(home,'Library','Application Support','CodePilotMCP','releases',old,'0.1.0/CodePilot_MCP_Mac_Setup'));
 assert.equal(releaseRoot(old,home,'win32'),join(home,'Documents','CodePilot-Releases',old.slice(0,7),'0.1.0/CodePilot_MCP_Mac_Setup'));
 assert.throws(()=>releaseRoot('main',home,'darwin'),/PATH_INVALID/);
});
test('macOS SSH uses native Keychain with existing strict noninteractive authorization',async t=>{
 const dir=fixture(t),identity=join(dir,'fixture-key'),env={CODEPILOT_RELEASE_DRAIN_SSH_TARGET:'ubuntu@example.test',CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:identity};
 for(const platform of ['darwin','win32']){
  let called=false;
  const request=ownerAdminRequest(env,(command,args,options)=>{
   called=true;assert.equal(command,platform==='darwin'?'/usr/bin/ssh':'ssh');
   assert.equal(args.includes('UseKeychain=yes'),platform==='darwin');
   for(const item of ['BatchMode=yes','StrictHostKeyChecking=yes','IdentitiesOnly=yes',identity,'/usr/local/sbin/codepilot-coordinator-maintenance-v2'])assert.ok(args.includes(item));
   return {status:0,stdout:JSON.stringify({maintenance_protocol:2}),stderr:''};
  },platform);
  assert.equal((await request({method:'GET',path:'/api/v2/maintenance/status'})).maintenance_protocol,2);
  assert.equal(called,true);
 }
});

import {acquireSupervisorLock,windowsProcessStart} from './runtime-auto-update.mjs';
import {existsSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const startA='638999999999000000',startB='638999999999100000';
function fakeOwner(dir,phase='CHECKING'){
 const lock=join(dir,'automatic-runtime-update.lock');mkdirSync(lock);
 writeFileSync(join(lock,'owner.json'),JSON.stringify({schema:1,id:'11111111-1111-4111-8111-111111111111',pid:101,start:startA,phase}));
 return lock;
}
const options=(oldStart=null)=>({platform:'win32',pid:202,probe:pid=>pid===202?startB:oldStart});
test('Windows recovers only proven dead or reused PID in a safe phase',t=>{
 for(const observed of [null,startB]){
  const dir=fixture(t);fakeOwner(dir);
  const lock=acquireSupervisorLock(dir,options(observed));
  assert.equal(lock.recovered,true);
  assert.equal(JSON.parse(readFileSync(join(dir,'automatic-runtime-update.lock','owner.json'),'utf8')).pid,202);
  lock.release();assert.equal(existsSync(join(dir,'automatic-runtime-update.lock')),false);
  assert.equal(readdirSync(dir).filter(x=>x.includes('.stale.')).length,1);
 }
});
test('live owner, interrupted mutation, legacy lock, recovery journal and reclaim contention fail closed',t=>{
 const live=fixture(t);fakeOwner(live);
 assert.throws(()=>acquireSupervisorLock(live,options(startA)),/ALREADY_ACTIVE/);
 const mutating=fixture(t);fakeOwner(mutating,'MUTATING');
 assert.throws(()=>acquireSupervisorLock(mutating,options()),/INTERRUPTED_MUTATION/);
 const legacy=fixture(t);mkdirSync(join(legacy,'automatic-runtime-update.lock'));
 assert.throws(()=>acquireSupervisorLock(legacy,options()),/OWNER_REVIEW_REQUIRED/);
 const blocked=fixture(t);fakeOwner(blocked);mkdirSync(join(blocked,'windows-update.lock'));
 assert.throws(()=>acquireSupervisorLock(blocked,options()),/HOST_LOCK_HELD/);
 const reclaim=fixture(t);const r=fakeOwner(reclaim);writeFileSync(join(r,'reclaim.json'),'existing');
 assert.throws(()=>acquireSupervisorLock(reclaim,options()),/RECLAIM_REVIEW_REQUIRED/);
 const unknown=fixture(t);fakeOwner(unknown);
 assert.throws(()=>acquireSupervisorLock(unknown,options('unknown')),/OWNER_PROBE_FAILED/);
});
test('Windows lock records phase and preserves interrupted mutation for owner recovery',t=>{
 const dir=fixture(t),path=join(dir,'automatic-runtime-update.lock');
 const lock=acquireSupervisorLock(dir,options());
 lock.markMutating();lock.release();assert.equal(existsSync(path),true);
 assert.equal(JSON.parse(readFileSync(join(path,'owner.json'),'utf8')).phase,'MUTATING');
});
test('finished Windows deployment releases its generation',t=>{
 const dir=fixture(t),lock=acquireSupervisorLock(dir,options());
 lock.markMutating();lock.markFinished();lock.release();
 assert.equal(existsSync(join(dir,'automatic-runtime-update.lock')),false);
});
test('native process identity matches live Windows PID',{skip:process.platform!=='win32'},()=>{
 assert.match(windowsProcessStart(process.pid),/^\d{15,20}$/);
});
test('Windows GUI launcher waits and propagates child exit code',{skip:process.platform!=='win32'},t=>{
 const dir=fixture(t),child=join(dir,'child script.mjs');
 writeFileSync(child,'process.exitCode=7;');
 const launcher=fileURLToPath(new URL('./runtime-auto-update-launcher.vbs',import.meta.url));
 const host=join(process.env.SystemRoot,'System32','wscript.exe');
 const result=spawnSync(host,['//B','//NoLogo',launcher,process.execPath,child],{windowsHide:true,timeout:20000});
 assert.ifError(result.error);assert.equal(result.status,7);
});

import {validateRepairTask,validateLegacyLock} from './runtime-auto-update-install.mjs';
test('repair only accepts exact owner task, least privilege, no overlap, minute interval, and quiescent state',t=>{
 const dir=fixture(t),node=join(dir,'node.exe'),args='"'+join(dir,'runtime-auto-update.mjs')+'"',sid='S-1-5-21-1-2-3-1001';
 const expected={sid,executable:node,args},task={state:'Ready',sid,logon:'Interactive',level:'Limited',multiple:'IgnoreNew',actions:[{Execute:node,Arguments:args}],intervals:['PT1M']};
 assert.doesNotThrow(()=>validateRepairTask(task,expected));
 for(const change of [{sid:'other'},{logon:'Password'},{level:'Highest'},{multiple:'Parallel'},{intervals:['PT5M']},{actions:[{Execute:node,Arguments:'other'}]}])assert.throws(()=>validateRepairTask({...task,...change},expected),/TASK_REVIEW_REQUIRED/);
 assert.throws(()=>validateRepairTask({...task,state:'Running'},expected),/NOT_QUIESCENT/);
 assert.doesNotThrow(()=>validateRepairTask({...task,state:'Disabled'},{...expected,disabled:true}));
});
test('legacy lock is never recoverable without explicit owner flag and empty directory',t=>{
 const dir=fixture(t),lock=join(dir,'automatic-runtime-update.lock');
 assert.equal(validateLegacyLock(dir,false),false);mkdirSync(lock);
 assert.throws(()=>validateLegacyLock(dir,false),/LEGACY_LOCK_REVIEW_REQUIRED/);
 assert.equal(validateLegacyLock(dir,true),true);
 writeFileSync(join(lock,'owner.json'),'{}');
 assert.throws(()=>validateLegacyLock(dir,true),/LEGACY_LOCK_REVIEW_REQUIRED/);
});
