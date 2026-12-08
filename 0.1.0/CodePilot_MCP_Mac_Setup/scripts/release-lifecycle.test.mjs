import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertImmutableRelease, assertCoordinatorDrain, cleanupLegacyReleaseJobs, legacyReleaseLabels, releaseTargetMatches, withReleaseLock } from './release-lifecycle.mjs';
import { connectRuntime, mcpCommand } from './codepilot.mjs';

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
