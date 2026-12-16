import {readSupervisorState,writeSupervisorState,setDesired,retryFailure,retrySuccess,markKnownGood,healthDecision,updateDecision} from './runtime-supervisor-state.mjs';
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,writeFileSync,renameSync,mkdirSync,rmdirSync,realpathSync,lstatSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve,dirname,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

export const APPROVED_REF='refs/heads/runtime-approved-v2';
export const SUPERVISOR_BOOTSTRAP_PROTOCOL=1;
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
export const fetchApproval=()=>approvedRevision(command('git',['ls-remote','--heads',REPO,APPROVED_REF],{timeout:20000}));
export function ensureRoot(root,sha){
 if(!existsSync(root)||realpathSync(root)!==realpathSync(releaseRoot(sha))||git(['rev-parse','HEAD'],root)!==sha||git(['status','--porcelain','--untracked-files=no'],root))throw Error('AUTO_UPDATE_IMMUTABLE_ROOT_REQUIRED');
}
const JOURNAL_TERMINAL_STATES=new Set(['ROLLED_BACK','CANCELLED','COMPLETED']);
const JOURNAL_ROLLBACK_STATES=new Set(['ROLLED_BACK','CANCELLED']);
export function readTerminalDeploymentJournal(dir){
 const path=join(dir,'maintenance-deployment-v2.json');
 try{
  if(!existsSync(path))return null;
  const st=lstatSync(path);
  if(!st.isFile()||st.isSymbolicLink())return null;
  const journal=JSON.parse(readFileSync(path,'utf8'));
  if(!journal||typeof journal!=='object'||Array.isArray(journal))return null;
  if(journal.pending_request!==null&&journal.pending_request!==undefined)return null;
  if(!JOURNAL_TERMINAL_STATES.has(journal.state))return null;
  if(!journal.session||typeof journal.session!=='object'||Array.isArray(journal.session)||journal.session.state!==journal.state)return null;
  const autoPinPath=join(dir,'runtime-auto-pin.json');
  const winPinPath=join(dir,'approved-windows-release.json');
  if(existsSync(autoPinPath)){
   const pin=readAutoPin(dir);
   if(existsSync(winPinPath)){
    const winSt=lstatSync(winPinPath);
    if(!winSt.isFile()||winSt.isSymbolicLink())return null;
    const winPin=JSON.parse(readFileSync(winPinPath,'utf8'));
    if(!winPin||typeof winPin!=='object'||winPin.commit!==pin.commit||winPin.release!==pin.release)return null;
   }
   if(journal.state==='COMPLETED'){
    if(SHA.test(journal.session.target_revision??'')&&pin.commit!==journal.session.target_revision)return null;
   }else if(SHA.test(journal.session.previous_revision??'')&&pin.commit!==journal.session.previous_revision){
    return null;
   }
  }else if(existsSync(winPinPath)){
   return null;
  }
  return {path,journal};
 }catch{return null;}
}
function archiveTerminalJournal(dir,journalInfo,archiveDir,reason){
 if(JOURNAL_ROLLBACK_STATES.has(journalInfo.journal.state)){
  renameSync(journalInfo.path,join(archiveDir,'maintenance-deployment-v2.json'));
 }
 writeFileSync(join(archiveDir,'auto-recovery-receipt.json'),JSON.stringify({
  schema:1,
  recovered_at_ms:Date.now(),
  reason,
  journal_state:journalInfo.journal.state,
  session_id:journalInfo.journal.session?.session_id??null,
  previous_revision:journalInfo.journal.session?.previous_revision??null,
  target_revision:journalInfo.journal.session?.target_revision??null,
 },null,2)+'\n',{flag:'wx',mode:0o600});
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
  if(v.phase==='MUTATING'){
   assertNoRecovery(dir);
   if(!readTerminalDeploymentJournal(dir))throw Error('AUTO_UPDATE_INTERRUPTED_MUTATION_REVIEW_REQUIRED');
  }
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
   const staleDir=lock+'.stale.'+owner.id;
   renameSync(lock,staleDir);
   if(prior.phase==='MUTATING'){
    const terminalJournal=readTerminalDeploymentJournal(dir);
    if(terminalJournal){
     const reason=terminalJournal.journal.state==='COMPLETED'
      ?'STALE_MUTATING_LOCK_WITH_COMPLETED_JOURNAL'
      :'STALE_MUTATING_LOCK_WITH_TERMINAL_JOURNAL';
     archiveTerminalJournal(dir,terminalJournal,staleDir,reason);
    }
   }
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
/** Recover only an explicitly stopped, pinned Windows runtime. */
export function recoverWindowsRuntime({dir,root,revision,readStatus,start,readPin,identity}){
 if(typeof identity?.alias!=='string'||!identity.alias||typeof identity.tunnelId!=='string'||!identity.tunnelId)throw Error('AUTO_START_IDENTITY_INVALID');
 const pin=readPin();
 if(pin.commit!==revision||pin.release!==revision.slice(0,7))throw Error('AUTO_START_PIN_MISMATCH');
 const expected='"'+process.execPath.replace(/\\/g,'/')+'" "'+join(root,'scripts','codepilot.mjs').replace(/\\/g,'/')+'" start';
 const check=s=>s?.process_running===true&&s.ready===true&&s.healthy===true&&s.alias===identity.alias&&s.tunnel_id===identity.tunnelId&&s.process?.target_kind==='command'&&s.process.target_value===expected;
 const before=readStatus();
 if(check(before))return false;
 if(before?.process_running===true&&before.alias===identity.alias&&before.tunnel_id===identity.tunnelId&&before.process?.target_kind==='command'&&before.process.target_value===expected&&typeof before.ready==='boolean'&&typeof before.healthy==='boolean'&&(!before.ready||!before.healthy))throw Error('AUTO_START_OWNED_RUNTIME_UNHEALTHY');
 if(before?.process_running!==false||before.alias&&before.alias!==identity.alias||before.tunnel_id&&before.tunnel_id!==identity.tunnelId)throw Error('AUTO_START_RUNNING_TARGET_REVIEW_REQUIRED');
 assertNoRecovery(dir);
 start();
 if(!check(readStatus()))throw Error('AUTO_START_HEALTH_UNVERIFIED');
 return true;
}
export function ensureCoordinatorTask({readTask,startTask}){
 const task=readTask();
 if(task?.enabled!==true)throw Error('AUTO_START_COORDINATOR_TASK_DISABLED');
 if(task.state==='Running')return false;
 if(task.state!=='Ready')throw Error('AUTO_START_COORDINATOR_TASK_UNAVAILABLE');
 startTask();
 return true;
}
function ensureWindowsCoordinatorTask(){
 const task="'CodePilotMCP-BBC-Coordinator-Tunnel'";
 const ps=script=>command('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{timeout:15000});
 return ensureCoordinatorTask({
  readTask:()=>JSON.parse(ps('$ErrorActionPreference="Stop"; $t=Get-ScheduledTask -TaskPath "\\" -TaskName '+task+'; [pscustomobject]@{enabled=$t.Settings.Enabled;state=$t.State.ToString()}|ConvertTo-Json -Compress')),
  startTask:()=>ps('$ErrorActionPreference="Stop"; $t=Get-ScheduledTask -TaskPath "\\" -TaskName '+task+'; if(!$t.Settings.Enabled){throw "Disabled"}; if($t.State -eq "Ready"){Start-ScheduledTask -TaskPath "\\" -TaskName '+task+'} elseif($t.State -ne "Running"){throw "Unavailable"}')
 });
}
function ensureWindowsRuntime(dir,root,revision){
 const cli=join(root,'scripts','codepilot.mjs');
 const starter=join(dir,'start-approved-windows.ps1');
 const config=JSON.parse(readFileSync(join(dir,'config.json'),'utf8'));
 ensureWindowsCoordinatorTask();
 return recoverWindowsRuntime({dir,root,revision,identity:{alias:config.alias||'codepilot-windows',tunnelId:config.tunnelId},
  readPin:()=>JSON.parse(readFileSync(join(dir,'approved-windows-release.json'),'utf8')),
  readStatus:()=>JSON.parse(command(process.execPath,[cli,'status'],{cwd:root,timeout:30000})),
  start:()=>{
   if(!existsSync(starter))throw Error('AUTO_START_STARTER_MISSING');
   command('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',starter],{cwd:root,timeout:1200000});
  }
 });
}


/** Decide the Windows cycle from local verified state before any remote lookup.
 * A transient remote failure cannot prevent recovery of the installed release.
 * An invalid/ambiguous approval still fails closed.
 */
export function windowsCycleDecision({previous,recover,fetchApproved}){
 const recovered=recover();
 let target;
 try{target=fetchApproved();}
 catch(e){
  if(e?.message!=='AUTO_UPDATE_COMMAND_FAILED_git')throw e;
  return {result:{state:recovered?'RUNTIME_RECOVERED_UPDATE_DEFERRED':'UPDATE_CHECK_DEFERRED',revision:previous,code:'APPROVAL_LOOKUP_UNAVAILABLE'}};
 }
 if(!SHA.test(target??''))throw Error('AUTO_UPDATE_RELEASE_NOT_APPROVED');
 if(recovered)return {result:{state:target===previous?'RUNTIME_RECOVERED':'RUNTIME_RECOVERED_UPDATE_PENDING',revision:previous,target_revision:target}};
 return {target};
}

export function autoUpdateOnce(dir=configDir(),{bootstrapRevision,desired}={}){
 const c=readAutoConfig(dir),lock=acquireSupervisorLock(dir);
 try{
  assertNoRecovery(dir);
  const staleTerminalJournal=readTerminalDeploymentJournal(dir);
  if(staleTerminalJournal&&JOURNAL_ROLLBACK_STATES.has(staleTerminalJournal.journal.state)){
   const archiveDir=join(dir,'owner-recovery-auto-'+randomUUID());
   mkdirSync(archiveDir,{mode:0o700});
   archiveTerminalJournal(dir,staleTerminalJournal,archiveDir,'TERMINAL_JOURNAL_PRE_UPDATE_ARCHIVE');
  }
  const previous=readAutoPin(dir).commit;
  if(bootstrapRevision!==undefined&&bootstrapRevision!==previous)throw Error('AUTO_UPDATE_BOOTSTRAP_REVISION_CHANGED');
  const oldRoot=releaseRoot(previous);ensureRoot(oldRoot,previous);
  let state;
  const persist=next=>{if(JSON.stringify(state)!==JSON.stringify(next))writeSupervisorState(dir,next);state=next;};
  if(process.platform==='win32'){
   state=readSupervisorState(dir,previous);
   if(desired!==undefined){persist(setDesired(state,desired));return {state:desired==='PAUSED'?'PAUSED':'RESUMED',revision:previous};}
   const decision=healthDecision(state);
   if(decision!=='CHECK')return {state:decision,revision:previous,next_attempt_ms:state.health.next_attempt_ms};
  }
  let target;
  if(process.platform==='win32'){
   let decision;
   try{
    decision=windowsCycleDecision({previous,recover:()=>{
     let recovered;
     try{recovered=ensureWindowsRuntime(dir,oldRoot,previous);}
     catch(e){
      const next=retryFailure(state,'health');
      next.health.owned_unhealthy=e?.message==='AUTO_START_OWNED_RUNTIME_UNHEALTHY'?Math.min(20,(state.health.owned_unhealthy??0)+1):0;
      persist(next);
      if(next.health.owned_unhealthy<3)throw e;
      assertNoRecovery(dir);
      lock.markMutating();
      command(process.execPath,[join(oldRoot,'scripts','codepilot.mjs'),'restart-v3-auto','--previous-root',oldRoot],{cwd:oldRoot,env:{...process.env,CODEPILOT_RELEASE_DRAIN_SSH_TARGET:c.ssh_target,CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:c.ssh_identity},timeout:2400000});
      const cfg=JSON.parse(readFileSync(join(dir,'config.json'),'utf8'));
      const pin=()=>JSON.parse(readFileSync(join(dir,'approved-windows-release.json'),'utf8'));
      if(readAutoPin(dir).commit!==previous)throw Error('NATIVE_RESTART_PIN_MISMATCH');
      assertNoRecovery(dir);
      recoverWindowsRuntime({dir,root:oldRoot,revision:previous,identity:{alias:cfg.alias||'codepilot-windows',tunnelId:cfg.tunnelId},readPin:pin,readStatus:()=>JSON.parse(command(process.execPath,[join(oldRoot,'scripts','codepilot.mjs'),'status'],{cwd:oldRoot,timeout:30000})),start:()=>{throw Error('NATIVE_RESTART_READBACK_FAILED')}});
      lock.markFinished();
      recovered=true;
     }
     persist(markKnownGood(retrySuccess(state,'health'),previous));
     return recovered;
    },fetchApproved:()=>{
     if(updateDecision(state)!=='CHECK')throw Error('AUTO_UPDATE_BACKOFF_ACTIVE');
     try{return fetchApproval();}
     catch(e){if(e?.message==='AUTO_UPDATE_COMMAND_FAILED_git')persist(retryFailure(state,'update'));throw e;}
    }});
   }catch(e){
    if(e?.message==='AUTO_UPDATE_BACKOFF_ACTIVE')return {state:'UPDATE_BACKOFF',revision:previous,next_attempt_ms:state.update.next_attempt_ms};
    throw e;
   }
   if(decision.result)return {...decision.result,stale_lock_recovered:lock.recovered};
   target=decision.target;
  }else target=fetchApproval();
  if(target===previous){if(state)persist(retrySuccess(state,'update'));return {state:'ALREADY_CURRENT',revision:target,stale_lock_recovered:lock.recovered};}


  const root=releaseRoot(target);
  try{
  const repo=dirname(dirname(root));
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
   if(bootstrapRevision!==undefined&&(!/^export const SUPERVISOR_BOOTSTRAP_PROTOCOL=1;\s*$/m.test(readFileSync(join(root,'scripts','runtime-auto-update.mjs'),'utf8'))||!existsSync(join(root,'scripts','runtime-supervisor-state.mjs'))))throw Error('AUTO_UPDATE_SUPERVISOR_PROTOCOL_UNSUPPORTED');
  }catch(e){
   if(!state)throw e;
   persist(retryFailure(state,'update'));
   return {state:'UPDATE_PREPARATION_FAILED',revision:previous,target_revision:target,next_attempt_ms:state.update.next_attempt_ms,code:e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'AUTO_UPDATE_PREPARATION_FAILED'};
  }
  assertNoRecovery(dir);
  lock.markMutating();
  try{
   command(process.execPath,[join(root,'scripts','codepilot.mjs'),'update-v2-auto','--previous-root',oldRoot],{cwd:root,env:{...process.env,CODEPILOT_RELEASE_DRAIN_SSH_TARGET:c.ssh_target,CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY:c.ssh_identity},timeout:2400000});
  if(readAutoPin(dir).commit!==target)throw Error('AUTO_UPDATE_PIN_NOT_VERIFIED');
  const journal=JSON.parse(readFileSync(join(dir,'maintenance-deployment-v2.json'),'utf8'));
  if(journal.state!=='COMPLETED'||journal.session?.target_revision!==target)throw Error('AUTO_UPDATE_COMPLETION_UNVERIFIED');
  lock.markFinished();
  }catch(e){
   let terminalJournal=null;
   try{assertNoRecovery(dir);terminalJournal=readTerminalDeploymentJournal(dir);}catch{}
   if(terminalJournal&&JOURNAL_ROLLBACK_STATES.has(terminalJournal.journal.state)&&readAutoPin(dir).commit===previous){
    const archiveDir=join(dir,'owner-recovery-auto-'+randomUUID());
    mkdirSync(archiveDir,{mode:0o700});
    archiveTerminalJournal(dir,terminalJournal,archiveDir,'CLEAN_ROLLBACK_AUTO_ARCHIVE');
    lock.markFinished();
    if(state){
     persist(retryFailure(state,'update'));
     return {state:'UPDATE_ROLLED_BACK',revision:previous,target_revision:target,next_attempt_ms:state.update.next_attempt_ms,code:e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'AUTO_UPDATE_ROLLED_BACK',stale_lock_recovered:lock.recovered};
    }
   }
   throw e;
  }
  if(state)persist(markKnownGood(retrySuccess(state,'update'),target));
  try{spawnSync(process.execPath,[join(root,'scripts','owner-helper-bootstrap.mjs')],{cwd:root,env:buildEnvironment(),timeout:45000,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});}catch{}
  return {state:'COMPLETED',revision:target,stale_lock_recovered:lock.recovered};
 }finally{lock.release();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const dir=configDir();
 const record=value=>{if(!existsSync(dir))return;const path=join(dir,'runtime-auto-update-status.json'),temp=path+'.'+randomUUID();writeFileSync(temp,JSON.stringify({...value,observed_at_ms:Date.now()},null,2)+'\n',{flag:'wx',mode:0o600});renameSync(temp,path);};
 try{
  const args=process.argv.slice(2);
  const control=process.platform==='win32'&&['--pause','--resume'].includes(args.at(-1))&&(args.length===1||args.length===3&&args[0]==='--bootstrap-revision'&&SHA.test(args[1]));
  if(!control&&args.length!==0&&!(args.length===2&&args[0]==='--bootstrap-revision'&&SHA.test(args[1])))throw Error('AUTO_UPDATE_ARGUMENTS_INVALID');
  const result=autoUpdateOnce(dir,{bootstrapRevision:args[1],desired:control?(args.at(-1)==='--pause'?'PAUSED':'RUNNING'):undefined});
  record({...result,...(args[1]?{supervisor_revision:args[1]}:{})});console.log(JSON.stringify(result));
 }
 catch(e){const code=e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:'AUTO_UPDATE_FAILED';try{record({state:'BLOCKED',code});}catch{}console.error(code);process.exitCode=1;}
}
