import {createHash} from 'node:crypto';
import {PostmanReadAdapter} from '../dist/adapters/postman.js';
import {readRequestPlan,normalizedRequest} from '../dist/workflows/postman-request.js';
import {requireReadiness,materializeReadiness} from '../dist/workflows/readiness.js';
const [project,planId]=process.argv.slice(2);if(!project||!planId)throw new Error('Usage: verify-gbp-plan PROJECT_ID PLAN_ID');
process.env.CODEPILOT_POSTMAN_COMMAND='bash';process.env.CODEPILOT_POSTMAN_ARGS_JSON=JSON.stringify([new URL('./postman-macos.sh',import.meta.url).pathname]);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const plan=await readRequestPlan(planId,project);const readiness=await requireReadiness(project,plan.analysis_id,plan.desired);const desired=await materializeReadiness(project,plan.analysis_id,plan.desired);
const adapter=await PostmanReadAdapter.connect(project);
try{
 const raw=await adapter.getCollectionRaw(plan.target.collection_uid);const col=raw.collection??raw;const flat=[];const walk=items=>{for(const item of items??[]){if(item.request)flat.push(item);walk(item.item);}};walk(col.item);
 const vars=new Map((col.variable??[]).map(v=>[v.key,v.value]));const url=v=>v.replace(/\{\{([^{}]+)\}\}/g,(m,k)=>typeof vars.get(k)==='string'?vars.get(k):m);
 const matches=flat.filter(i=>i.id!==readiness.input.reference_request_id&&i.request.method===desired.method&&url(typeof i.request.url==='string'?i.request.url:i.request.url.raw)===url(desired.url));
 if(matches.length!==1)throw new Error('GENERATED_REQUEST_COUNT_NOT_ONE');
 const item=matches[0];const current=normalizedRequest(await adapter.getRequestRaw(plan.target.collection_id,item.id,plan.target.collection_uid));
 const reference=await adapter.getRequestRaw(plan.target.collection_id,readiness.input.reference_request_id,plan.target.collection_uid);
 const headers=desired.headerData.map(h=>({key:h.key,matches:(current.headerData??[]).filter(x=>x.key.toLowerCase()===h.key.toLowerCase()).length===1&&(current.headerData??[]).find(x=>x.key.toLowerCase()===h.key.toLowerCase())?.value===h.value}));
 const events=v=>(v??[]).filter(e=>e.listen==='prerequest').map(e=>({listen:e.listen,type:e.script?.type??'text/javascript',exec:e.script?.exec??[]}));
 const result={plan_id:planId,request_id:item.id,generated_request_count:matches.length,method_matches:current.method===desired.method,url_matches:current.url===desired.url,body_matches:JSON.stringify(JSON.parse(current.rawModeData))===JSON.stringify(JSON.parse(desired.rawModeData)),headers,script_matches:hash(events(current.events))===hash(events(desired.events)),reference_unchanged:hash(reference)===readiness.report.reference_hash,boa_snapshot_not_copied:(current.headerData??[]).find(h=>h.key.toLowerCase()==='boa-authentication-token')?.value==='{{boa_authentication_token}}',runtime_variables:[...new Set(['boa_authentication_token',...[...String(plan.desired.rawModeData).matchAll(/\{\{([^{}]+)\}\}/g)].map(m=>m[1])])],authentication_runtime_verified:false};
 console.log(JSON.stringify(result));
}finally{await adapter.close();}
