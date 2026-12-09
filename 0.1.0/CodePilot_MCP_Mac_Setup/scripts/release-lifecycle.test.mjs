import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertImmutableRelease, assertCoordinatorDrain, cleanupLegacyReleaseJobs, legacyReleaseLabels, releaseTargetMatches, withReleaseLock, readReleaseReceipt, withReleaseReceipt, createOwnerHandoff } from './release-lifecycle.mjs';
import { connectRuntime, mcpCommand } from './codepilot.mjs';
import { readReleaseAdminDrain } from './release-drain-admin.mjs';

const id = 'tunnel_0123456789abcdef0123456789abcdef';
const alias = 'codepilot-test';
const a = 'com.codepilot.release.fa55723';
const b = 'com.codepilot.release.1234567';
const legacyGateway = 'com.codepilot.gateway.cutover.759fd86';
const stable = 'com.codepilot.bbc-coordinator-tunnel';
const sha = 'fa55723' + '0'.repeat(33);
function temp(t) {
  const root = mkdtempSync(join(tmpdir(),'release-lifecycle-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('release matcher excludes long-lived tunnel, unrelated and near-match jobs',()=>{
  assert.deepEqual(legacyReleaseLabels('123 0 '+a+'\n- 0 '+stable+'\n- 0 '+b+'\n- 0 '+a+'.backup\n- 0 '+a+'\n- 0 '+legacyGateway+'\n- 0 com.codepilot.gateway.cutover.not-a-sha'),[legacyGateway,b,a]);
});
test('per-user lock prevents overlapping deployment and releases on ordinary failure',t=>{
  const root=temp(t);
  withReleaseLock(root,()=>assert.throws(()=>withReleaseLock(root,()=>{}),/LOCKED/));
  assert.throws(()=>withReleaseLock(root,()=>{throw Error('failure')}),/failure/);
  assert.equal(withReleaseLock(root,()=>42),42);
});
test('only clean SHA-addressed release directories are accepted',()=>{
  const root=join('releases','fa55723','package');
  const git=args=>args[0]==='rev-parse'?sha:'';
  assert.equal(assertImmutableRelease(root,git),sha);
  assert.throws(()=>assertImmutableRelease('checkout',git),/CLEAN_SHA/);
  assert.throws(()=>assertImmutableRelease(root,args=>args[0]==='rev-parse'?sha:' M tracked'),/CLEAN_SHA/);
});
test('legacy jobs are disabled, unloaded and quarantined; healthy tunnel is untouched',t=>{
  const home=temp(t), agents=join(home,'Library','LaunchAgents');
  mkdirSync(agents,{recursive:true});
  for(const label of [a,b,legacyGateway,stable])writeFileSync(join(agents,label+'.plist'),label);
  const loaded=new Set([a,legacyGateway,stable]), calls=[];
  const execute=(command,args)=>{
    calls.push(args);
    if(command.endsWith('plutil'))return args.at(-1).split(/[\\/]/).at(-1).slice(0,-6);
    if(args[0]==='print')return [...loaded].map(label=>'- 0 '+label).join('\n');
    if(args[0]==='bootout')loaded.delete(args[1].split('/').at(-1));
    return '';
  };
  assert.deepEqual(cleanupLegacyReleaseJobs({home,uid:501,execute}),[legacyGateway,b,a]);
  assert.deepEqual([...loaded],[stable]);
  assert.deepEqual(readdirSync(agents),[stable+'.plist']);
  assert.equal(readdirSync(join(home,'Library','Application Support','CodePilotMCP','retired-release-jobs')).length,3);
  assert.ok(!calls.some(args=>args[0]!=='print'&&args.some(x=>x.endsWith(stable))));
  assert.deepEqual(cleanupLegacyReleaseJobs({home,uid:501,execute}),[]);
});
test('mismatched plist fails before launchctl mutation',t=>{
  const home=temp(t), agents=join(home,'Library','LaunchAgents');
  mkdirSync(agents,{recursive:true});
  const plist=join(agents,a+'.plist');writeFileSync(plist,'bad');
  assert.throws(()=>cleanupLegacyReleaseJobs({home,uid:501,execute:(command)=>{assert.ok(command.endsWith('plutil'));return stable}}),/PLIST_MISMATCH/);
  assert.ok(existsSync(plist));
});
test('loaded job that cannot be stopped fails closed',t=>{
  const home=temp(t);
  assert.throws(()=>cleanupLegacyReleaseJobs({home,uid:501,execute:(_,args)=>{
    if(args[0]==='print')return '- 0 '+a;
    if(args[0]==='bootout')throw Error('bootout failed');
    return '';
  }}),/bootout failed/);
});
test('central drain requires authoritative maintenance and zero running jobs and worker leases',()=>{
  const valid={authority:'vps-coordinator',coordinator_maintenance:{enabled:true,generation:'g'},worker_pool:{active_count:0},summary:{status_counts:{RUNNING:0}}};
  assert.doesNotThrow(()=>assertCoordinatorDrain(valid));
  for(const patch of [{authority:'local'},{coordinator_maintenance:{enabled:false}},{worker_pool:{active_count:1}},{summary:null},{summary:{status_counts:{RUNNING:1}}}])
    assert.throws(()=>assertCoordinatorDrain({...valid,...patch}),/NOT_DRAINED/);
});

function launchFixture(t,{same=false,failCentral=false,failCleanup=false,badTarget=false,failReserve=false}={}) {
  const root=temp(t);mkdirSync(join(root,'dist'));writeFileSync(join(root,'dist','index.js'),'');writeFileSync(join(root,'package-lock.json'),'{}');
  const target=mcpCommand(process.execPath,join(root,'scripts','codepilot.mjs'));
  const status=value=>({alias,tunnel_id:id,process_running:true,healthy:true,ready:true,process:{target_kind:'command',target_value:value}});
  const calls=[];let current=same?target:'old release';
  const execute=(command,args)=>{
    if(args[0]?.endsWith('bbc-drain-control.mjs')){
      calls.push(args[1]);if(failReserve&&args[1]==='reserve')throw Error('NOT_DRAINED');
      return JSON.stringify({drained:true,generation:'g',deployment_id:'r'});
    }
    if(args[0]?.endsWith('bbc-release-drain-check.mjs')){calls.push('central');if(failCentral)throw Error('CENTRAL_NOT_DRAINED');return '';}
    if(args.includes('build'))calls.push('build');
    if(args[1]==='status')return JSON.stringify(status(current));
    if(args[1]==='stop')calls.push('stop');
    if(args[1]==='connect'){calls.push('connect');current=badTarget?'wrong release':target;}
    return '';
  };
  const options={root,tunnel:'mock',npm:'npm',getKey:()=> 'dummy',execute,bbcDrainGeneration:'g',releaseLifecycle:{cleanup:()=>{calls.push('cleanup');if(failCleanup)throw Error('cleanup failed');return []}}};
  return {calls,options,target,status};
}
test('same healthy release is a no-op for build, stop and connect, even on repeated invocation',t=>{
  const f=launchFixture(t,{same:true});
  for(let i=0;i<2;i++)connectRuntime({tunnelId:id,alias},f.options);
  assert.deepEqual(f.calls,['central','reserve','cleanup','central','release','central','reserve','cleanup','central','release']);
  assert.equal(releaseTargetMatches(f.status(f.target),id,alias,f.target),true);
});
test('new release builds once, reserves before cleanup, checks central drain again and reconnects once',t=>{
  const f=launchFixture(t);
  connectRuntime({tunnelId:id,alias},f.options);
  assert.deepEqual(f.calls,['build','central','reserve','cleanup','central','stop','connect','release']);
});
test('failed central/local drain or cleanup never stops the runtime; target mismatch retains reservation',t=>{
  for(const opts of [{failCentral:true},{failReserve:true},{failCleanup:true},{badTarget:true}]){
    const f=launchFixture(t,opts);
    assert.throws(()=>connectRuntime({tunnelId:id,alias},f.options));
    assert.ok(!f.calls.includes('release'));
    if(!opts.badTarget)assert.ok(!f.calls.includes('stop'));
  }
});

test('initial Mac connect cannot bypass guarded replacement of a running runtime',t=>{
  const f=launchFixture(t);
  assert.throws(()=>connectRuntime({tunnelId:id,alias},{...f.options,releaseLifecycle:undefined,bbcDrainGeneration:undefined,initialMacConnect:true}),/GUARDED_UPDATE/);
  assert.deepEqual(f.calls,[]);
  const same=launchFixture(t,{same:true});
  connectRuntime({tunnelId:id,alias},{...same.options,releaseLifecycle:undefined,bbcDrainGeneration:undefined,initialMacConnect:true});
  assert.deepEqual(same.calls,[]);
});

test('admin drain distinguishes expired RUNNING rows from live leases and fences maintenance generation',()=>{
  const gen='be8e969a-851b-4843-8554-7e5d03b931d9';
  const snapshot={authority:'vps-coordinator',coordinator_maintenance:{enabled:true,generation:gen},worker_pool:{active_count:0},summary:{status_counts:{RUNNING:2}}};
  const admin={enabled:true,generation:gen,drained:true,running_count:0,running_job_count:0,publishing_count:0,discovery_sweep_count:0,expired_job_count:2};
  assert.doesNotThrow(()=>assertCoordinatorDrain(snapshot,admin,gen));
  assert.throws(()=>assertCoordinatorDrain(snapshot),/NOT_DRAINED/);
  for(const patch of [{generation:'other'},{drained:false},{running_count:1},{running_job_count:1},{publishing_count:1},{discovery_sweep_count:1},{expired_job_count:1},{enabled:false}])
    assert.throws(()=>assertCoordinatorDrain(snapshot,{...admin,...patch},gen),/NOT_DRAINED/);
  assert.throws(()=>assertCoordinatorDrain({...snapshot,worker_pool:{active_count:1}},admin,gen),/NOT_DRAINED/);
  assert.throws(()=>assertCoordinatorDrain(snapshot,admin,'other'),/NOT_DRAINED/);
});
test('admin drain uses strict authorized SSH and fails closed on partial config or unavailable response',()=>{
  const env={CODEPILOT_RELEASE_DRAIN_SSH_TARGET:'ubuntu@example.test',CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:join(tmpdir(),'id_ed25519'),CODEPILOT_RELEASE_DRAIN_GENERATION:'be8e969a-851b-4843-8554-7e5d03b931d9'};
  assert.equal(readReleaseAdminDrain({},()=>{throw Error('unexpected')}),undefined);
  assert.throws(()=>readReleaseAdminDrain({CODEPILOT_RELEASE_DRAIN_SSH_TARGET:env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET}),/CONFIG_INVALID/);
  assert.throws(()=>readReleaseAdminDrain({...env,CODEPILOT_RELEASE_DRAIN_SSH_TARGET:'-bad'}),/CONFIG_INVALID/);
  assert.throws(()=>readReleaseAdminDrain(env,()=>({status:255})),/UNAVAILABLE/);
  assert.throws(()=>readReleaseAdminDrain(env,()=>({status:0,stdout:'not JSON'})),/INVALID/);
  const result=readReleaseAdminDrain(env,(cmd,args,opts)=>{
    assert.equal(cmd,'ssh');assert.ok(args.includes('StrictHostKeyChecking=yes'));assert.ok(args.includes('BatchMode=yes'));assert.ok(args.includes('IdentitiesOnly=yes'));
    assert.equal(args.at(-1),'bash -s');assert.match(opts.input,/admin\/maintenance/);
    return {status:0,stdout:'{"drained":true}'};
  });
  assert.deepEqual(result,{snapshot:{drained:true},generation:env.CODEPILOT_RELEASE_DRAIN_GENERATION});
});

test('release receipt is durable, distinguishes launcher verification from recovery and contains no exception output',t=>{
  const root=temp(t);
  assert.deepEqual(readReleaseReceipt(root),{receipt:null,lock_present:false,recovery_review_required:false});
  withReleaseLock(root,()=>withReleaseReceipt(root,sha,'generation',()=>{
    const state=readReleaseReceipt(root);
    assert.equal(state.receipt.state,'RUNNING');
    assert.equal(state.lock_present,true);
    assert.equal(state.recovery_review_required,true);
  }));
  let state=readReleaseReceipt(root);
  assert.equal(state.receipt.state,'LAUNCHER_VERIFIED');
  assert.equal(state.receipt.target_sha,sha);
  assert.equal(state.recovery_review_required,false);
  const previous=state.receipt.attempt_id;
  assert.throws(()=>withReleaseLock(root,()=>withReleaseReceipt(root,sha,'generation',()=>{throw Error('private output');})),/private output/);
  state=readReleaseReceipt(root);
  assert.notEqual(state.receipt.attempt_id,previous);
  assert.equal(state.receipt.state,'FAILED_REVIEW_REQUIRED');
  assert.equal(state.recovery_review_required,true);
  assert.ok(!JSON.stringify(state).includes('private output'));
});
test('release status never removes an interrupted lock',t=>{
  const root=temp(t);
  mkdirSync(join(root,'release-cutover.lock'));
  assert.equal(readReleaseReceipt(root).recovery_review_required,true);
  assert.ok(existsSync(join(root,'release-cutover.lock')));
});

test('owner handoff is private, explicit, one-shot and never launches a process',t=>{
  const configDir=temp(t);
  const generation='12345678-1234-1234-1234-123456789abc';
  const request=createOwnerHandoff(configDir,{root:"/Users/owner's release/"+sha,sha,generation,nodePath:'/usr/local/bin/node'});
  assert.equal(request.owner_confirmation_required,true);
  if(process.platform!=="win32")assert.equal(statSync(request.handoff_path).mode & 0o777,0o700); // POSIX permission semantics only.
  const body=readFileSync(request.handoff_path,'utf8');
  assert.ok(body.includes('Independent owner Terminal required'));
  assert.ok(body.includes('[ "$confirmation" = UPDATE ]'));
  assert.ok(body.includes('/bin/rm -- '));
  assert.ok(body.includes('--bbc-drain-generation'));
  assert.ok(!body.includes('KeepAlive'));
  assert.throws(()=>createOwnerHandoff(configDir,{root:'/release',sha,generation:'invalid',nodePath:'/node'}),/ARGUMENTS_INVALID/);
  mkdirSync(join(configDir,'release-cutover.lock'));
  assert.throws(()=>createOwnerHandoff(configDir,{root:'/release',sha,generation,nodePath:'/node'}),/LOCKED/);
});
