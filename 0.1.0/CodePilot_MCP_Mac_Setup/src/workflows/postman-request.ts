import {recordConfiguration} from "../knowledge/recipes.js";
import { requireReadiness, materializeReadiness, verifyBoaLoginBinding } from "./readiness.js";
import { unwrapPostman } from "../adapters/postman-shapes.js";
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getDataDirectory } from '../storage.js';
import { getProjectWorkflow } from './gbp.js';

type ObjectData = Record<string, unknown>;
export type RequestAdapter = { getCollectionRaw(id:string):Promise<ObjectData>; getRequestRaw(collection:string,request:string,uid?:string):Promise<ObjectData>; write(name:string,args:ObjectData):Promise<unknown> };
export type RequestTarget = { collection_id:string; collection_uid:string; reference_request_id?:string | undefined; request_id?:string | undefined };
type Plan = { analysis_id?:string; match_mode?:'ctbc_downstream'; version:1; id:string; project_id:string; target:RequestTarget; desired:ObjectData; baseline:Record<string,string>; snapshot_hash?:string; hash_version?:2; preview_fields?:string[]; state:'pending'|'executing'|'verified'; created:number; wire_expected_hashes?:Record<string,string>; verified_at?:number };
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
function canonical(value:unknown):unknown {
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value as ObjectData).sort(([a],[b])=>a.localeCompare(b)).map(([key,entry])=>[key,canonical(entry)]));
 return value;
}
function fieldHash(key:string,value:unknown):string {
 if(key==='events'&&Array.isArray(value))return hash(canonical(value.map((event:Record<string,any>)=>({listen:event.listen,disabled:event.disabled===true,script:{type:event.script?.type??'text/javascript',src:event.script?.src??null,exec:Array.isArray(event.script?.exec)?event.script.exec.join('\n').replace(/\r\n/g,'\n'):String(event.script?.exec??'').replace(/\r\n/g,'\n')}}))));
 return hash(canonical(value));
}
function file(id:string) { if(!/^postman_plan_[a-f0-9]{32}$/.test(id)) throw new Error('POSTMAN_PLAN_ID_INVALID'); return resolve(getDataDirectory(),'postman-plans',`${id}.json`); }
async function save(plan:Plan) { const path=file(plan.id);await mkdir(resolve(path,'..'),{recursive:true,mode:0o700});const temp=`${path}.${randomUUID()}.tmp`;await writeFile(temp,JSON.stringify(plan),{mode:0o600,flag:'wx'});await rename(temp,path); }
export async function readRequestPlan(id:string,projectId:string,options:{verificationOnly?:boolean}={}) {
 const p=JSON.parse(await readFile(file(id),'utf8')) as Plan;
 if(p.project_id!==projectId)throw new Error('POSTMAN_PLAN_PROJECT_MISMATCH');
 if(options.verificationOnly){if(!['executing','verified'].includes(p.state))throw new Error('POSTMAN_PLAN_NOT_STARTED');}
 else if(Date.now()-p.created>600000)throw new Error('POSTMAN_PLAN_EXPIRED');
 return p;
}
export class PostmanRequestVerificationError extends Error {
 constructor(public readonly fields:string[]){super('POSTMAN_REQUEST_VERIFY_FAILED');}
}

export function normalizedRequest(raw:ObjectData):ObjectData {
 raw=unwrapPostman(raw);
 const r=(raw.request && typeof raw.request==='object'?raw.request:raw) as ObjectData;
 const url=r.url as ObjectData|string|undefined; const body=r.body as ObjectData|undefined;
 return {name:raw.name??r.name, method:r.method, url:typeof url==='object'?url.raw:url,headerData:r.headerData??r.header??[],dataMode:r.dataMode??body?.mode,rawModeData:r.rawModeData??body?.raw,events:raw.events??raw.event??r.events??r.event??[],auth:r.auth??null,queryParams:r.queryParams??(typeof url==='object'?url.query:undefined)??[]};
}
function findMatches(raw:ObjectData,method:unknown,url:unknown,exclude?:string,ctbc=false):ObjectData[] { raw=unwrapPostman(raw); const c=(raw.collection??raw) as ObjectData;const variables=(c.variable??[]) as Array<{key:string;value:unknown}>;const canonical=(u:unknown)=>typeof u==='string'?u.replace(/\{\{([^{}]+)\}\}/g,(_,key:string)=>{const v=variables.find(x=>x.key===key)?.value;if(typeof v!=='string')throw new Error('POSTMAN_URL_VARIABLE_UNRESOLVED');return v;}):u;const endpoint=(u:unknown)=>{return canonical(ctbc&&typeof u==='string'?u.split('?')[0]:u);};const found:ObjectData[]=[];const visit=(nodes:unknown)=>{if(!Array.isArray(nodes))return;for(const node of nodes){if(!node||typeof node!=='object')continue;const item=node as ObjectData;if(item.request){const n=normalizedRequest(item);if(item.id!==exclude&&n.method===method&&endpoint(n.url)===endpoint(url))found.push(item);}visit(item.item);}};visit(c.item);return found; }
function directNormalized(data:ObjectData,desired:ObjectData){
 const next={...data};
 if(typeof next.url==='string')next.url=next.url.split('?')[0];
 if(desired.rawModeData===''&&(next.rawModeData===null||next.rawModeData===undefined||next.rawModeData==='')){
  next.rawModeData='';next.dataMode='raw';
 }
 if(Array.isArray(next.queryParams))next.queryParams=next.queryParams.map(q=>({key:q.key,value:q.value??'',enabled:q.enabled!==false&&q.disabled!==true}));
 return next;
}
function directExisting(current:ObjectData,desired:ObjectData){
 if((current.auth&&(current.auth as {type?:string}).type!=='noauth')||!Array.isArray(current.headerData)||current.headerData.some(h=>/^(boa-authentication-token|authorization-ap|x-authorization-ap)$/i.test(String(h.key))))throw new Error('GBP_CTBC_EXISTING_AUTH_REQUIRES_REVIEW');
 const currentKeys=(current.queryParams as Array<{key:string}>??[]).map(q=>q.key).sort();
 const desiredKeys=(desired.queryParams as Array<{key:string}>??[]).map(q=>q.key).sort();
 if(JSON.stringify(currentKeys)!==JSON.stringify(desiredKeys)||desired.rawModeData===''&&current.rawModeData!=='')throw new Error('GBP_CTBC_EXISTING_VARIANT_REQUIRES_REVIEW');
}
export function validateDesired(desired:ObjectData,sourceManaged=false) {
 const allowed=new Set(['name','method','url','headerData','dataMode','rawModeData','events','queryParams','auth']);
 if(Object.keys(desired).some(k=>!allowed.has(k)))throw new Error('POSTMAN_REQUEST_FIELD_UNSUPPORTED');
 if(typeof desired.name!=='string'||!desired.name||!['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(String(desired.method))||typeof desired.url!=='string'||!desired.url)throw new Error('POSTMAN_REQUEST_INVALID');
 const check = (value:unknown):void => {
  if(Array.isArray(value)){for(const entry of value)check(entry);return;}
  if(!value||typeof value!=="object")return;
  const record=value as ObjectData;
  const sensitive=(key:string)=>/password|secret|authorization|token|cookie|api.?key/i.test(key);
  for(const [key,entry] of Object.entries(record)) {
   if(sensitive(key)&&typeof entry==="string"&&entry&&!/^\{\{[^{}]+\}\}$/.test(entry))throw new Error("POSTMAN_LITERAL_SECRET_DENIED");
   if(key==="value"&&sensitive(String(record.key??""))&&typeof entry==="string"&&!/^\{\{[^{}]+\}\}$/.test(entry))throw new Error("POSTMAN_LITERAL_SECRET_DENIED");
   check(entry);
  }
 };
 check(desired);
 if(typeof desired.rawModeData==="string") {let body:unknown;try{body=JSON.parse(desired.rawModeData);}catch{if(/password|secret|authorization|token|cookie|api.?key/i.test(desired.rawModeData))throw new Error("POSTMAN_LITERAL_SECRET_DENIED");}if(body)check(body);}
 const text=JSON.stringify(desired);
 if(text.length>100000||/PMAK-|-----BEGIN .*PRIVATE KEY|\bBasic\s+[A-Za-z0-9+/=]+|\bBearer\s+(?!\{\{)[A-Za-z0-9._-]{8,}/i.test(text))throw new Error('POSTMAN_LITERAL_SECRET_DENIED');
 for(const header of (desired.headerData??[]) as ObjectData[]) if(/authorization|token|cookie|api.key/i.test(String(header.key)) && !/^\{\{[^{}]+\}\}$/.test(String(header.value)))throw new Error('POSTMAN_LITERAL_SECRET_DENIED');
 if(!sourceManaged && desired.events && /console\.|pm\.sendRequest|fetch\(|https?:\/\//i.test(JSON.stringify(desired.events)))throw new Error('POSTMAN_SCRIPT_REQUIRES_REVIEW');
}
/** Merge only source-owned headers/prerequest; preserve user tests, header metadata and unrelated fields. */
export function requestUpdate(current:ObjectData,desired:ObjectData,sourceManaged:boolean,ctbc=false):ObjectData {
 const next={...desired};
 if(sourceManaged){
  const headers=(current.headerData??[]) as ObjectData[];const replacements=(desired.headerData??[]) as ObjectData[];
  for(const h of replacements)if(headers.filter(old=>String(old.key).toLowerCase()===String(h.key).toLowerCase()).length>1)throw new Error('GBP_DUPLICATE_CALLER_HEADER_REQUIRES_REVIEW');
  next.headerData=[...headers.map(old=>{const replacement=replacements.find(h=>String(old.key).toLowerCase()===String(h.key).toLowerCase());return replacement?{...old,...replacement,...(old.disabled===true?{disabled:false}:{})}:old;}),...replacements.filter(h=>!headers.some(old=>String(old.key).toLowerCase()===String(h.key).toLowerCase()))];
  const events=(current.events??[]) as ObjectData[];
  const oldPre=events.filter(e=>e.listen==='prerequest');
  if(oldPre.length>1||oldPre.some(e=>ctbc?fieldHash('events',[e])!==fieldHash('events',desired.events):!/(boa_authentication_token|boa-authentication-token)/.test(JSON.stringify(e))))throw new Error('GBP_EXISTING_PREREQUEST_REQUIRES_REVIEW');
  next.events=[...events.filter(e=>e.listen!=='prerequest'),...desired.events as ObjectData[]];
 }
 return Object.fromEntries(Object.entries(next).filter(([key,value])=>fieldHash(key,current[key])!==fieldHash(key,value)));
}
export async function previewRequest(projectId:string,target:RequestTarget,desired:ObjectData,adapter:RequestAdapter,analysisId?:string) {
 if(!(await getProjectWorkflow(projectId)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');const ready=analysisId?await requireReadiness(projectId,analysisId,desired):undefined;const ctbc=ready?.report.mode==='ctbc_downstream';if(ctbc&&(ready!.input.collection_uid!==target.collection_uid||target.collection_id!==target.collection_uid.replace(/^\d+-/,'')||target.reference_request_id))throw new Error('GBP_REFERENCE_TARGET_MISMATCH');validateDesired(desired,Boolean(analysisId));
 const matches=findMatches(await adapter.getCollectionRaw(target.collection_uid),desired.method,desired.url,target.reference_request_id,ctbc);
 if(matches.length>1)throw new Error('POSTMAN_REQUEST_AMBIGUOUS');
 let requestId=target.request_id;
 if(!requestId && matches.length) {requestId=String(matches[0]!.id??'');if(!requestId)throw new Error('POSTMAN_REQUEST_ID_MISSING');}
 if(requestId && !matches.some(item=>String(item.id)===requestId))throw new Error('POSTMAN_DUPLICATE_REQUEST_TARGET');
 const rawCurrent=requestId?await adapter.getRequestRaw(target.collection_id,requestId,target.collection_uid):undefined;
 const current=rawCurrent?(ctbc?directNormalized(normalizedRequest(rawCurrent),desired):normalizedRequest(rawCurrent)):{};if(rawCurrent&&ctbc)directExisting(current,desired);
 const wire=analysisId?await materializeReadiness(projectId,analysisId,desired):desired;
 const changes=requestId?requestUpdate(current,wire,Boolean(analysisId),ctbc):wire;
 const baseline=Object.fromEntries(Object.keys(desired).map(k=>[k,fieldHash(k,current[k])]));
 const plan:Plan={...(ctbc?{match_mode:'ctbc_downstream' as const}:{}),...(analysisId?{analysis_id:analysisId}:{}),version:1,hash_version:2,id:`postman_plan_${randomUUID().replaceAll('-','')}`,project_id:projectId,target:{...target,...(requestId?{request_id:requestId}:{})},desired,baseline,...(rawCurrent?{snapshot_hash:hash(canonical(unwrapPostman(rawCurrent)))}:{}),preview_fields:Object.keys(changes),state:'pending',created:Date.now()};await save(plan);
 return {plan_id:plan.id,operation:requestId?'update':'create',target:plan.target,fields:Object.keys(changes),unchanged_fields:Object.keys(desired).filter(k=>!Object.hasOwn(changes,k)),method:desired.method,url:desired.url,requires_approval:true};
}
export async function applyRequest(plan:Plan,adapter:RequestAdapter,approved:boolean) {
 if(!approved)throw new Error('POSTMAN_APPROVAL_REQUIRED');
 const lock=await open(`${file(plan.id)}.lock`,'wx',0o600).catch(()=>{throw new Error('POSTMAN_PLAN_BUSY');});
 try{return await applyRequestLocked(await readRequestPlan(plan.id,plan.project_id),adapter,true);}finally{await lock.close();await rm(`${file(plan.id)}.lock`,{force:true});}
}
async function applyRequestLocked(plan:Plan,adapter:RequestAdapter,approved:boolean) {
 if(!approved)throw new Error('POSTMAN_APPROVAL_REQUIRED');if(plan.state!=='pending')throw new Error('POSTMAN_PLAN_NOT_PENDING');
 if(!(await getProjectWorkflow(plan.project_id)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');
 const ctbc=plan.match_mode==='ctbc_downstream';if(plan.analysis_id){const ready=await requireReadiness(plan.project_id,plan.analysis_id,plan.desired);if(ctbc!==(ready.report.mode==='ctbc_downstream'))throw new Error('GBP_READINESS_POLICY_CHANGED');await verifyBoaLoginBinding(ready,adapter);if(ready.input.reference_request_id){const ref=await adapter.getRequestRaw(plan.target.collection_id,ready.input.reference_request_id,plan.target.collection_uid);if(hash(unwrapPostman(ref))!==ready.report.reference_hash)throw new Error('GBP_REFERENCE_CHANGED_REPREVIEW');}}
 let requestId=plan.target.request_id;
 let prior:ObjectData|undefined;
 if(requestId) {const raw=await adapter.getRequestRaw(plan.target.collection_id,requestId,plan.target.collection_uid);prior=ctbc?directNormalized(normalizedRequest(raw),plan.desired):normalizedRequest(raw);if(ctbc)directExisting(prior,plan.desired);if(plan.snapshot_hash&&hash(plan.hash_version===2?canonical(unwrapPostman(raw)):unwrapPostman(raw))!==plan.snapshot_hash)throw new Error('POSTMAN_REMOTE_FIELD_CONFLICT');for(const k of Object.keys(plan.desired))if(fieldHash(k,prior[k])!==plan.baseline[k]&&fieldHash(k,prior[k])!==fieldHash(k,plan.desired[k]))throw new Error('POSTMAN_REMOTE_FIELD_CONFLICT');} else if(findMatches(await adapter.getCollectionRaw(plan.target.collection_uid),plan.desired.method,plan.desired.url,plan.target.reference_request_id,ctbc).length)throw new Error('POSTMAN_REQUEST_APPEARED_REPREVIEW');
 const wireDesired=plan.analysis_id?await materializeReadiness(plan.project_id,plan.analysis_id,plan.desired):plan.desired;
 const patch=prior?requestUpdate(prior,wireDesired,Boolean(plan.analysis_id),ctbc):wireDesired;
 const expected={...prior,...patch};
 plan.wire_expected_hashes=Object.fromEntries(Object.entries(expected).map(([key,value])=>[key,fieldHash(key,value)]));
 plan.state='executing';await save(plan);
 if(Object.keys(patch).length)await adapter.write(requestId?'updateCollectionRequest':'createCollectionRequest',{collectionId:plan.target.collection_id,...(requestId?{requestId}:{}),...patch});
 if(!requestId){const matches=findMatches(await adapter.getCollectionRaw(plan.target.collection_uid),plan.desired.method,plan.desired.url,plan.target.reference_request_id,ctbc);if(matches.length!==1||!matches[0]?.id)throw new Error('POSTMAN_CREATE_VERIFY_AMBIGUOUS');requestId=String(matches[0].id);}
 const verifiedRaw=normalizedRequest(await adapter.getRequestRaw(plan.target.collection_id,requestId,plan.target.collection_uid));const verified=ctbc?directNormalized(verifiedRaw,plan.desired):verifiedRaw;
 const mismatches=Object.keys(expected).filter(key=>fieldHash(key,verified[key])!==plan.wire_expected_hashes![key]);
 if(mismatches.length)throw new PostmanRequestVerificationError(mismatches);
 plan.state='verified';plan.target={...plan.target,request_id:requestId};plan.verified_at=Date.now();await save(plan);const ppi=await recordRecipe(plan,adapter,requestId);return {ppi,status:'configuration_verified',authentication_runtime_verified:false,request_id:requestId,fields:Object.keys(patch)};
}

/** Recover verification only: never call adapter.write or treat an expired approval as permission to write. */
export async function verifyRequest(id:string,projectId:string,adapter:RequestAdapter){
 const lock=await open(`${file(id)}.lock`,'wx',0o600).catch(()=>{throw new Error('POSTMAN_PLAN_BUSY');});
 try{
  const plan=await readRequestPlan(id,projectId,{verificationOnly:true});
  if(!(await getProjectWorkflow(projectId)).matched)throw new Error('GBP_IDENTITY_NOT_PROVEN');
  const raw=await adapter.getCollectionRaw(plan.target.collection_uid);const unwrapped=unwrapPostman(raw);const collection=(unwrapped.collection??unwrapped) as ObjectData;
  if(plan.analysis_id){
   const ready=await requireReadiness(projectId,plan.analysis_id,plan.desired,{verificationOnly:true});
   if(hash({auth:collection.auth,event:collection.event,variable:collection.variable})!==ready.report.collection_context_hash)throw new Error('GBP_COLLECTION_CHANGED_REPREVIEW');if(ready.report.mode==='ctbc_downstream')await verifyBoaLoginBinding(ready,adapter);
   if(ready.input.reference_request_id){const ref=await adapter.getRequestRaw(plan.target.collection_id,ready.input.reference_request_id,plan.target.collection_uid);if(hash(unwrapPostman(ref))!==ready.report.reference_hash)throw new Error('GBP_REFERENCE_CHANGED_REPREVIEW');}
  }
  const ctbc=plan.match_mode==='ctbc_downstream';const matches=findMatches(raw,plan.desired.method,plan.desired.url,plan.target.reference_request_id,ctbc);
  if(matches.length!==1||!matches[0]?.id)throw new Error('POSTMAN_CREATE_VERIFY_AMBIGUOUS');
  const requestId=String(matches[0].id);if(plan.target.request_id&&requestId!==plan.target.request_id)throw new Error('POSTMAN_REMOTE_FIELD_CONFLICT');
  // Historical plans predate stored wire hashes. Re-materialize only with unchanged source/credential evidence.
  const legacy=plan.wire_expected_hashes?undefined:plan.analysis_id?await materializeReadiness(projectId,plan.analysis_id,plan.desired,{verificationOnly:true}):plan.desired;
  const expected=plan.wire_expected_hashes??Object.fromEntries(Object.entries(legacy!).map(([key,value])=>[key,fieldHash(key,value)]));
  const currentRaw=normalizedRequest(await adapter.getRequestRaw(plan.target.collection_id,requestId,plan.target.collection_uid));const current=ctbc?directNormalized(currentRaw,plan.desired):currentRaw;
  const checks=Object.fromEntries(Object.entries(expected).map(([key,value])=>[key,fieldHash(key,current[key])===value]));
  const mismatches=Object.keys(checks).filter(key=>!checks[key]);if(mismatches.length)throw new PostmanRequestVerificationError(mismatches);
  plan.wire_expected_hashes=expected;plan.target={...plan.target,request_id:requestId};plan.state='verified';plan.verified_at=Date.now();await save(plan);
  const ppi=await recordRecipe(plan,adapter,requestId);return {ppi,status:'configuration_verified',authentication_runtime_verified:false,verification_only:true,remote_writes:0,request_id:requestId,fields:Object.keys(expected),checks};
 }finally{await lock.close();await rm(`${file(id)}.lock`,{force:true});}
}

/** Optional persistence must never turn a completed remote write into a retryable failure. */
async function recordRecipe(plan:Plan,adapter:RequestAdapter,requestId:string){
 if(!plan.analysis_id)return {state:'NOT_SOURCE_BOUND'};
 try{const ready=await requireReadiness(plan.project_id,plan.analysis_id,plan.desired,{verificationOnly:true});
  if(ready.report.mode==='ctbc_downstream'||!ready.input.component)return {state:'NOT_RECORDED',reason:'PPI_CTBC_RECIPE_NOT_SUPPORTED'};
  const recipe=await recordConfiguration(plan.project_id,ready.input.component,plan.target.collection_uid,requestId,adapter);
  return {state:'CONFIGURATION_VERIFIED',recipe_id:recipe.recipe_id,runtime_state:'RUNTIME_UNVERIFIED'};
 }catch(error){return {state:'NOT_RECORDED',reason:error instanceof Error&&/^(PPI|GBP|POSTMAN)_[A-Z_]+$/.test(error.message)?error.message:'PPI_PERSISTENCE_FAILED'};}
}
