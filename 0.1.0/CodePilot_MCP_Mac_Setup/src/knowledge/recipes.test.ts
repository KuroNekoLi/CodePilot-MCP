import assert from 'node:assert/strict';import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {requestProjectRegistration,approveProjectRegistration} from '../workspace/registry.js';
import {bindRecipe,lookupRecipes,validateRecipe,recordConfiguration,ingestRuntimeEvidence} from './recipes.js';import {getDatabasePath,openDatabase} from '../memory/tasks.js';
async function fixture(run:(p:string,r:string,adapter:any,remote:any)=>Promise<void>){
 const temp=await mkdtemp(join(tmpdir(),'ppi-recipe-')),prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(temp,'data');
 try{const root=join(temp,'root');await mkdir(root);await writeFile(join(root,'screen.ts'),`class S{constructor(private http:HttpClient){}run(){this.http.post('/one',{});this.http.get('/one');}}`);const p=await approveProjectRegistration((await requestProjectRegistration(root)).request_id,'read_only');
 const remote={request:{name:'test',method:'POST',url:'/one',header:[{key:'Authorization',value:'secret-sentinel-authorization'}],body:{mode:'raw',raw:JSON.stringify({password:'secret-sentinel-password',field:1})}}};let writes=0;const adapter={getRequestRaw:async()=>structuredClone(remote),getCollectionRaw:async()=>({collection:{variable:[]}}),write:async()=>{writes++;throw new Error('No writes allowed');},get writes(){return writes;}};await run(p.project_id,root,adapter,remote);assert.equal(writes,0);
 }finally{if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;await rm(temp,{recursive:true,force:true});}
}
const input={source_path:'screen.ts',environment:'test',collection_uid:'123-collection',request_id:'request'};
test('recipe binding is idempotent, survives queries, and stores no credentials or raw body values',()=>fixture(async(p,r,a)=>{
 const first=await bindRecipe(p,input,a),same=await bindRecipe(p,input,a);assert.equal(first.recipe_id,same.recipe_id);assert.equal(first.configuration_state,'SOURCE_VERIFIED');assert.equal(first.runtime_state,'RUNTIME_UNVERIFIED');assert.equal((await lookupRecipes(p)).recipes.length,1);assert.match(first.body_template,/input_password/);const db=openDatabase();try{const raw=JSON.stringify(db.prepare('SELECT recipe_json FROM ppi_recipes').all());assert.doesNotMatch(raw,/secret-sentinel/);}finally{db.close();}
 assert.equal((await validateRecipe(p,first.recipe_id,a)).remote_state,'UNCHANGED');await assert.rejects(lookupRecipes('unapproved'),/PROJECT_NOT_APPROVED/);
}));
test('environment, method and body variants are isolated; approved configuration readback versions recipes',()=>fixture(async(p,r,a,remote)=>{
 const one=await bindRecipe(p,input,a);await bindRecipe(p,{...input,environment:'other'},a);remote.request.method='GET';await bindRecipe(p,input,a);remote.request.method='POST';remote.request.body.raw=JSON.stringify({field:2});await bindRecipe(p,input,a);assert.equal((await lookupRecipes(p)).recipes.length,4);
 const verified=await recordConfiguration(p,input.source_path,input.collection_uid,input.request_id,a);assert.equal(verified.configuration_state,'CONFIGURATION_VERIFIED');assert.equal(verified.runtime_state,'RUNTIME_UNVERIFIED');assert.ok(verified.revision>1);
}));
test('remote drift and source changes never overwrite the baseline or report runtime verification',()=>fixture(async(p,r,a,remote)=>{
 const one=await bindRecipe(p,input,a);remote.request.header[0].value='changed';assert.equal((await validateRecipe(p,one.recipe_id,a)).reason,'POSTMAN_REMOTE_CHANGED');await assert.rejects(bindRecipe(p,input,a),/PPI_POSTMAN_REMOTE_CHANGED/);assert.equal((await lookupRecipes(p)).recipes[0]?.recipe_id,one.recipe_id);
 await writeFile(join(r,'screen.ts'),`class S{constructor(private http:HttpClient){}run(){this.http.post('/changed',{});}}`);assert.equal((await validateRecipe(p,one.recipe_id,a)).configuration_state,'STALE');
}));
test('missing runtime evidence and HTTP 200 with business failure cannot become runtime verified',()=>fixture(async(p,r,a)=>{
 const recipe=await bindRecipe(p,input,a);assert.equal((await ingestRuntimeEvidence(p,recipe.recipe_id)).runtime_state,'RUNTIME_UNVERIFIED');const failed=await ingestRuntimeEvidence(p,recipe.recipe_id,{id:'fixture-controlled-provider',collect:async()=>({http_status:200,expected_status:200,schema_passed:true,business_passed:false,required_fields_passed:true,downstream_passed:true,environment:'test',observed_at:new Date().toISOString(),evidence_hash:'a'.repeat(64)})});assert.equal(failed.runtime_state,'FAILED');assert.equal((await validateRecipe(p,recipe.recipe_id,a)).runtime_state,'FAILED');
}));

test('malformed and source-stale runtime evidence cannot promote a recipe',()=>fixture(async(p,r,a)=>{
 const recipe=await bindRecipe(p,input,a);
 await assert.rejects(ingestRuntimeEvidence(p,recipe.recipe_id,{id:'fixture-provider',collect:async()=>({} as any)}),/PPI_RUNTIME_EVIDENCE_INVALID/);
 await writeFile(join(r,'screen.ts'),`class S{constructor(private http:HttpClient){}run(){this.http.post('/changed',{});}}`);
 let collected=false;await assert.rejects(ingestRuntimeEvidence(p,recipe.recipe_id,{id:'fixture-provider',collect:async()=>{collected=true;return {} as any;}}),/PPI_SOURCE_UNVERIFIED/);assert.equal(collected,false);
}));
