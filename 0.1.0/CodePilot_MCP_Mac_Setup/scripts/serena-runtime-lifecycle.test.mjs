import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {managedSerenaPaths,applySerenaEnvironment,ensureSerenaRuntime,SERENA_VERSION,UV_VERSION} from './serena-runtime-lifecycle.mjs';

test('explicit provider wins and never provisions',()=>{
 const env={CODEPILOT_SERENA_COMMAND:'owner-serena',CODEPILOT_SERENA_ARGS_JSON:'[]'};
 assert.equal(ensureSerenaRuntime(env,{execute:()=>{throw Error('unexpected spawn')}}).state,'explicit');
 assert.deepEqual(applySerenaEnvironment(env),env);
});
test('managed provider is discovered only after receipt and executable exist',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codepilot-serena-'));
 try{
  const env={CODEPILOT_DATA_DIR:dir};
  const paths=managedSerenaPaths(dir);
  mkdirSync(join(paths.root,process.platform==='win32'?'Scripts':'bin'),{recursive:true});
  writeFileSync(paths.command,'');
  writeFileSync(paths.uv,'');
  writeFileSync(paths.uvx,'');
  assert.deepEqual(applySerenaEnvironment(env),env);
  writeFileSync(paths.receipt,JSON.stringify({schema:2,version:SERENA_VERSION,uv_version:UV_VERSION}));
  const resolved=applySerenaEnvironment(env);
  assert.equal(resolved.CODEPILOT_SERENA_COMMAND,paths.command);
  assert.ok(JSON.parse(resolved.CODEPILOT_SERENA_ARGS_JSON).includes('@CODEPILOT_APPROVED_PROJECT_ROOT@'));
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('provider storage is independent of core data and requires absolute path',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codepilot-provider-'));
 try{
  const env={CODEPILOT_DATA_DIR:join(dir,'core'),CODEPILOT_PROVIDER_DATA_DIR:join(dir,'external')};
  const p=managedSerenaPaths(env.CODEPILOT_PROVIDER_DATA_DIR);
  mkdirSync(join(p.root,process.platform==='win32'?'Scripts':'bin'),{recursive:true});
  for(const f of [p.command,p.uv,p.uvx])writeFileSync(f,'');
  writeFileSync(p.receipt,JSON.stringify({schema:2,version:SERENA_VERSION,uv_version:UV_VERSION}));
  assert.equal(applySerenaEnvironment(env).CODEPILOT_SERENA_COMMAND,p.command);
  assert.equal(applySerenaEnvironment(env).CODEPILOT_DATA_DIR,env.CODEPILOT_DATA_DIR);
  assert.equal(ensureSerenaRuntime({...env,CODEPILOT_PROVIDER_DATA_DIR:'relative'}).reason,'SERENA_DATA_DIR_UNAVAILABLE');
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('low disk space blocks installation before launching venv',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codepilot-serena-'));
 try{
  const env={CODEPILOT_DATA_DIR:dir};
  const r=ensureSerenaRuntime(env,{findPython:()=>process.execPath,freeBytes:()=>1024,execute:()=>{throw Error('unexpected spawn')}});
  assert.deepEqual(r,{state:'degraded',reason:'SERENA_DISK_SPACE_INSUFFICIENT'});
  assert.deepEqual(applySerenaEnvironment(env),env);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('missing Python degrades without changing configuration',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codepilot-serena-'));
 try{
  const env={CODEPILOT_DATA_DIR:dir};
  const r=ensureSerenaRuntime(env,{findPython:()=>null});
  assert.equal(r.state,'degraded');
  assert.equal(r.reason,'SERENA_PYTHON_UNAVAILABLE');
  assert.deepEqual(applySerenaEnvironment(env),env);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
