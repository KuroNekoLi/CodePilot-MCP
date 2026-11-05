// Read-only GBP/remote acceptance. Writes only CodePilot's own PPI database/report.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {getApprovedProject} from '../dist/workspace/registry.js';
import {projectKnowledge} from '../dist/knowledge/engine.js';
import {queryGraph} from '../dist/knowledge/graph.js';
import {bindRecipe,validateRecipe,fingerprint,ingestRuntimeEvidence} from '../dist/knowledge/recipes.js';
import {digest} from '../dist/knowledge/source.js';
import {PostmanReadAdapter} from '../dist/adapters/postman.js';
const [projectId,reportFile]=process.argv.slice(2);
if(!projectId||!reportFile)throw Error('Usage: node scripts/accept-ppi-gbp.mjs APPROVED_PROJECT_ID REPORT_FILE');
const source='UI_Workspace/src/dev/app/modules/GBPGUI/L1_DCISI_DualCurrencyOutOfPricePointList/L1_DCISI_DualCurrencyOutOfPricePointList.component.ts';
const collectionUid='29290412-937b1749-c852-43e4-8a8b-7d3be5b02743',requestId='29290412-73759baa-d28c-2e12-4a9c-a9409e301522';
const project=await getApprovedProject(projectId);
const git=(args)=>execFileSync('git',['-c','core.fsmonitor=false','-C',project.canonical_root,...args],{encoding:'utf8',maxBuffer:64*1024*1024,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'},stdio:['ignore','pipe','ignore']});
const repositoryFingerprint=()=>fingerprint([git(['rev-parse','HEAD']),git(['status','--porcelain=v1','-z']),git(['diff','--binary','--no-ext-diff','--no-textconv','HEAD','--'])]);
const before=repositoryFingerprint();
const first=await projectKnowledge(projectId,source,{force_refresh:true});
assert.ok(first.api_summary.some(e=>e.method==='POST'&&e.route_template==='/twct-api/dcisi/list-dci-otmbp-setting-4002'));
assert.ok(first.analysis_id.startsWith('ppi_'));assert.equal(first.partial,false);
const second=await projectKnowledge(projectId,source);assert.equal(second.cache_state,'CACHE_HIT');assert.equal(second.metrics.files_analyzed,0);
const childCode=`import {projectKnowledge} from ${JSON.stringify(new URL('../dist/knowledge/engine.js',import.meta.url).href)};const r=await projectKnowledge(process.argv[1],process.argv[2]);console.log(JSON.stringify({analysis_id:r.analysis_id,cache_state:r.cache_state,metrics:r.metrics}));`;
const restarted=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',childCode,projectId,source],{encoding:'utf8',env:process.env}));
assert.equal(restarted.analysis_id,second.analysis_id);assert.equal(restarted.cache_state,'CACHE_HIT');
const graph=await queryGraph(projectId,source);assert.ok(graph.nodes.some(n=>n.kind==='downstream'&&n.label.includes('-s1 POST')));assert.ok(graph.nodes.some(n=>n.kind==='downstream'&&n.label.includes('-s2 GET')));
let sourceBytes=0;for(const dep of second.dependencies)sourceBytes+=(await readFile(project.canonical_root+'/'+dep.path)).length;
let adapter;let writes=0;let stage='postman_connect';
try{
 if(!process.env.CODEPILOT_POSTMAN_COMMAND){process.env.CODEPILOT_POSTMAN_COMMAND='bash';process.env.CODEPILOT_POSTMAN_ARGS_JSON=JSON.stringify([fileURLToPath(new URL('./postman-macos.sh',import.meta.url))]);}
 adapter=await PostmanReadAdapter.connect(projectId);
 const readOnly={getCollectionRaw:(id)=>adapter.getCollectionRaw(id),getRequestRaw:(...args)=>adapter.getRequestRaw(...args),write:async()=>{writes++;throw Error('PPI_ACCEPTANCE_WRITE_FORBIDDEN');}};
 stage='remote_baseline';const remoteBefore=await readOnly.getCollectionRaw(collectionUid),requestBefore=await readOnly.getRequestRaw(collectionUid.replace(/^\d+-/,''),requestId.replace(/^\d+-/,''),collectionUid);
 stage='recipe_bind';const recipe=await bindRecipe(projectId,{source_path:source,environment:'test-collection',collection_uid:collectionUid,request_id:requestId},readOnly);
 stage='recipe_validate';const validation=await validateRecipe(projectId,recipe.recipe_id,readOnly);assert.equal(validation.remote_state,'UNCHANGED');
 const runtime=await ingestRuntimeEvidence(projectId,recipe.recipe_id);assert.equal(runtime.runtime_state,'RUNTIME_UNVERIFIED');
 stage='remote_recheck';const remoteAfter=await readOnly.getCollectionRaw(collectionUid),requestAfter=await readOnly.getRequestRaw(collectionUid.replace(/^\d+-/,''),requestId.replace(/^\d+-/,''),collectionUid);
 assert.equal(fingerprint(remoteBefore),fingerprint(remoteAfter));assert.equal(fingerprint(requestBefore),fingerprint(requestAfter));assert.equal(writes,0);assert.equal(repositoryFingerprint(),before);
 const compactBytes=Buffer.byteLength(JSON.stringify(second));
 const report={observed_at:new Date().toISOString(),project_id:projectId,source,endpoint:'POST {{middlewareBaseUrl}}/twct-api/dcisi/list-dci-otmbp-setting-4002',analysis_id:second.analysis_id,source_mapping:true,graph_nodes:graph.nodes.length,graph_edges:graph.edges.length,downstream:second.downstream.map(n=>n.label),authentication_properties:second.authentication_dependencies.filter(n=>n.kind==='configuration').map(n=>n.label),first:{mode:first.cache_state,...first.metrics},second:{mode:second.cache_state,...second.metrics},restart:restarted,context:{source_bytes:sourceBytes,compact_result_bytes:compactBytes,approximate_context_reduction:1-compactBytes/sourceBytes,basis:'UTF-8 bytes of actually read dependency source versus serialized compact MCP data; not a tokenizer measurement'},postman:{collection_uid:collectionUid,request_id:requestId,recipe_id:recipe.recipe_id,configuration_state:recipe.configuration_state,remote_state:validation.remote_state,runtime_state:runtime.runtime_state,remote_writes:writes,remote_unchanged:true},gbp_repository_unchanged:true,business_http_executions:0,remaining_uncertainty:second.remaining_uncertainty};
 await writeFile(reportFile,JSON.stringify(report,null,2)+'\n',{mode:0o600});console.log(JSON.stringify(report));
}catch(error){console.error(JSON.stringify({stage,error:/^(PPI|POSTMAN|PROJECT)_[A-Z_]+$/.test(error.message)?error.message:'PPI_ACCEPTANCE_FAILED',error_type:error.name,code:typeof error.code==='number'?error.code:null,frames:error.stack?.split('\n').slice(1,4).map(line=>line.trim().replace(/https?:\/\/[^ )]+/g,'[REMOTE]'))}));process.exitCode=1;}finally{await adapter?.close();}
