import {existsSync,readFileSync,writeFileSync,renameSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';

const SHA=/^[a-f0-9]{40}$/;
const filename='runtime-supervisor-state-v3.json';
export function freshState(revision){
 if(!SHA.test(revision??''))throw Error('SUPERVISOR_REVISION_INVALID');
 return {schema:1,revision,desired:'RUNNING',health:{failures:0,next_attempt_ms:0},update:{failures:0,next_attempt_ms:0},last_known_good:null,previous_known_good:null};
}
function validRetry(v){return v&&Number.isSafeInteger(v.failures)&&v.failures>=0&&v.failures<=20&&Number.isSafeInteger(v.next_attempt_ms)&&v.next_attempt_ms>=0&&(v.owned_unhealthy===undefined||Number.isSafeInteger(v.owned_unhealthy)&&v.owned_unhealthy>=0&&v.owned_unhealthy<=20);}
function validGood(v){return v===null||SHA.test(v?.revision??'')&&Number.isSafeInteger(v.verified_at_ms)&&v.verified_at_ms>=0;}
export function readSupervisorState(dir,revision){
 const file=join(dir,filename);
 if(!existsSync(file))return freshState(revision);
 const st=lstatSync(file);
 if(!st.isFile()||st.isSymbolicLink())throw Error('SUPERVISOR_STATE_INVALID');
 const s=JSON.parse(readFileSync(file,'utf8'));
 if(s.schema!==1||!SHA.test(s.revision??'')||!['RUNNING','PAUSED'].includes(s.desired)||!validRetry(s.health)||!validRetry(s.update)||!validGood(s.last_known_good)||!validGood(s.previous_known_good))throw Error('SUPERVISOR_STATE_INVALID');
 if(s.revision!==revision)return {...freshState(revision),desired:s.desired,last_known_good:s.last_known_good,previous_known_good:s.previous_known_good};
 return s;
}
export function writeSupervisorState(dir,state){
 const path=join(dir,filename),tmp=path+'.'+randomUUID();
 writeFileSync(tmp,JSON.stringify(state,null,2)+'\n',{flag:'wx',mode:0o600});
 renameSync(tmp,path);
}
export function setDesired(state,desired){
 if(!['RUNNING','PAUSED'].includes(desired))throw Error('SUPERVISOR_DESIRED_INVALID');
 return {...state,desired,...(desired==='RUNNING'?{health:{failures:0,next_attempt_ms:0},update:{failures:0,next_attempt_ms:0}}:{})};
}
export function retryFailure(state,kind,now=Date.now()){
 if(!['health','update'].includes(kind)||!Number.isSafeInteger(now)||now<0)throw Error('SUPERVISOR_RETRY_INVALID');
 const failures=Math.min(20,state[kind].failures+1);
 return {...state,[kind]:{failures,next_attempt_ms:now+Math.min(900000,60000*2**Math.min(failures-1,4))}};
}
export function retrySuccess(state,kind){return {...state,[kind]:{failures:0,next_attempt_ms:0}};}
export function markKnownGood(state,revision,now=Date.now()){
 if(!SHA.test(revision??'')||!Number.isSafeInteger(now)||now<0)throw Error('SUPERVISOR_REVISION_INVALID');
 if(state.last_known_good?.revision===revision)return state;
 return {...state,revision,previous_known_good:state.last_known_good,last_known_good:{revision,verified_at_ms:now}};
}
export function healthDecision(state,now=Date.now()){
 if(state.desired==='PAUSED')return 'PAUSED';
 return now<state.health.next_attempt_ms?'HEALTH_BACKOFF':'CHECK';
}
export function updateDecision(state,now=Date.now()){
 return now<state.update.next_attempt_ms?'UPDATE_BACKOFF':'CHECK';
}

