import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync,renameSync,mkdirSync,rmdirSync,realpathSync,lstatSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve,dirname,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

export const APPROVED_REF='refs/heads/runtime-approved-v2';
export const REPO='https://github.com/KuroNekoLi/CodePilot-MCP.git';
const SHA=/^[a-f0-9]{40}$/;
const APP='0.1.0/CodePilot_MCP_Mac_Setup';
const configDir=()=>process.platform==='win32'?join(process.env.APPDATA||join(homedir(),'AppData','Roaming'),'CodePilotMCP'):join(homedir(),'Library','Application Support','CodePilotMCP');
export const releaseRoot=(sha,home=homedir(),platform=process.platform)=> {
 if(!SHA.test(sha)||!['darwin','win32'].includes(platform))throw Error('AUTO_UPDATE_RELEASE_PATH_INVALID');
 return platform==='darwin'?join(home,'Library','Application Support','CodePilotMCP','releases',sha,APP):join(home,'Documents','CodePilot-Releases',sha.slice(0,7),APP);
};
export function readAutoConfig(dir){
 const p=join(dir,'automatic-runtime-update.json');
 if(!existsSync(p))throw Error('AUTO_UPDATE_NOT_PROVISIONED');
 const st=lstatSync(p);
 if(!st.isFile()||st.isSymbolicLink()||process.platform!=='win32'&&((st.mode&0o077)!==0||st.uid!==process.getuid()))throw Error('AUTO_UPDATE_CONFIG_NOT_PRIVATE');
 const c=JSON.parse(readFileSync(p,'utf8'));
 if(!c||Object.keys(c).some(k=>!['schema','enabled','ssh_target','ssh_identity'].includes(k))||c.schema!==1||c.enabled!==true||!(/^[a-z_][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/).test(c.ssh_target??'')||typeof c.ssh_identity!=='string'||!isAbsolute(c.ssh_identity))throw Error('AUTO_UPDATE_NOT_PROVISIONED');
 return c;
}
export function readAutoPin(dir){
 const v=JSON.parse(readFileSync(join(dir,'runtime-auto-pin.json'),'utf8'));
 if(v.schema!==1||!SHA.test(v.commit??'')||v.release!==v.commit.slice(0,7))throw Error('AUTO_UPDATE_PIN_INVALID');
 return v;
}
export function saveAutoPin(dir,previous,revision){
 if(!SHA.test(previous)||!SHA.test(revision))throw Error('AUTO_UPDATE_PIN_INVALID');
 const path=join(dir,'runtime-auto-pin.json');
 if(existsSync(path)&&readAutoPin(dir).commit!==previous)throw Error('AUTO_UPDATE_PIN_MISMATCH');
 const temp=path+'.'+randomUUID();
 writeFileSync(temp,JSON.stringify({schema:1,commit:revision,release:revision.slice(0,7)},null,2)+'\n',{flag:'wx',mode:0o600});
 renameSync(temp,path);
}
const gitEnv=()=>({...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'});
function command(bin,args,{cwd,env=gitEnv(),timeout=1200000}={}){
 const r=spawnSync(bin,args,{cwd,env,timeout,encoding:'utf8',windowsHide:true,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
 if(r.error||r.status!==0)throw Error('AUTO_UPDATE_COMMAND_FAILED_'+bin.replace(/[^A-Za-z0-9]/g,'_').slice(0,30));
 return (r.stdout??'').trim();
}
const git=(args,cwd)=>command('git',args,{cwd});
export function approvedRevision(listing){
 const rows=String(listing).trim().split(/\r?\n/).filter(Boolean).map(x=>x.split(/\s+/));
 const approved=rows.filter(x=>x[1]===APPROVED_REF);
 if(approved.length!==1||!SHA.test(approved[0][0]))throw Error('AUTO_UPDATE_RELEASE_NOT_APPROVED');
 return approved[0][0];
}
export const fetchApproval=()=>approvedRevision(git(['ls-remote','--heads',REPO,APPROVED_REF]));
export function ensureRoot(root,sha){
 if(!existsSync(root)||realpathSync(root)!==realpathSync(releaseRoot(sha))||git(['rev-parse','HEAD'],root)!==sha||git(['status','--porcelain','--untracked-files=no'],root))throw Error('AUTO_UPDATE_IMMUTABLE_ROOT_REQUIRED');
}
export function assertNoRecovery(dir){
 for(const name of ['release-cutover.lock','windows-update.lock'])if(existsSync(join(dir,name)))throw Error('AUTO_UPDATE_HOST_LOCK_HELD');
 for(const [name,allowed] of [['maintenance-deployment-v2.json',['COMPLETED','NOT_STARTED','CANCELLED','ROLLED_BACK']],['cutover-worker-v2.json',['VERIFIED']]]){
  const p=join(dir,name);if(existsSync(p)&&!allowed.includes(JSON.parse(readFileSync(p,'utf8')).state))throw Error('AUTO_UPDATE_RECOVERY_REQUIRED');
 }
}
export function verifyAutoInvocation(dir,root,previousRoot,target,previous){
 const c=readAutoConfig(dir),pin=readAutoPin(dir);
 if(!existsSync(join(dir,'automatic-runtime-update.lock'))||pin.commit!==previous||target===previous||fetchApproval()!==target)throw Error('AUTO_UPDATE_RELEASE_NOT_APPROVED');
 ensureRoot(root,target);ensureRoot(previousRoot,previous);
 git(['merge-base','--is-ancestor',previous,target],root);
 return c;
}
function npmCli(){
 const choices=[join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'),join(dirname(process.execPath),'..','lib','node_modules','npm','bin','npm-cli.js')];
 const p=choices.find(existsSync);if(!p)throw Error('AUTO_UPDATE_NPM_UNAVAILABLE');return p;
}
function buildEnvironment(){
 const env=gitEnv();
 for(const k of Object.keys(env))if(/TOKEN|PASSWORD|SECRET|API_KEY|CODEPILOT_RELEASE_DRAIN_SSH_/i.test(k))delete env[k];
 return env;
}
// Windows PID creation identity prevents PID reuse from authorizing stale recovery.
export function windowsProcessStart(pid){
 if(!Number.isSafeInteger(pid)||pid<=0)throw Error('AUTO_UPDATE_OWNER_INVALID');
 const ps='$p=Get-CimInstance Win32_Process -Filter "ProcessId = '+pid+'" -ErrorAction Stop; if($null -ne $p){$p.CreationDate.ToUniversalTime().Ticks}';
 const value=command('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{timeout:15000});
 if(value==='')return null;
 if(!/^\d{15,20}$/.test(value))throw Error('AUTO_UPDATE_OWNER_PROBE_FAILED');
 return value;
}
const validStart=v=>typeof v==='string'&&/^\d{15,20}$/.test(v);
function lockOwner(lock){
 try{
  const path=join(lock,'owner.json'),st=lstatSync(path);
  if(!st.isFile()||st.isSymbolicLink())throw Error();
  const v=JSON.parse(readFileSync(path,'utf8'));
  if(v.schema!==1||!Number.isSafeInteger(v.pid)||v.pid<=0||!validStart(v.start)||!(/^[a-f0-9-]{36}$/).test(v.id)||!['CHECKING','MUTATING','FINISHED'].includes(v.phase))throw Error();
  return v;
 }catch{throw Error('AUTO_UPDATE_LOCK_OWNER_REVIEW_REQUIRED');}
}
function storeOwner(lock,owner,initial=false){
 const path=join(lock,'owner.json');
 if(initial){writeFileSync(path,JSON.stringify(owner),{flag:'wx',mode:0o600});return;}
 const tmp=join(lock,'owner.'+randomUUID()+'.tmp');
 writeFileSync(tmp,JSON.stringify(owner),{flag:'wx',mode:0o600});
 renameSync(tmp,path);
}
export function acquireSupervisorLock(dir,{platform=process.platform,pid=process.pid,probe=windowsProcessStart}={}){
 const lock=join(dir,'automatic-runtime-update.lock');
 if(platform!=='win32'){
  try{mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');throw e;}
  return {markMutating(){},markFinished(){},release(){rmdirSync(lock);},recovered:false};
 }
 const start=probe(pid);
 if(!validStart(start))throw Error('AUTO_UPDATE_OWNER_PROBE_FAILED');
 const owner={schema:1,id:randomUUID(),pid,start,phase:'CHECKING'};
 let recovered=false;
 function stale(v){
  const observed=probe(v.pid);
  if(observed!==null&&!validStart(observed))throw Error('AUTO_UPDATE_OWNER_PROBE_FAILED');
  if(observed===v.start)throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');
  if(v.phase==='MUTATING')throw Error('AUTO_UPDATE_INTERRUPTED_MUTATION_REVIEW_REQUIRED');
 }
 try{mkdirSync(lock,{mode:0o700});}catch(e){
  if(e.code!=='EEXIST')throw e;
  const st=lstatSync(lock);
  if(!st.isDirectory()||st.isSymbolicLink())throw Error('AUTO_UPDATE_LOCK_OWNER_REVIEW_REQUIRED');
  const prior=lockOwner(lock);
  stale(prior);
  assertNoRecovery(dir);
  const marker=join(lock,'reclaim.json');
  try{writeFileSync(marker,owner.id,{flag:'wx',mode:0o600});}catch(e){if(e.code==='EEXIST')throw Error('AUTO_UPDATE_RECLAIM_REVIEW_REQUIRED');throw e;}
  try{
   const current=lockOwner(lock);
   if(current.id!==prior.id||current.phase!==prior.phase)throw Error('AUTO_UPDATE_LOCK_CHANGED');
   stale(current);
   assertNoRecovery(dir);
   // Rename the old generation, never delete another owner's directory.
   renameSync(lock,lock+'.stale.'+owner.id);
   recovered=true;
  }finally{
   try{if(readFileSync(marker,'utf8')===owner.id)unlinkSync(marker);}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  try{mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw Error('AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE');throw e;}
 }
 storeOwner(lock,owner,true);
 const setPhase=phase=>{
  if(lockOwner(lock).id!==owner.id)throw Error('AUTO_UPDATE_LOCK_CHANGED');
  owner.phase=phase;storeOwner(lock,owner);
 };
 return {recovered,markMutating(){setPhase('MUTATING');},markFinished(){setPhase('FINISHED');},release(){
  if(lockOwner(lock).id!==owner.id)throw Error('AUTO_UPDATE_LOCK_CHANGED');
  if(owner.phase==='MUTATING')return; // Preserve ambiguous deployments for owner recovery.
  const released=lock+'.released.'+owner.id;
  renameSync(lock,released);
  unlinkSync(join(released,'owner.json'));
  rmdirSync(released);
 }};
}
export function autoUpdateOnce(dir=configDir()){
 const c=readAutoConfig(dir),pin=readAutoPin(dir),lock=acquireSupervisorLock(dir);
 try{
  assertNoRecovery(dir);
  const previous=pin.commit,target=fetchApproval();
  const oldRoot=releaseRoot(previous);ensureRoot(oldRoot,previous);
  if(target===previous)return {state:'ALREADY_CURRENT',revision:target,stale_lock_recovered:lock.recovered};
  lock.markMutating();
  const root=releaseRoot(target),repo=dirname(dirname(root));
  if(!existsSync(repo)){
   mkdirSync(dirname(repo),{recursive:true});
   git(['clone','--no-checkout','--single-branch','--branch','runtime-approved-v2','--no-tags',REPO,repo]);
   if(git(['rev-parse','refs/remotes/origin/runtime-approved-v2'],repo)!==target)throw Error('AUTO_UPDATE_APPROVAL_CHANGED');
   git(['checkout','--detach',target],repo);
  }
  ensureRoot(root,target);
  git(['merge-base','--is-ancestor',previous,target],root);
  // Only the fixed verified ref may execute code. Recheck before build and before switch.
  if(fetchApproval()!==target)throw Error('AUTO_UPDATE_APPROVAL_CHANGED');
  const env=buildEnvironment(),npm=npmCli();
  command(process.execPath,[npm,'ci'],{cwd:root,env});
  command(process.execPath,[npm,'run','build'],{cwd:root,env});
  if(!existsSync(join(root,'dist','index.js'))||fetchApproval()!==target)throw Error('AUTO_UPDATE_BUILD_OR_APPROVAL_INVALID');
  command(process.execPath,[join(root,'scripts','codepilot.mjs'),'update-v2-auto','--previous-root',oldRoot],{cwd:root,env:{...process.env,CODEPILOT_RELEASE_DRAIN_SSH_TARGET:c.ssh_target,CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:c.ssh_identity},timeout:2400000});
  if(readAutoPin(dir).commit!==target)throw Error('AUTO_UPDATE_PIN_NOT_VERIFIED');
  const journal=JSON.parse(readFileSync(join(dir,'maintenance-deployment-v2.json'),'utf8'));
  if(journal.state!=='COMPLETED'||journal.session?.target_revision!==target)throw Error('AUTO_UPDATE_COMPLETION_UNVERIFIED');
  lock.markFinished();
  return {state:'COMPLETED',revision:target,stale_lock_recovered:lock.recovered};
 }finally{lock.release();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const dir=configDir();
 const record=value=>{if(!existsSync(dir))return;const path=join(dir,'runtime-auto-update-status.json'),temp=path+'.'+randomUUID();writeFileSync(temp,JSON.stringify({...value,observed_at_ms:Date.now()},null,2)+'\n',{flag:'wx',mode:0o600});renameSync(temp,path);};
 try{if(process.argv.length!==2)throw Error('AUTO_UPDATE_ARGUMENTS_INVALID');const result=autoUpdateOnce(dir);record(result);console.log(JSON.stringify(result));}
 catch(e){const code=e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'AUTO_UPDATE_FAILED';try{record({state:'BLOCKED',code});}catch{}console.error(code);process.exitCode=1;}
}
