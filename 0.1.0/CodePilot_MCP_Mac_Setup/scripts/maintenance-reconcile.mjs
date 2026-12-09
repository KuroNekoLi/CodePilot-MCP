import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownerAdminRequest } from './worker-native-deployment.mjs';
const prefix='/api/v2/maintenance';
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const terminal=s=>['COMPLETED','ROLLED_BACK','CANCELLED'].includes(s);
function matches(s,input){return s&&s.deployment_id===input.deployment_id&&s.scope_type===input.scope.type&&s.scope_id===input.scope.id&&s.target_revision===input.target_revision&&s.previous_revision===input.previous_revision;}
export async function reconcileDeploymentJournal(j,request){
 if(j?.schema_version!==2||!j.input?.deployment_id||!j.input.scope||!['GLOBAL','WORKER'].includes(j.input.scope.type))throw Error('RECOVERY_JOURNAL_INVALID');
 let prior=j.session, pending=j.pending_request, operation=null;
 const get=path=>request({method:'GET',path:prefix+path});
 if(pending){
  if(!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(pending.key))throw Error('RECOVERY_JOURNAL_INVALID');
  const body=pending.body??(pending.action==='begin'?j.input:prior?{generation:prior.generation,expected_state_version:prior.state_version,action:pending.action,...(pending.evidence?{evidence:pending.evidence}:{})}:null);
  if(!body)throw Error('RECOVERY_JOURNAL_INVALID');
  const found=await get('/operations/'+pending.key);
  if(found.found===true){
   if(found.request_hash!==hash(body)||!matches(found.response,j.input))throw Error('RECOVERY_OPERATION_MISMATCH');
   prior=found.response;operation='COMMITTED';
  }else if(found.found===false){operation='NOT_FOUND';}
  else throw Error('RECOVERY_OPERATION_UNKNOWN');
 }
 const status=await get('/status');
 if(status?.maintenance_protocol!==2)throw Error('NATIVE_MAINTENANCE_PROTOCOL_REQUIRED');
 if(!prior){
  const active=j.input.scope.type==='GLOBAL'?status.global?.active_session:status.workers?.find(w=>w.device_id===j.input.scope.id)?.active_session;
  if(matches(active,j.input))prior=active;
  else return {authority:'vps-coordinator',state:'UNRESOLVED',operation,next_action:'VERIFY_NO_PRIOR_SIDE_EFFECTS',mutation_performed:false};
 }
 if(!matches(prior,j.input))throw Error('RECOVERY_SESSION_MISMATCH');
 const current=await get('/sessions/'+prior.session_id);
 if(!matches(current,j.input))throw Error('RECOVERY_SESSION_MISMATCH');
 return {authority:'vps-coordinator',operation,state:current.state,session_id:current.session_id,generation:current.generation,state_version:current.state_version,generation_changed:current.generation!==prior.generation,next_action:terminal(current.state)?'VERIFY_NATIVE_TARGET_AND_CLOSE_JOURNAL':current.state==='RECOVERY_REQUIRED'?'VERIFY_NATIVE_EVIDENCE_AND_ADMIN_TAKEOVER':'VERIFY_OWNER_AND_HOST_STATE',mutation_performed:false};
}
async function main(){
 if(process.argv.length!==3)throw Error('Usage: node scripts/maintenance-reconcile.mjs JOURNAL_PATH');
 const journal=JSON.parse(readFileSync(resolve(process.argv[2]),'utf8'));
 console.log(JSON.stringify(await reconcileDeploymentJournal(journal,ownerAdminRequest()),null,2));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
