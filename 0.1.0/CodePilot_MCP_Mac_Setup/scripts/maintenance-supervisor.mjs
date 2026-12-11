import { existsSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const prefix='/api/v2/maintenance';
const sha=/^[a-f0-9]{40}$|^sha256:[a-f0-9]{64}$/;
const validId=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
export const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export function journalWriter(dir){
 mkdirSync(dir,{recursive:true,mode:0o700});
 const path=join(dir,'maintenance-deployment-v2.json');
 if(existsSync(path)){
  const prior=JSON.parse(readFileSync(path,'utf8'));
  if(!['COMPLETED','NOT_STARTED'].includes(prior.state))throw Error('NATIVE_DEPLOYMENT_RECOVERY_REQUIRED');
 }
 return value=>{
  const temp=path+'.'+randomUUID();
  let fd;
  try{fd=openSync(temp,'wx',0o600);writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fsyncSync(fd);closeSync(fd);fd=undefined;renameSync(temp,path);}
  finally{if(fd!==undefined)closeSync(fd);if(existsSync(temp))unlinkSync(temp);}
 };
}
function sessionMatches(s,input){
 if(!s||s.scope_type!==input.scope.type||s.scope_id!==input.scope.id||s.deployment_id!==input.deployment_id||s.target_revision!==input.target_revision||s.previous_revision!==input.previous_revision||s.owner_type!=='ADMIN'||s.operation_kind!==input.operation_kind||!s.session_id||!s.generation||!Number.isSafeInteger(s.state_version))throw Error('NATIVE_DEPLOYMENT_SESSION_MISMATCH');
 return s;
}
function counts(status,s){
 if(status?.maintenance_protocol!==2)throw Error('NATIVE_MAINTENANCE_PROTOCOL_REQUIRED');
 const scoped=s.scope_type==='GLOBAL'?status.global:s.scope_type==='PUBLISHER'?status.publisher:status.workers?.find(w=>w.device_id===s.scope_id);
 const active=scoped?.active_session;
 if(active?.session_id!==s.session_id||active.generation!==s.generation||active.state_version!==s.state_version)throw Error('NATIVE_DEPLOYMENT_OWNERSHIP_LOST');
 return s.scope_type==='GLOBAL'?status.central_leases:scoped.leases;
}
function receipt(s,phase,observed,now){
 if(!observed||observed.lock_held!==true||observed.revision!==(phase==='INTENT'?s.previous_revision:s.target_revision))throw Error('NATIVE_DEPLOYMENT_TARGET_UNVERIFIED');
 const base={kind:'NATIVE_RECEIPT',phase,receipt_id:randomUUID(),session_id:s.session_id,generation:s.generation,deployment_id:s.deployment_id,scope_type:s.scope_type,scope_id:s.scope_id,target_revision:s.target_revision,observed_revision:observed.revision,observed_at_ms:now(),lock_held:true};
 if(phase==='INTENT')return base;
 if(observed.health_ready!==true||observed.protocol!==2||observed.round_trip!==true||(s.scope_type==='GLOBAL'&&(observed.mounts_verified!==true||observed.unrelated_services_verified!==true)))throw Error('NATIVE_DEPLOYMENT_TARGET_UNVERIFIED');
 return {...base,health_ready:true,protocol:2,round_trip:true,...(s.scope_type==='GLOBAL'?{mounts_verified:true,unrelated_services_verified:true}:{})};
}
// Caller holds an exclusive host mutex for the entire invocation. No remote
// commands are accepted in input: adapters are fixed owner-installed code.
export async function runOwnedDeployment({request,scope,targetRevision,previousRevision,observePrevious,install,verify,writeJournal,now=Date.now,sleep=delay,pollMs=5000,heartbeatMs=30000,restart=false}){
 if(!scope||!['GLOBAL','WORKER','PUBLISHER'].includes(scope.type)||!validId.test(scope.id)||scope.type==='GLOBAL'&&scope.id!=='GLOBAL'||scope.type==='PUBLISHER'&&scope.id!=='PUBLISHER'||!sha.test(targetRevision)||!sha.test(previousRevision)||(restart?(scope.type!=='WORKER'||targetRevision!==previousRevision):targetRevision===previousRevision))throw Error('NATIVE_DEPLOYMENT_ARGUMENTS_INVALID');
 const input={scope,operation_kind:restart?'MANUAL':'DEPLOY',reason_code:restart?'NATIVE_RUNTIME_RESTART':'NATIVE_RELEASE',deployment_id:randomUUID(),target_revision:targetRevision,previous_revision:previousRevision};
 let s, lastHeartbeat=0, pending, pulseError, timer, pendingRequest;
 const record=(state,extra={})=>writeJournal({schema_version:2,state,input,session:s??null,updated_at_ms:now(),pending_request:pendingRequest??null,...extra});
 const get=path=>request({method:'GET',path:prefix+path});
 const post=(path,body,key)=>request({method:'POST',path:prefix+path,key,body});
 const transition=async(action,evidence)=>{
  const key=randomUUID();
  pendingRequest={action,key,...(evidence?{evidence}:{})};record('TRANSITION_REQUESTED');
  s=sessionMatches(await post('/sessions/'+s.session_id+'/transition',{generation:s.generation,expected_state_version:s.state_version,action,...(evidence?{evidence}:{})},key),input);
  pendingRequest=undefined;lastHeartbeat=now();record(s.state);
 };
 const heartbeat=async()=>{
  const result=await post('/sessions/'+s.session_id+'/heartbeat',{generation:s.generation,expected_state_version:s.state_version},randomUUID());
  if(result.session_id!==s.session_id||result.generation!==s.generation||result.state_version!==s.state_version)throw Error('NATIVE_DEPLOYMENT_OWNERSHIP_LOST');
  lastHeartbeat=now();
 };
 const stopPulse=async()=>{if(timer)clearInterval(timer);if(pending)await pending;if(pulseError)throw pulseError;};
 try{
  const old=await observePrevious();
  if(old?.revision!==previousRevision||old.lock_held!==true)throw Error('NATIVE_DEPLOYMENT_PREVIOUS_TARGET_UNVERIFIED');
  const beginKey=randomUUID();pendingRequest={action:'begin',key:beginKey};record('BEGIN_REQUESTED');
  s=sessionMatches(await post('/sessions',input,beginKey),input);pendingRequest=undefined;lastHeartbeat=now();record(s.state);
  for(;;){
   if(now()>=s.deadline_at_ms)throw Error('NATIVE_DEPLOYMENT_DRAIN_TIMEOUT');
   const c=counts(await get('/status'),s);
   if(c?.drained===true&&c.live_count===0&&c.unresolved_publisher===0)break;
   if(now()-lastHeartbeat>=heartbeatMs)await heartbeat();
   await sleep(pollMs);
  }
  await transition('observe-drain');
  if(!restart)await transition('begin-deploy',receipt(s,'INTENT',await observePrevious(),now));
  timer=setInterval(()=>{if(!pending&&!pulseError)pending=heartbeat().catch(e=>{pulseError=e;}).finally(()=>{pending=undefined;});},heartbeatMs);
  timer.unref?.();
  // The native installer independently rechecks the same session before switching.
  await install(s);
  const proof=await verify(s);
  await stopPulse();
  if(restart){
   // Same immutable revision, no deployment or pin changes. Complete the
   // manual drain only after verified native runtime readback.
   receipt(s,'VERIFIED',proof,now);
   await transition('complete',{kind:'NO_SIDE_EFFECTS'});
  }else{
   await transition('verify-deploy',receipt(s,'VERIFIED',proof,now));
   await transition('complete');
  }
  if(s.state!=='COMPLETED')throw Error('NATIVE_DEPLOYMENT_COMPLETION_UNVERIFIED');
  return s;
 }catch(error){
  if(timer)clearInterval(timer);
  if(pending)await pending;
  const code=error instanceof Error&&/^[A-Z0-9_]{1,100}$/.test(error.message)?error.message:'NATIVE_DEPLOYMENT_FAILED';
  // A definite rejection of begin has no side effect; an ambiguous response must survive.
  if(!s&&(!pendingRequest||pendingRequest.action==='begin'&&code==='MAINTENANCE_SCOPE_CONFLICT')){
   pendingRequest=undefined;record('NOT_STARTED',{error_code:code});
  }else{
   if(s&&!pendingRequest&&!['COMPLETED','ROLLED_BACK','CANCELLED','RECOVERY_REQUIRED'].includes(s.state)){
    try{await transition('request-recovery');}catch{/* retain pending request for reconciliation */}
   }
   record('RECOVERY_REQUIRED',{error_code:code});
  }
  throw error;
 }
}
