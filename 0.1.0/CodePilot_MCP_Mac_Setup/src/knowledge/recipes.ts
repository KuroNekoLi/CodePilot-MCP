import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import {getApprovedProject} from '../workspace/registry.js';
import {normalizedRequest,type RequestAdapter} from '../workflows/postman-request.js';
import {unwrapPostman} from '../adapters/postman-shapes.js';
import {identifier,hash,path} from './model.js';
import {digest} from './source.js';
import {withKnowledgeDatabase} from './store.js';
import {projectKnowledge} from './engine.js';
const ref=z.string().regex(/^[\w.-]{1,200}$/);
const recipeSchema=z.strictObject({
 recipe_id:z.string().regex(/^recipe_[a-f0-9]{32}$/),revision:z.number().int().min(1),source_path:path,analysis_id:z.string().regex(/^ppi_[a-f0-9]{32}$/),
 environment:ref,method:z.enum(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']),url:z.string().max(600),body_variant:hash,
 body_template:z.string().max(100000),header_names:z.array(ref).max(100),credential_strategy:z.literal('existing_readiness_runtime_acquisition'),
 collection_uid:ref,request_id:ref,remote_fingerprint:hash,context_fingerprint:hash,
 configuration_state:z.enum(['SOURCE_VERIFIED','CONFIGURATION_VERIFIED','STALE','FAILED','UNKNOWN']),runtime_state:z.enum(['RUNTIME_UNVERIFIED','RUNTIME_VERIFIED','FAILED','STALE']),
 created_at:z.string().datetime(),
});
export type Recipe=z.infer<typeof recipeSchema>;
const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;
export const fingerprint=(value:unknown)=>digest(JSON.stringify(canonical(value)));
const remoteHash=(value:Record<string,unknown>)=>fingerprint(normalizedRequest(value));
function contextHash(raw:Record<string,unknown>){const unwrapped=unwrapPostman(raw),collection=(unwrapped.collection??unwrapped) as Record<string,unknown>;return fingerprint({auth:collection.auth,event:collection.event,variable:collection.variable});}
function template(value:unknown,parts:string[]=[],depth=0):unknown{
 if(depth>12)throw new Error('PPI_RECIPE_BODY_BUDGET_EXCEEDED');
 if(Array.isArray(value)){if(value.length>500)throw new Error('PPI_RECIPE_BODY_BUDGET_EXCEEDED');return value.map((v,i)=>template(v,[...parts,String(i)],depth+1));}
 if(value&&typeof value==='object'){if(Object.keys(value).length>500)throw new Error('PPI_RECIPE_BODY_BUDGET_EXCEEDED');return Object.fromEntries(Object.entries(value).map(([key,v])=>{if(!/^[\w.-]{1,100}$/.test(key))throw new Error('PPI_RECIPE_BODY_KEY_INVALID');return [key,template(v,[...parts,key],depth+1)];}));}
 return '{{input_'+parts.join('_')+'}}';
}
function decode(raw:string):Recipe{let data:unknown;try{data=JSON.parse(raw);}catch{throw new Error('PPI_DATABASE_CORRUPT');}const parsed=recipeSchema.safeParse(data);if(!parsed.success)throw new Error('PPI_DATABASE_CORRUPT');return parsed.data;}
async function list(projectId:string):Promise<Recipe[]>{
 const p=await getApprovedProject(projectId);return withKnowledgeDatabase(db=>(db.prepare(`SELECT recipe_json FROM ppi_recipes r WHERE project_id=? AND root_identity=? AND approval_id=? AND revision=(SELECT max(revision) FROM ppi_recipes q WHERE q.project_id=r.project_id AND q.root_identity=r.root_identity AND q.approval_id=r.approval_id AND q.recipe_key=r.recipe_key) ORDER BY created_at DESC LIMIT 201`).all(projectId,p.canonical_root,p.approval_id) as Array<{recipe_json:string}>).map(r=>decode(r.recipe_json)));
}
async function append(projectId:string,recipe:Recipe,expectedRevision:number,configurationEvidence=false){
 const p=await getApprovedProject(projectId),parsed=recipeSchema.safeParse(recipe);if(!parsed.success)throw new Error('PPI_RECIPE_INVALID');
 const key=fingerprint([recipe.environment,recipe.source_path,recipe.method,recipe.url,recipe.body_variant,recipe.collection_uid,recipe.request_id]);
 return withKnowledgeDatabase(db=>db.transaction(()=>{
  const previous=db.prepare('SELECT max(revision) AS revision FROM ppi_recipes WHERE project_id=? AND root_identity=? AND approval_id=? AND recipe_key=?').get(projectId,p.canonical_root,p.approval_id,key) as {revision:number|null};
  if((previous.revision??0)!==expectedRevision)throw new Error('PPI_CONCURRENT_UPDATE');
  db.prepare('INSERT INTO ppi_recipes VALUES(?,?,?,?,?,?,?,?)').run(recipe.recipe_id,projectId,p.canonical_root,p.approval_id,key,recipe.revision,JSON.stringify(parsed.data),recipe.created_at);
  if(configurationEvidence)db.prepare('INSERT INTO ppi_validation_records(recipe_id,kind,state,environment,evidence_hash,provider,created_at) VALUES(?,?,?,?,?,?,?)').run(recipe.recipe_id,'configuration','CONFIGURATION_VERIFIED',recipe.environment,recipe.remote_fingerprint,'existing_postman_readback',recipe.created_at);
  return parsed.data;
 }).immediate());
}
export async function lookupRecipes(projectId:string,query:{source_path?:string;environment?:string;method?:string;url?:string;body_variant?:string;limit?:number}={}){
 const limit=query.limit??20;if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('PPI_RECIPE_QUERY_INVALID');
 const all=await list(projectId);const recipes=all.filter(r=>Object.entries(query).every(([key,value])=>key==='limit'||value===undefined||r[key as keyof Recipe]===value));
 return {recipes:recipes.slice(0,limit),truncated:recipes.length>limit||all.length>200};
}

/** Read-only remote baseline. Merely finding a request is not configuration verification. */
export async function bindRecipe(projectId:string,input:{source_path:string;environment:string;collection_uid:string;request_id:string},adapter:RequestAdapter,verifiedReadback=false){
 for(const v of [input.environment,input.collection_uid,input.request_id])if(!ref.safeParse(v).success)throw new Error('PPI_RECIPE_INVALID');
 const knowledge=await projectKnowledge(projectId,input.source_path);
 if(!knowledge.analysis_id?.startsWith('ppi_')||knowledge.cache_state==='STALE'||knowledge.partial)throw new Error('PPI_SOURCE_UNVERIFIED');
 const raw=await adapter.getRequestRaw(input.collection_uid.replace(/^\d+-/,''),input.request_id.replace(/^\d+-/,''),input.collection_uid),normalized=normalizedRequest(raw);
 const method=String(normalized.method),remoteUrl=String(normalized.url);let logicalUrl=remoteUrl;
 const collection=await adapter.getCollectionRaw(input.collection_uid);
 const c=unwrapPostman(collection),context=(c.collection??c) as Record<string,unknown>;
 const match=knowledge.api_summary.find(e=>{
  if(e.method!==method||!e.route_template)return false;
  const expected=(e.base_variable?'{{'+e.base_variable+'}}':'')+e.route_template;
  if(remoteUrl===expected||remoteUrl===expected.replace(/\{\{(\w+)\}\}/g,'${$1}')){logicalUrl=expected;return true;}
  const variables=Array.isArray(context.variable)?context.variable as Array<{key?:string;value?:unknown}>:[];
  const base=variables.find(v=>v.key===e.base_variable)?.value;
  if(typeof base==='string'&&base&&remoteUrl===base+e.route_template){logicalUrl=expected;return true;}return false;
 });
 if(!match)throw new Error('PPI_POSTMAN_SOURCE_MISMATCH');
 let body:unknown={};const rawBody=normalized.rawModeData;if(typeof rawBody==='string'&&rawBody){if(rawBody.length>100000)throw new Error('PPI_RECIPE_BODY_BUDGET_EXCEEDED');try{body=JSON.parse(rawBody);}catch{throw new Error('PPI_RECIPE_BODY_NOT_JSON');}}
 const body_variant=fingerprint(body),existing=(await lookupRecipes(projectId,{source_path:input.source_path,environment:input.environment,method,url:logicalUrl,body_variant,limit:100})).recipes.find(r=>r.collection_uid===input.collection_uid&&r.request_id===input.request_id);
 const remote_fingerprint=remoteHash(raw),context_fingerprint=contextHash(collection);
 if(existing){const changed=existing.remote_fingerprint!==remote_fingerprint||existing.context_fingerprint!==context_fingerprint;if(changed&&!verifiedReadback)throw new Error('PPI_POSTMAN_REMOTE_CHANGED');if(!changed&&existing.analysis_id===knowledge.analysis_id)return existing;}
 const headerNames=(Array.isArray(normalized.headerData)?normalized.headerData:[]).map(h=>String((h as {key?:string}).key??'')).filter(v=>ref.safeParse(v).success);
 const recipe:Recipe={recipe_id:'recipe_'+randomUUID().replaceAll('-',''),revision:(existing?.revision??0)+1,source_path:input.source_path,analysis_id:knowledge.analysis_id,
  environment:input.environment,method:method as Recipe['method'],url:logicalUrl,body_variant,body_template:JSON.stringify(template(body)),header_names:headerNames,
  credential_strategy:'existing_readiness_runtime_acquisition',collection_uid:input.collection_uid,request_id:input.request_id,remote_fingerprint,context_fingerprint,
  configuration_state:'SOURCE_VERIFIED',runtime_state:'RUNTIME_UNVERIFIED',created_at:new Date().toISOString()};
 return append(projectId,recipe,existing?.revision??0);
}
export async function validateRecipe(projectId:string,recipeId:string,adapter?:RequestAdapter):Promise<Recipe & {remote_state?:string;reason?:string}>{
 const recipe=(await list(projectId)).find(r=>r.recipe_id===recipeId);if(!recipe)throw new Error('PPI_RECIPE_NOT_FOUND');
 const runtime=withKnowledgeDatabase(db=>db.prepare("SELECT state FROM ppi_validation_records WHERE recipe_id=? AND kind='runtime' AND environment=? ORDER BY id DESC LIMIT 1").get(recipe.recipe_id,recipe.environment)) as {state:Recipe['runtime_state']}|undefined;
 if(runtime)recipe.runtime_state=runtime.state;
 const knowledge=await projectKnowledge(projectId,recipe.source_path,{validate_only:true});
 if(knowledge.cache_state!=='CACHE_HIT'||knowledge.analysis_id!==recipe.analysis_id)return {...recipe,configuration_state:'STALE',runtime_state:'STALE',reason:'SOURCE_OR_DEPENDENCY_CHANGED'};
 if(!adapter)return {...recipe,remote_state:'NOT_CHECKED',runtime_state:'RUNTIME_UNVERIFIED'};
 const raw=await adapter.getRequestRaw(recipe.collection_uid.replace(/^\d+-/,''),recipe.request_id.replace(/^\d+-/,''),recipe.collection_uid),collection=await adapter.getCollectionRaw(recipe.collection_uid);
 if(remoteHash(raw)!==recipe.remote_fingerprint||contextHash(collection)!==recipe.context_fingerprint)return {...recipe,configuration_state:'STALE',runtime_state:'STALE',reason:'POSTMAN_REMOTE_CHANGED'};
 return {...recipe,remote_state:'UNCHANGED'};
}
/** Internal hook after the existing workflow has already verified every requested field. */
export async function recordConfiguration(projectId:string,sourcePath:string,collectionUid:string,requestId:string,adapter:RequestAdapter){
 const recipe=await bindRecipe(projectId,{source_path:sourcePath,environment:collectionUid,collection_uid:collectionUid,request_id:requestId},adapter,true);
 const verified={...recipe,recipe_id:'recipe_'+randomUUID().replaceAll('-',''),revision:recipe.revision+1,configuration_state:'CONFIGURATION_VERIFIED' as const,created_at:new Date().toISOString()};
 return append(projectId,verified,recipe.revision,true);
}
const runtimeEvidenceSchema=z.strictObject({http_status:z.number().int().min(100).max(599),expected_status:z.number().int().min(100).max(599),schema_passed:z.boolean(),business_passed:z.boolean(),required_fields_passed:z.boolean(),downstream_passed:z.boolean(),environment:ref,observed_at:z.string().datetime(),evidence_hash:hash});
export type RuntimeEvidence=z.infer<typeof runtimeEvidenceSchema>;
export interface ValidationEvidenceProvider { readonly id:string; collect(recipe:Readonly<Recipe>):Promise<RuntimeEvidence>; }
/** No default provider and no MCP tool accepts claimed runtime success. */
export async function ingestRuntimeEvidence(projectId:string,recipeId:string,provider?:ValidationEvidenceProvider){
 const recipe=(await list(projectId)).find(r=>r.recipe_id===recipeId);if(!recipe)throw new Error('PPI_RECIPE_NOT_FOUND');
 if(!provider)return {runtime_state:'RUNTIME_UNVERIFIED',reason:'MISSING_RUNTIME_EVIDENCE'};
 if(!identifier.safeParse(provider.id).success)throw new Error('PPI_VALIDATION_PROVIDER_INVALID');
 const before=await projectKnowledge(projectId,recipe.source_path,{validate_only:true});
 if(before.cache_state!=='CACHE_HIT'||before.analysis_id!==recipe.analysis_id)throw new Error('PPI_SOURCE_UNVERIFIED');
 const parsed=runtimeEvidenceSchema.safeParse(await provider.collect(Object.freeze({...recipe})));
 if(!parsed.success)throw new Error('PPI_RUNTIME_EVIDENCE_INVALID');
 const evidence=parsed.data;
 if(!(await list(projectId)).some(r=>r.recipe_id===recipeId))throw new Error('PPI_RECIPE_NOT_FOUND');
 const after=await projectKnowledge(projectId,recipe.source_path,{validate_only:true});
 if(after.cache_state!=='CACHE_HIT'||after.analysis_id!==recipe.analysis_id)throw new Error('PPI_SOURCE_UNVERIFIED');
 if(Date.parse(evidence.observed_at)<Date.parse(recipe.created_at)||Date.parse(evidence.observed_at)>Date.now()+60000)throw new Error('PPI_RUNTIME_EVIDENCE_INVALID');
 if(evidence.environment!==recipe.environment||!hash.safeParse(evidence.evidence_hash).success||!Number.isFinite(Date.parse(evidence.observed_at)))throw new Error('PPI_RUNTIME_EVIDENCE_INVALID');
 const state=evidence.http_status===evidence.expected_status&&evidence.schema_passed&&evidence.business_passed&&evidence.required_fields_passed&&evidence.downstream_passed?'RUNTIME_VERIFIED':'FAILED';
 withKnowledgeDatabase(db=>db.prepare('INSERT INTO ppi_validation_records(recipe_id,kind,state,environment,evidence_hash,provider,created_at) VALUES(?,?,?,?,?,?,?)').run(recipe.recipe_id,'runtime',state,recipe.environment,evidence.evidence_hash,provider.id,evidence.observed_at));return {runtime_state:state};
}
