import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, copyFileSync, writeFileSync, renameSync, mkdirSync, rmdirSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { runOwnedDeployment, journalWriter } from './maintenance-supervisor.mjs';

export function readWorkerJournal(configDir){
 const path=join(configDir,'maintenance-deployment-v2.json');
 if(!existsSync(join(configDir,'release-cutover.lock'))||!existsSync(path))throw Error('NATIVE_DEPLOYMENT_LOCK_REQUIRED');
 const j=JSON.parse(readFileSync(path,'utf8'));
 if(j.schema_version!==2||j.state!=='DEPLOYING'||j.session?.state!=='DEPLOYING'||j.session.scope_type!=='WORKER'||j.session.owner_type!=='ADMIN'||j.session.target_revision!==j.input?.target_revision)throw Error('NATIVE_DEPLOYMENT_SESSION_REQUIRED');
 return j;
}
export function assertWorkerDeployment(snapshot,session,target){
 const scoped=snapshot?.workers?.length===1?snapshot.workers[0]:null;
 const active=scoped?.active_session;
 if(snapshot?.maintenance_protocol!==2||snapshot.global?.admission!=='OPEN'||scoped?.device_id!==session.scope_id||scoped.effective_admission!=='BLOCKED'||active?.session_id!==session.session_id||active.generation!==session.generation||active.deployment_id!==session.deployment_id||active.state!=='DEPLOYING'||active.state_version!==session.state_version||active.target_revision!==target||scoped.leases?.drained!==true||scoped.leases.live_count!==0||snapshot.evaluated_at_ms>=active.deadline_at_ms||snapshot.evaluated_at_ms-active.heartbeat_at_ms>=120000)throw Error('NATIVE_WORKER_DEPLOYMENT_UNVERIFIED');
 return scoped;
}
export function readWorkerRestartJournal(configDir){
 const path=join(configDir,'maintenance-deployment-v2.json');
 if(!existsSync(join(configDir,'release-cutover.lock'))||!existsSync(path))throw Error('NATIVE_RESTART_LOCK_REQUIRED');
 const j=JSON.parse(readFileSync(path,'utf8')),s=j.session;
 if(j.schema_version!==2||j.state!=='DRAINED'||j.pending_request||s?.state!=='DRAINED'||s.scope_type!=='WORKER'||s.owner_type!=='ADMIN'||s.operation_kind!=='MANUAL'||s.reason_code!=='NATIVE_RUNTIME_RESTART'||s.previous_revision!==s.target_revision||s.target_revision!==j.input?.target_revision||s.deployment_id!==j.input?.deployment_id||j.input?.operation_kind!=='MANUAL')throw Error('NATIVE_RESTART_SESSION_REQUIRED');
 return j;
}
export function assertWorkerRestart(snapshot,session,revision){
 const scoped=snapshot?.workers?.length===1?snapshot.workers[0]:null,active=scoped?.active_session;
 if(snapshot?.maintenance_protocol!==2||snapshot.global?.admission!=='OPEN'||scoped?.device_id!==session.scope_id||scoped.effective_admission!=='BLOCKED'||active?.session_id!==session.session_id||active.generation!==session.generation||active.deployment_id!==session.deployment_id||active.state!=='DRAINED'||active.state_version!==session.state_version||active.operation_kind!=='MANUAL'||active.reason_code!=='NATIVE_RUNTIME_RESTART'||active.target_revision!==revision||active.previous_revision!==revision||scoped.leases?.drained!==true||scoped.leases.live_count!==0||scoped.leases.unresolved_publisher!==0||!Number.isFinite(snapshot.evaluated_at_ms)||!Number.isFinite(active.deadline_at_ms)||!Number.isFinite(active.heartbeat_at_ms)||snapshot.evaluated_at_ms>=active.deadline_at_ms||snapshot.evaluated_at_ms-active.heartbeat_at_ms>=120000)throw Error('NATIVE_WORKER_RESTART_UNVERIFIED');
 return scoped;
}
function defaultOwnerConfigDir(env=process.env,platform=process.platform){
 if(platform==='win32')return join(env.APPDATA||join(homedir(),'AppData','Roaming'),'CodePilotMCP');
 if(platform==='darwin')return join(homedir(),'Library','Application Support','CodePilotMCP');
 return null;
}
function readPersistedSshConfig(configDir,platform){
 if(!configDir)return null;
 const readJson=file=>{
  if(!existsSync(file))return null;
  const st=lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||(platform!=='win32'&&((st.mode&0o077)!==0||st.uid!==process.getuid?.())))throw Error('NATIVE_ADMIN_SSH_CONFIG_REQUIRED');
  return JSON.parse(readFileSync(file,'utf8'));
 };
 const policy=readJson(join(configDir,'owner-authorization.json'));
 if(policy&&policy.schema===1&&typeof policy.ssh_target==='string'&&typeof policy.ssh_identity==='string')return {ssh_target:policy.ssh_target,ssh_identity:policy.ssh_identity};
 const auto=readJson(join(configDir,'automatic-runtime-update.json'));
 if(auto&&auto.schema===1&&auto.enabled===true&&typeof auto.ssh_target==='string'&&typeof auto.ssh_identity==='string')return {ssh_target:auto.ssh_target,ssh_identity:auto.ssh_identity};
 return null;
}
export function ownerAdminRequest(env=process.env,spawn=spawnSync,platform=process.platform,options={}){
 let target=env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET,identity=env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY;
 if((!target||!identity)&&(options.configDir||env===process.env)){
  const persisted=readPersistedSshConfig(options.configDir??defaultOwnerConfigDir(env,platform),platform);
  if(persisted){target=target||persisted.ssh_target;identity=identity||persisted.ssh_identity;}
 }
 if(!/^[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(target??'')||typeof identity!=='string'||!isAbsolute(identity))throw Error('NATIVE_ADMIN_SSH_CONFIG_REQUIRED');
 return async request=>{
  const binary=platform==='darwin'?'/usr/bin/ssh':'ssh';
  const keychain=platform==='darwin'?['-o','UseKeychain=yes']:[];
  const r=spawn(binary,['-T',...keychain,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8','-o','IdentitiesOnly=yes','-i',identity,target,'sudo','-n','/usr/local/sbin/codepilot-coordinator-maintenance-v2'],{input:JSON.stringify(request),encoding:'utf8',timeout:20000,maxBuffer:262144,windowsHide:true});
  if(r.error||r.status!==0)throw Error(!r.error&&String(r.stderr).trim()==='MAINTENANCE_SCOPE_CONFLICT'?'MAINTENANCE_SCOPE_CONFLICT':'NATIVE_ADMIN_HELPER_UNAVAILABLE');
  try{return JSON.parse(r.stdout);}catch{throw Error('NATIVE_ADMIN_RESPONSE_INVALID');}
 };
}
export function updateWindowsPin(configDir,root,previousRevision,revision){
 const expected=resolve(homedir(),'Documents','CodePilot-Releases',revision.slice(0,7),'0.1.0','CodePilot_MCP_Mac_Setup');
 if(resolve(root).toLowerCase()!==expected.toLowerCase())throw Error('WINDOWS_APPROVED_RELEASE_PATH_MISMATCH');
 const pin=join(configDir,'approved-windows-release.json');
 const old=JSON.parse(readFileSync(pin,'utf8'));
 if(old.commit!==previousRevision||old.release!==previousRevision.slice(0,7))throw Error('WINDOWS_APPROVED_RELEASE_PIN_MISMATCH');
 const suffix=randomUUID(),temp=pin+'.'+suffix;
 copyFileSync(pin,pin+'.before-'+suffix);
 writeFileSync(temp,JSON.stringify({commit:revision,release:revision.slice(0,7)},null,2)+'\n',{flag:'wx',mode:0o600});
 renameSync(temp,pin);
}
export function runInstaller(script,previousRoot,env=process.env,action='update-v2-install'){
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[script,action,'--previous-root',previousRoot],{env,stdio:'inherit',windowsHide:true});
  child.once('error',()=>reject(Error('NATIVE_WORKER_INSTALL_FAILED')));
  child.once('close',code=>code===0?resolve():reject(Error('NATIVE_WORKER_INSTALL_FAILED')));
 });
}
export async function superviseWorkerRelease({configDir,root,previousRevision,targetRevision,readCentral,observePrevious,observeTarget,install,savePin=()=>{},request=ownerAdminRequest(),restart=false}){
 const central=await readCentral();
 if(central?.maintenance_protocol!==2||central.global?.admission!=='OPEN'||central.workers?.length!==1||central.workers[0]?.effective_admission!=='OPEN')throw Error('NATIVE_WORKER_SCOPE_UNAVAILABLE');
 const scope={type:'WORKER',id:central.workers[0].device_id};
 const lock=join(configDir,'release-cutover.lock');
 mkdirSync(configDir,{recursive:true,mode:0o700});
 try{mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw Error('RELEASE_CUTOVER_LOCKED');throw e;}
 try{
  return await runOwnedDeployment({request,scope,targetRevision,previousRevision,observePrevious,install,restart,writeJournal:journalWriter(configDir),verify:async s=>{
   const proof=await observeTarget();
   if(proof?.revision!==targetRevision||proof.health_ready!==true)throw Error('NATIVE_DEPLOYMENT_TARGET_UNVERIFIED');
   if(restart)assertWorkerRestart(await readCentral(),s,targetRevision);else assertWorkerDeployment(await readCentral(),s,targetRevision);
   await savePin();
   return {...proof,protocol:2,round_trip:true};
  }});
 }finally{rmdirSync(lock);}
}

// First V3->V4 cutover is subordinate to the imported GLOBAL barrier.
// No worker-side action can complete or cancel that global session.
export function assertCutoverWorker(snapshot,sessionId,generation,deviceId){
 const active=snapshot?.global?.active_session;
 const device=snapshot?.workers?.find(w=>w.device_id===deviceId);
 if(snapshot?.maintenance_protocol!==2||snapshot.global.admission!=='BLOCKED'||active?.operation_kind!=='CUTOVER'||active.state!=='RECOVERY_REQUIRED'||active.session_id!==sessionId||active.generation!==generation||active.owner_type!=='ADMIN'||snapshot.central_leases?.drained!==true||snapshot.central_leases.live_count!==0||snapshot.central_leases.unresolved_publisher!==0||device?.effective_admission!=='BLOCKED'||device.leases?.drained!==true)throw Error('NATIVE_CUTOVER_SESSION_UNVERIFIED');
 return device;
}
export async function superviseCutoverWorker({configDir,sessionId,generation,targetRevision,previousRevision,readCentral,readAdmin,observeStopped,install,observeTarget,savePin=()=>{}}){
 if(!/^[a-f0-9]{40}$/.test(targetRevision)||! /^[a-f0-9]{40}$/.test(previousRevision)||targetRevision===previousRevision)throw Error('NATIVE_CUTOVER_TARGET_INVALID');
 const status=await readCentral(),deviceId=status?.workers?.length===1?status.workers[0].device_id:null;
 if(!deviceId)throw Error('NATIVE_CUTOVER_DEVICE_UNVERIFIED');
 assertCutoverWorker(status,sessionId,generation,deviceId);
 assertCutoverWorker(await readAdmin(),sessionId,generation,deviceId);
 const lock=join(configDir,'release-cutover.lock'),journal=join(configDir,'cutover-worker-v2.json');
 mkdirSync(configDir,{recursive:true,mode:0o700});
 try{mkdirSync(lock,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw Error('RELEASE_CUTOVER_LOCKED');throw e;}
 const record=(state,evidence)=>{const temp=journal+'.'+randomUUID();writeFileSync(temp,JSON.stringify({state,session_id:sessionId,generation,device_id:deviceId,target_revision:targetRevision,previous_revision:previousRevision,evidence:evidence??null,observed_at_ms:Date.now()},null,2)+'\n',{flag:'wx',mode:0o600});renameSync(temp,journal);};
 try{
  if(existsSync(journal))throw Error('NATIVE_CUTOVER_JOURNAL_RECONCILE_REQUIRED');
  if(await observeStopped()!==true)throw Error('NATIVE_CUTOVER_OLD_PROCESS_NOT_STOPPED');
  assertCutoverWorker(await readAdmin(),sessionId,generation,deviceId);
  record('INSTALLING');
  try{
   await install({sessionId,generation,deviceId});
   const observed=await observeTarget();
   if(observed?.revision!==targetRevision||observed.health_ready!==true)throw Error('NATIVE_CUTOVER_TARGET_UNVERIFIED');
   assertCutoverWorker(await readCentral(),sessionId,generation,deviceId);
   assertCutoverWorker(await readAdmin(),sessionId,generation,deviceId);
   await savePin();
   const evidence={device_id:deviceId,status:'VERIFIED',target_revision:targetRevision,observed_revision:observed.revision,protocol:2,round_trip:true,old_process_stopped:true};
   record('VERIFIED',evidence);return evidence;
  }catch(e){record('RECOVERY_REQUIRED');throw e;}
 }finally{rmdirSync(lock);}
}
