import {spawnSync} from 'node:child_process';
import {lstatSync,statSync,statfsSync,mkdirSync,readFileSync,writeFileSync,renameSync,rmdirSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';

// Pin the provider independently of CodePilot releases; upgrades are explicit.
export const SERENA_VERSION='1.5.3';
export const UV_VERSION='0.9.18';
export function managedSerenaPaths(dataDir,platform=process.platform){
 const root=join(dataDir,'providers','serena',SERENA_VERSION);
 const bin=join(root,platform==='win32'?'Scripts':'bin');
 return {root,command:join(bin,platform==='win32'?'serena.exe':'serena'),uv:join(bin,platform==='win32'?'uv.exe':'uv'),uvx:join(bin,platform==='win32'?'uvx.exe':'uvx'),python:join(bin,platform==='win32'?'python.exe':'python'),receipt:join(root,'codepilot-ready.json'),lock:root+'.install-lock'};
}
function regular(p){try{return lstatSync(p).isFile()}catch{return false}}
function ready(p){
 try{if(!regular(p.command)||!regular(p.uv)||!regular(p.uvx)||!regular(p.receipt))return false;const receipt=JSON.parse(readFileSync(p.receipt,'utf8'));return receipt.schema===2&&receipt.version===SERENA_VERSION&&receipt.uv_version===UV_VERSION}catch{return false}
}
function providerDataDir(env){return env.CODEPILOT_PROVIDER_DATA_DIR || env.CODEPILOT_DATA_DIR;}
export function applySerenaEnvironment(env,{platform=process.platform}={}){
 const dataDir=providerDataDir(env);
 if(env.CODEPILOT_SERENA_COMMAND||!dataDir||!isAbsolute(dataDir))return {...env};
 const p=managedSerenaPaths(dataDir,platform);
 if(!ready(p))return {...env};
 return {...env,CODEPILOT_SERENA_COMMAND:p.command,CODEPILOT_SERENA_ARGS_JSON:JSON.stringify(['start-mcp-server','--context','agent','--project','@CODEPILOT_APPROVED_PROJECT_ROOT@','--transport','stdio','--language-backend','LSP','--enable-web-dashboard','false','--open-web-dashboard','false','--enable-gui-log-window','false'])};
}
function cleanEnv(env){
 const allowed=/^(path|systemroot|windir|comspec|pathext|home|userprofile|appdata|localappdata|temp|tmp|tmpdir|lang|lc_.*)$/i;
 return Object.fromEntries(Object.entries(env).filter(([k,v])=>allowed.test(k)&&typeof v==='string'));
}
function invoke(command,args,env,timeout,execute=spawnSync){
 return execute(command,args,{env:cleanEnv(env),encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true,timeout,maxBuffer:1024*1024});
}
function findSupportedPython(env,execute,platform){
 const candidates=platform==='win32'?[['py',['-3.13']],['py',['-3.12']],['py',['-3.11']],['python',[]]]:[['python3.13',[]],['python3.12',[]],['python3.11',[]],['python3',[]]];
 for(const [command,prefix] of candidates){
  const r=invoke(command,[...prefix,'-c','import sys; print(sys.executable) if (3,11) <= sys.version_info[:2] < (3,15) else sys.exit(1)'],env,5000,execute);
  const path=r.stdout?.trim();
  if(r.status===0&&path&&isAbsolute(path)){try{if(statSync(path).isFile())return path}catch{}}
 }
 return null;
}
export function ensureSerenaRuntime(env,{platform=process.platform,execute=spawnSync,findPython=findSupportedPython,freeBytes=path=>{const s=statfsSync(path);return s.bavail*s.bsize}}={}){
 if(env.CODEPILOT_SERENA_COMMAND)return {state:'explicit'};
 const dataDir=providerDataDir(env);
 if(!dataDir||!isAbsolute(dataDir))return {state:'degraded',reason:'SERENA_DATA_DIR_UNAVAILABLE'};
 const p=managedSerenaPaths(dataDir,platform);
 const degraded=reason=>({state:'degraded',reason});
 if(ready(p)){
  const probe=invoke(p.command,['start-mcp-server','--help'],env,15000,execute);
  if(probe.status===0)return {state:'available',version:SERENA_VERSION};
  // Keep an existing installation intact; never mark a failed provider healthy.
  return degraded('SERENA_EXISTING_RUNTIME_UNAVAILABLE');
 }
 const python=findPython(env,execute,platform);
 if(!python)return degraded('SERENA_PYTHON_UNAVAILABLE');
 let locked=false;
 try{
  mkdirSync(join(p.root,'..'),{recursive:true,mode:0o700});
  if(freeBytes(join(p.root,'..'))<1024**3)return degraded('SERENA_DISK_SPACE_INSUFFICIENT');
  try{mkdirSync(p.lock,{mode:0o700});locked=true}catch{return degraded('SERENA_INSTALL_LOCKED')}
  if(ready(p))return {state:'available',version:SERENA_VERSION};
  const tempDir=join(p.root,'..','tmp');
  mkdirSync(tempDir,{recursive:true,mode:0o700});
  const installEnv={...env,TEMP:tempDir,TMP:tempDir,TMPDIR:tempDir};
  const venv=invoke(python,['-I','-m','venv',p.root],installEnv,120000,execute);
  if(venv.status!==0)return degraded('SERENA_VENV_FAILED');
  const install=invoke(p.python,['-I','-m','pip','--isolated','install','--disable-pip-version-check','--no-input','--no-cache-dir','--index-url','https://pypi.org/simple','serena-agent=='+SERENA_VERSION,'uv=='+UV_VERSION],installEnv,300000,execute);
  if(install.status!==0)return degraded('SERENA_INSTALL_FAILED');
  const version=invoke(p.python,['-I','-c','from importlib.metadata import version; print(version("serena-agent"))'],env,15000,execute);
  if(version.status!==0||version.stdout?.trim()!==SERENA_VERSION)return degraded('SERENA_VERSION_MISMATCH');
  const probe=invoke(p.command,['start-mcp-server','--help'],env,15000,execute);
  if(probe.status!==0||!regular(p.command))return degraded('SERENA_CLI_UNAVAILABLE');
  const uv=invoke(p.uv,['--version'],env,15000,execute);
  if(uv.status!==0||uv.stdout?.trim().split(/\s+/)[1]!==UV_VERSION||!regular(p.uvx))return degraded('SERENA_UV_UNAVAILABLE');
  const temp=p.receipt+'.'+randomUUID();
  writeFileSync(temp,JSON.stringify({schema:2,version:SERENA_VERSION,uv_version:UV_VERSION})+'\n',{flag:'wx',mode:0o600});
  renameSync(temp,p.receipt);
  return {state:'available',version:SERENA_VERSION};
 }catch{return degraded('SERENA_PROVISION_FAILED')}
 finally{if(locked)try{rmdirSync(p.lock)}catch{}}
}
