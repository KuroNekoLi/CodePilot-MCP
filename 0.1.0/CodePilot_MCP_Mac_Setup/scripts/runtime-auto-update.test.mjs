import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,readFileSync,realpathSync,symlinkSync} from 'node:fs';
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
 assert.match(plan,/<LogonTrigger><Enabled>true<\/Enabled><UserId>S-1-5-21-1-2-3-1001<\/UserId><\/LogonTrigger>/);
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

import {recoverWindowsRuntime} from './runtime-auto-update.mjs';
test('Windows startup only reconnects an explicitly stopped pinned runtime',t=>{
 const dir=fixture(t),root=join(dir,'release'),revision=old;
 const target='"'+process.execPath.replace(/\\/g,'/')+'" "'+join(root,'scripts','codepilot.mjs').replace(/\\/g,'/')+'" start';
 const identity={alias:'fixture',tunnelId:'fixture-tunnel'};
 const healthy={process_running:true,ready:true,healthy:true,alias:identity.alias,tunnel_id:identity.tunnelId,process:{target_kind:'command',target_value:target}};
 let status=healthy,starts=0;
 const opts={dir,root,revision,identity,readPin:()=>({commit:revision,release:revision.slice(0,7)}),readStatus:()=>status,start:()=>{starts++;status=healthy;}};
 assert.equal(recoverWindowsRuntime(opts),false);assert.equal(starts,0);
 status={process_running:false};assert.equal(recoverWindowsRuntime(opts),true);assert.equal(starts,1);
 status={...healthy,healthy:false};assert.throws(()=>recoverWindowsRuntime(opts),/OWNED_RUNTIME_UNHEALTHY/);
 status={...healthy,process:{target_kind:'command',target_value:'other'}};assert.throws(()=>recoverWindowsRuntime(opts),/RUNNING_TARGET_REVIEW_REQUIRED/);
 status={};assert.throws(()=>recoverWindowsRuntime(opts),/RUNNING_TARGET_REVIEW_REQUIRED/);
 status={...healthy,tunnel_id:'other'};assert.throws(()=>recoverWindowsRuntime(opts),/RUNNING_TARGET_REVIEW_REQUIRED/);
 status={process_running:false,alias:'other'};assert.throws(()=>recoverWindowsRuntime(opts),/RUNNING_TARGET_REVIEW_REQUIRED/);
 assert.throws(()=>recoverWindowsRuntime({...opts,identity:{}}),/IDENTITY_INVALID/);
 status={process_running:false};assert.throws(()=>recoverWindowsRuntime({...opts,readPin:()=>({commit:next,release:next.slice(0,7)})}),/PIN_MISMATCH/);
 mkdirSync(join(dir,'release-cutover.lock'));assert.throws(()=>recoverWindowsRuntime(opts),/HOST_LOCK_HELD/);
 assert.equal(starts,1);
});
test('Windows startup requires verified healthy readback after reconnect',t=>{
 const dir=fixture(t);
 assert.throws(()=>recoverWindowsRuntime({dir,root:dir,revision:old,identity:{alias:'fixture',tunnelId:'fixture-tunnel'},readPin:()=>({commit:old,release:old.slice(0,7)}),readStatus:()=>({process_running:false}),start:()=>{}}),/HEALTH_UNVERIFIED/);
});

import {windowsCycleDecision} from './runtime-auto-update.mjs';
test('local-first recovery precedes remote approval even when GitHub is unavailable',()=>{
 const calls=[];
 const decision=windowsCycleDecision({previous:old,recover:()=>{calls.push('local');return true;},fetchApproved:()=>{calls.push('remote');throw Error('AUTO_UPDATE_COMMAND_FAILED_git');}});
 assert.deepEqual(calls,['local','remote']);
 assert.deepEqual(decision,{result:{state:'RUNTIME_RECOVERED_UPDATE_DEFERRED',revision:old,code:'APPROVAL_LOOKUP_UNAVAILABLE'}});
});
test('healthy local runtime stays available when remote lookup fails',()=>{
 assert.deepEqual(windowsCycleDecision({previous:old,recover:()=>false,fetchApproved:()=>{throw Error('AUTO_UPDATE_COMMAND_FAILED_git');}}),{result:{state:'UPDATE_CHECK_DEFERRED',revision:old,code:'APPROVAL_LOOKUP_UNAVAILABLE'}});
});
test('recover first, then hand an approved new revision to the next cycle',()=>{
 const result=windowsCycleDecision({previous:old,recover:()=>true,fetchApproved:()=>next});
 assert.deepEqual(result,{result:{state:'RUNTIME_RECOVERED_UPDATE_PENDING',revision:old,target_revision:next}});
 assert.deepEqual(windowsCycleDecision({previous:old,recover:()=>false,fetchApproved:()=>next}),{target:next});
 assert.equal(windowsCycleDecision({previous:old,recover:()=>true,fetchApproved:()=>old}).result.state,'RUNTIME_RECOVERED');
});
test('invalid approval and blocked local state never trigger deployment',()=>{
 let lookups=0;
 assert.throws(()=>windowsCycleDecision({previous:old,recover:()=>{throw Error('AUTO_START_PIN_MISMATCH');},fetchApproved:()=>{lookups++;return next;}}),/PIN_MISMATCH/);
 assert.equal(lookups,0);
 assert.throws(()=>windowsCycleDecision({previous:old,recover:()=>false,fetchApproved:()=>{throw Error('AUTO_UPDATE_RELEASE_NOT_APPROVED');}}),/NOT_APPROVED/);
 assert.throws(()=>windowsCycleDecision({previous:old,recover:()=>false,fetchApproved:()=> 'main'}),/NOT_APPROVED/);
});

import {bootstrapPaths,resolveVersionedSupervisor,runVersionedSupervisor} from './runtime-supervisor-bootstrap.mjs';
import {dirname} from 'node:path';
import {autoUpdateOnce} from './runtime-auto-update.mjs';
function bootstrapFixture(t){
 // macOS TMPDIR can be a symlink (/var -> /private/var). Keep production root verification strict.
 const dir=realpathSync(fixture(t)),home=join(dir,'home'),paths=bootstrapPaths('win32',home,{APPDATA:dir});
 mkdirSync(paths.dir,{recursive:true});
 const pins=revision=>{
  writeFileSync(join(paths.dir,'runtime-auto-pin.json'),JSON.stringify({schema:1,commit:revision,release:revision.slice(0,7)}));
  writeFileSync(join(paths.dir,'approved-windows-release.json'),JSON.stringify({commit:revision,release:revision.slice(0,7)}));
 };
 const entry=revision=>join(paths.root(revision),'scripts','runtime-auto-update.mjs');
 for(const revision of [old,next]){
  mkdirSync(dirname(entry(revision)),{recursive:true});
  writeFileSync(entry(revision),'export const SUPERVISOR_BOOTSTRAP_PROTOCOL=1;\n');
 }
 pins(old);
 const git=(root,args)=>{
  const revision=root===paths.root(old)?old:next;
  if(args[0]==='rev-parse'&&args[1]==='--show-toplevel')return dirname(dirname(root));
  if(args[0]==='rev-parse'&&args[1]==='HEAD')return revision;
  if(args[0]==='status')return '';
  if(args[0]==='ls-files')return 'scripts/runtime-auto-update.mjs';
  if(args[0]==='hash-object'||args[0]==='rev-parse'&&args[1].startsWith('HEAD:'))return 'c'.repeat(40);
  throw Error('unexpected git command');
 };
 return {paths,pins,entry,git,resolveSupervisor:()=>resolveVersionedSupervisor({platform:'win32',paths,git})};
}
test('stable bootstrap selects the newly pinned supervisor on every invocation',t=>{
 const f=bootstrapFixture(t),calls=[];
 const execute=(bin,args,options)=>{calls.push({bin,args,cwd:options.cwd});return {status:0};};
 assert.deepEqual(runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute}),{revision:old,exitCode:0});
 f.pins(next);
 assert.deepEqual(runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute}),{revision:next,exitCode:0});
 assert.deepEqual(calls.map(c=>c.args),[[f.entry(old),'--bootstrap-revision',old],[f.entry(next),'--bootstrap-revision',next]]);
 assert.equal(calls[1].cwd,f.paths.root(next));
});
test('bootstrap refuses mismatched pins, dirty release, wrong SHA, untracked or altered entry',t=>{
 const f=bootstrapFixture(t),base={platform:'win32',paths:f.paths,git:f.git};
 writeFileSync(join(f.paths.dir,'approved-windows-release.json'),JSON.stringify({commit:next,release:next.slice(0,7)}));
 assert.throws(()=>resolveVersionedSupervisor(base),/PIN_MISMATCH/);
 f.pins(old);
 for(const [match,value,code] of [
  [a=>a[0]==='status',' M scripts/runtime-auto-update.mjs',/RELEASE_UNVERIFIED/],
  [a=>a[0]==='rev-parse'&&a[1]==='HEAD',next,/RELEASE_UNVERIFIED/],
  [a=>a[0]==='ls-files','other.mjs',/ENTRY_UNTRACKED/],
  [a=>a[0]==='hash-object','d'.repeat(40),/ENTRY_CHANGED/]
 ])assert.throws(()=>resolveVersionedSupervisor({...base,git:(r,a)=>match(a)?value:f.git(r,a)}),code);
 writeFileSync(f.entry(old),'// legacy entry\n');
 assert.throws(()=>runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute:()=>{throw Error('must not execute')}}),/PROTOCOL_UNSUPPORTED/);
 rmSync(f.entry(old));assert.throws(()=>resolveVersionedSupervisor(base),/RELEASE_MISSING/);
});
test('bootstrap accepts an exact committed mixed-EOL blob but rejects different content',t=>{
 const f=bootstrapFixture(t),base={platform:'win32',paths:f.paths};
 const expected='c'.repeat(40),different='d'.repeat(40);
 const gitWith=(raw,filtered)=>(r,a)=>a[0]==='hash-object'?(a.includes('--no-filters')?raw:filtered):f.git(r,a);
 assert.equal(resolveVersionedSupervisor({...base,git:gitWith(expected,different)}).revision,old);
 assert.equal(resolveVersionedSupervisor({...base,git:gitWith(different,expected)}).revision,old);
 assert.throws(()=>resolveVersionedSupervisor({...base,git:gitWith(different,different)}),/ENTRY_CHANGED/);
});
test('bootstrap propagates child failure and rejects missing exit status',t=>{
 const f=bootstrapFixture(t);
 assert.equal(runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute:()=>({status:7})}).exitCode,7);
 assert.throws(()=>runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute:()=>({status:null})}),/CHILD_FAILED/);
});
test('bootstrap dispatch refuses an obsolete revision under the supervisor lock',t=>{
 const dir=fixture(t);
 writeFileSync(join(dir,'automatic-runtime-update.json'),JSON.stringify({schema:1,enabled:true,ssh_target:'ubuntu@example.test',ssh_identity:join(dir,'identity')}),{mode:0o600});
 writeFileSync(join(dir,'runtime-auto-pin.json'),JSON.stringify({schema:1,commit:next,release:next.slice(0,7)}));
 assert.throws(()=>autoUpdateOnce(dir,{bootstrapRevision:old}),/BOOTSTRAP_REVISION_CHANGED/);
 assert.equal(existsSync(join(dir,'automatic-runtime-update.lock')),false);
});
test('shared bootstrap path contract preserves platform-specific immutable layout',t=>{
 const home=fixture(t);
 assert.equal(bootstrapPaths('win32',home,{}).root(old),releaseRoot(old,home,'win32'));
 assert.equal(bootstrapPaths('darwin',home,{}).root(old),releaseRoot(old,home,'darwin'));
 assert.throws(()=>bootstrapPaths('linux',home,{}),/PLATFORM_UNSUPPORTED/);
 assert.throws(()=>bootstrapPaths('win32',home,{}).root('main'),/PIN_INVALID/);
});

import {freshState,readSupervisorState,writeSupervisorState,setDesired,retryFailure,retrySuccess,markKnownGood,healthDecision,updateDecision} from './runtime-supervisor-state.mjs';
test('durable pause survives a revision change and resume resets retry state',t=>{
 const dir=fixture(t);
 let s=setDesired(retryFailure(freshState(old),'health',1000),'PAUSED');
 writeSupervisorState(dir,s);
 assert.equal(healthDecision(readSupervisorState(dir,old),10000000),'PAUSED');
 s=readSupervisorState(dir,next);
 assert.equal(s.desired,'PAUSED');
 s=setDesired(s,'RUNNING');
 assert.equal(healthDecision(s,1000),'CHECK');
 assert.deepEqual(s.health,{failures:0,next_attempt_ms:0});
});
test('independent retry lanes use bounded exponential backoff',()=>{
 let s=freshState(old);
 for(const [i,expected] of [60000,120000,240000,480000,900000,900000].entries()){
  s=retryFailure(s,'health',1000);
  assert.equal(s.health.failures,i+1);
  assert.equal(s.health.next_attempt_ms,1000+expected);
  assert.equal(healthDecision(s,1000),'HEALTH_BACKOFF');
  assert.equal(updateDecision(s,1000),'CHECK');
 }
 s=retrySuccess(s,'health');
 s=retryFailure(s,'update',1000);
 assert.equal(healthDecision(s,1000),'CHECK');
 assert.equal(updateDecision(s,1000),'UPDATE_BACKOFF');
 assert.equal(updateDecision(s,61000),'CHECK');
});
test('last known good only advances after explicit healthy observation',t=>{
 const dir=fixture(t);
 let s=markKnownGood(freshState(old),old,1000);
 assert.deepEqual(s.last_known_good,{revision:old,verified_at_ms:1000});
 s=retryFailure(s,'update',2000);
 assert.equal(s.last_known_good.revision,old);
 writeSupervisorState(dir,s);
 s=readSupervisorState(dir,next);
 assert.equal(s.last_known_good.revision,old);
 s=markKnownGood(s,next,3000);
 assert.equal(s.last_known_good.revision,next);
 assert.equal(s.previous_known_good.revision,old);
 assert.deepEqual(markKnownGood(s,next,4000),s);
});
test('invalid persisted supervisor state fails closed',t=>{
 const dir=fixture(t);
 writeFileSync(join(dir,'runtime-supervisor-state-v3.json'),JSON.stringify({...freshState(old),desired:'UNKNOWN'}));
 assert.throws(()=>readSupervisorState(dir,old),/STATE_INVALID/);
});
test('bootstrap control uses verified revision and refuses unknown command',t=>{
 const f=bootstrapFixture(t);
 let args;
 const execute=(bin,a)=>{args=a;return {status:0};};
 runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute,control:'--pause'});
 assert.deepEqual(args,[f.entry(old),'--bootstrap-revision',old,'--pause']);
 assert.throws(()=>runVersionedSupervisor({resolveSupervisor:f.resolveSupervisor,execute,control:'--arbitrary'}),/ARGUMENTS_INVALID/);
});

import {ensureCoordinatorTask} from './runtime-auto-update.mjs';
test('Coordinator tunnel task is restarted only when enabled and explicitly ready',()=>{
 let task={enabled:true,state:'Running'},starts=0;
 const deps={readTask:()=>task,startTask:()=>{starts++;}};
 assert.equal(ensureCoordinatorTask(deps),false);
 task={enabled:true,state:'Ready'};
 assert.equal(ensureCoordinatorTask(deps),true);
 assert.equal(starts,1);
 for(const invalid of [{enabled:false,state:'Ready'},{enabled:true,state:'Unknown'},{enabled:true,state:'Queued'},null]){
  task=invalid;assert.throws(()=>ensureCoordinatorTask(deps),/COORDINATOR_TASK_/);
 }
 assert.equal(starts,1);
});
import {validateV3Task} from './runtime-auto-update-install.mjs';
test('V3 migration verifies both enabled triggers, exact user and silent task action',t=>{
 const dir=fixture(t),host=join(dir,'wscript.exe'),sid='S-1-5-21-1-2-3-1001',args='//B //NoLogo "launcher" "node" "bootstrap"';
 const expected={sid,executable:host,args};
 const triggers=[{type:'MSFT_TaskTimeTrigger',enabled:true,interval:'PT1M'},{type:'MSFT_TaskLogonTrigger',enabled:true,user:sid}];
 const task={state:'Ready',sid,logon:'Interactive',level:'Limited',multiple:'IgnoreNew',actions:[{Execute:host,Arguments:args}],triggers};
 assert.doesNotThrow(()=>validateV3Task(task,expected));
 assert.doesNotThrow(()=>validateV3Task({...task,state:'Disabled'},{...expected,disabled:true}));
 assert.doesNotThrow(()=>validateV3Task({...task,state:'Running'},{...expected,allowRunning:true}));
 assert.throws(()=>validateV3Task({...task,state:'Running'},expected),/NOT_QUIESCENT/);
 for(const changed of [{triggers:triggers.slice(0,1)},{triggers:[triggers[0],{...triggers[1],user:'other'}]},{triggers:[{...triggers[0],enabled:false},triggers[1]]},{multiple:'Parallel'},{actions:[{Execute:host,Arguments:'other'}]}])assert.throws(()=>validateV3Task({...task,...changed},expected),/V3_TASK_REVIEW_REQUIRED/);
});

test('bootstrap still refuses a symlinked release ancestor after fixture canonicalization',t=>{
 const f=bootstrapFixture(t),dir=realpathSync(fixture(t)),alias=join(dir,'alias');
 const home=dirname(dirname(dirname(dirname(dirname(f.paths.root(old))))));
 symlinkSync(home,alias,process.platform==='win32'?'junction':'dir');
 const paths={dir:f.paths.dir,root:rev=>join(alias,'Documents','CodePilot-Releases',rev.slice(0,7),'0.1.0','CodePilot_MCP_Mac_Setup')};
 assert.throws(()=>resolveVersionedSupervisor({platform:'win32',paths,git:f.git}),/ROOT_INVALID/);
});

test('dead MUTATING lock auto-recovers only when verified terminal journal matches local pins',t=>{
 const writePins=(dir,rev)=>{
  writeFileSync(join(dir,'runtime-auto-pin.json'),JSON.stringify({schema:1,commit:rev,release:rev.slice(0,7)}));
  writeFileSync(join(dir,'approved-windows-release.json'),JSON.stringify({commit:rev,release:rev.slice(0,7)}));
 };
 {
  const dir=fixture(t);
  fakeOwner(dir,'MUTATING');
  writePins(dir,old);
  writeFileSync(join(dir,'maintenance-deployment-v2.json'),JSON.stringify({
   schema_version:2,
   state:'ROLLED_BACK',
   pending_request:null,
   session:{session_id:'sess-rb-1',state:'ROLLED_BACK',previous_revision:old,target_revision:next},
  }));
  const lock=acquireSupervisorLock(dir,options(null));
  assert.equal(lock.recovered,true);
  assert.equal(existsSync(join(dir,'maintenance-deployment-v2.json')),false);
  const staleDirs=readdirSync(dir).filter(x=>x.startsWith('automatic-runtime-update.lock.stale.'));
  assert.equal(staleDirs.length,1);
  assert.equal(existsSync(join(dir,staleDirs[0],'maintenance-deployment-v2.json')),true);
  const receipt=JSON.parse(readFileSync(join(dir,staleDirs[0],'auto-recovery-receipt.json'),'utf8'));
  assert.equal(receipt.reason,'STALE_MUTATING_LOCK_WITH_TERMINAL_JOURNAL');
  assert.equal(receipt.journal_state,'ROLLED_BACK');
  lock.release();
  assert.equal(existsSync(join(dir,'automatic-runtime-update.lock')),false);
 }
 {
  const dir=fixture(t);
  fakeOwner(dir,'MUTATING');
  writePins(dir,old);
  writeFileSync(join(dir,'maintenance-deployment-v2.json'),JSON.stringify({
   schema_version:2,state:'DEPLOYING',pending_request:null,
   session:{session_id:'sess-dep-1',state:'DEPLOYING',previous_revision:old,target_revision:next},
  }));
  assert.throws(()=>acquireSupervisorLock(dir,options(null)),/AUTO_UPDATE_RECOVERY_REQUIRED/);
 }
 {
  const dir=fixture(t);
  fakeOwner(dir,'MUTATING');
  writePins(dir,old);
  writeFileSync(join(dir,'maintenance-deployment-v2.json'),JSON.stringify({
   schema_version:2,state:'ROLLED_BACK',pending_request:{kind:'complete'},
   session:{session_id:'sess-rb-pending',state:'ROLLED_BACK',previous_revision:old,target_revision:next},
  }));
  assert.throws(()=>acquireSupervisorLock(dir,options(null)),/INTERRUPTED_MUTATION/);
 }
 {
  const dir=fixture(t);
  fakeOwner(dir,'MUTATING');
  writePins(dir,next);
  writeFileSync(join(dir,'maintenance-deployment-v2.json'),JSON.stringify({
   schema_version:2,state:'ROLLED_BACK',pending_request:null,
   session:{session_id:'sess-rb-mismatch',state:'ROLLED_BACK',previous_revision:old,target_revision:next},
  }));
  assert.throws(()=>acquireSupervisorLock(dir,options(null)),/INTERRUPTED_MUTATION/);
 }
});
