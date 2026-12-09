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
 const plan=windowsSchedule(node,script,'S-1-5-21-1-2-3-1001','2026-12-09T08:00:00.000Z');
 assert.match(plan,/<Interval>PT1M<\/Interval>/);
 assert.match(plan,/<LogonType>InteractiveToken<\/LogonType>/);
 assert.match(plan,/<RunLevel>LeastPrivilege<\/RunLevel>/);
 assert.match(plan,/<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
 assert.match(plan,/&quot;.*runtime updater\.mjs&quot;/);
 assert.throws(()=>windowsSchedule(node,script,'SYSTEM','2026-12-09T08:00:00.000Z'),/IDENTITY_INVALID/);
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
