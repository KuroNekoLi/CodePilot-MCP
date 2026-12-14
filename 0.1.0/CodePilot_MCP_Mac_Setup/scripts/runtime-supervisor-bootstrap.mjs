// Stable, dependency-free entrypoint. Never fetch or run a development checkout.
import {spawnSync} from 'node:child_process';
import {readFileSync,lstatSync,realpathSync,existsSync,writeFileSync,renameSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const SHA=/^[a-f0-9]{40}$/;
const APP='0.1.0/CodePilot_MCP_Mac_Setup';
const ENTRY='scripts/runtime-auto-update.mjs';
export function bootstrapPaths(platform=process.platform,home=homedir(),env=process.env){
 if(!['win32','darwin'].includes(platform))throw Error('BOOTSTRAP_PLATFORM_UNSUPPORTED');
 const dir=platform==='win32'?join(env.APPDATA||join(home,'AppData','Roaming'),'CodePilotMCP'):join(home,'Library','Application Support','CodePilotMCP');
 return {dir,root:revision=>{
  if(!SHA.test(revision??''))throw Error('BOOTSTRAP_PIN_INVALID');
  return platform==='win32'?join(home,'Documents','CodePilot-Releases',revision.slice(0,7),APP):join(dir,'releases',revision,APP);
 }};
}
function readRegularJson(path){
 const st=lstatSync(path);
 if(!st.isFile()||st.isSymbolicLink())throw Error('BOOTSTRAP_PIN_INVALID');
 return JSON.parse(readFileSync(path,'utf8'));
}
function nativeGit(root,args){
 const r=spawnSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:15000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'},stdio:['ignore','pipe','pipe']});
 if(r.error||r.status!==0)throw Error('BOOTSTRAP_GIT_UNVERIFIED');
 return r.stdout.trim();
}
export function resolveVersionedSupervisor({platform=process.platform,paths=bootstrapPaths(platform),git=nativeGit}={}){
 const pin=readRegularJson(join(paths.dir,'runtime-auto-pin.json'));
 if(pin.schema!==1||!SHA.test(pin.commit??'')||pin.release!==pin.commit.slice(0,7))throw Error('BOOTSTRAP_PIN_INVALID');
 if(platform==='win32'){
  const approved=readRegularJson(join(paths.dir,'approved-windows-release.json'));
  if(approved.commit!==pin.commit||approved.release!==pin.release)throw Error('BOOTSTRAP_PIN_MISMATCH');
 }
 const root=paths.root(pin.commit),entry=join(root,ENTRY);
 if(!existsSync(root)||!existsSync(entry))throw Error('BOOTSTRAP_RELEASE_MISSING');
 const st=lstatSync(entry);
 if(!st.isFile()||st.isSymbolicLink()||realpathSync(entry)!==join(realpathSync(root),ENTRY))throw Error('BOOTSTRAP_ENTRY_INVALID');
 const expectedRepo=dirname(dirname(root));
 if(realpathSync(root)!==resolve(root)||realpathSync(git(root,['rev-parse','--show-toplevel']))!==realpathSync(expectedRepo))throw Error('BOOTSTRAP_ROOT_INVALID');
 if(git(root,['rev-parse','HEAD'])!==pin.commit||git(root,['status','--porcelain','--untracked-files=no']))throw Error('BOOTSTRAP_RELEASE_UNVERIFIED');
 if(git(root,['ls-files','--error-unmatch',ENTRY])!==ENTRY)throw Error('BOOTSTRAP_ENTRY_UNTRACKED');
 const expected=git(root,['rev-parse','HEAD:'+APP+'/'+ENTRY]);
 // A byte-exact committed blob is authoritative even when Windows filters would normalize its line endings.
 if(!/^[a-f0-9]{40,64}$/.test(expected))throw Error('BOOTSTRAP_ENTRY_CHANGED');
 if(git(root,['hash-object','--no-filters',ENTRY])!==expected&&git(root,['hash-object','--path='+APP+'/'+ENTRY,ENTRY])!==expected)throw Error('BOOTSTRAP_ENTRY_CHANGED');
 return {root,entry,revision:pin.commit};
}
export function runVersionedSupervisor({resolveSupervisor=()=>resolveVersionedSupervisor(),execute=spawnSync,control}={}){
 if(control!==undefined&&!['--pause','--resume'].includes(control))throw Error('BOOTSTRAP_ARGUMENTS_INVALID');
 const selected=resolveSupervisor();
 if(!/^export const SUPERVISOR_BOOTSTRAP_PROTOCOL=1;\s*$/m.test(readFileSync(selected.entry,'utf8')))throw Error('BOOTSTRAP_PROTOCOL_UNSUPPORTED');
 const result=execute(process.execPath,[selected.entry,'--bootstrap-revision',selected.revision,...(control?[control]:[])],{cwd:selected.root,windowsHide:true,stdio:'inherit'});
 if(result.error||!Number.isInteger(result.status))throw Error('BOOTSTRAP_CHILD_FAILED');
 return {revision:selected.revision,exitCode:result.status};
}
function record(dir,value){
 if(!existsSync(dir))return;
 const path=join(dir,'runtime-supervisor-bootstrap-status.json'),temp=path+'.'+randomUUID();
 writeFileSync(temp,JSON.stringify({...value,observed_at_ms:Date.now()},null,2)+'\n',{flag:'wx',mode:0o600});
 renameSync(temp,path);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 let dir;
 try{
  if(process.argv.length!==2&&!(process.platform==='win32'&&process.argv.length===3&&['--pause','--resume'].includes(process.argv[2])))throw Error('BOOTSTRAP_ARGUMENTS_INVALID');
  dir=bootstrapPaths().dir;
  const result=runVersionedSupervisor({control:process.argv[2]});
  record(dir,{state:result.exitCode===0?'DISPATCHED':'CHILD_FAILED',revision:result.revision,exit_code:result.exitCode});
  process.exitCode=result.exitCode;
 }catch(e){
  const code=e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'BOOTSTRAP_FAILED';
  try{if(dir)record(dir,{state:'BLOCKED',code});}catch{}
  console.error(code);process.exitCode=1;
 }
}

