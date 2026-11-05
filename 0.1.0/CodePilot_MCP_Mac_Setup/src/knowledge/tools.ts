import type {McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';
import {projectKnowledge} from './engine.js';
import {queryGraph,knowledgeStats} from './graph.js';
import {budgetSchema,path} from './model.js';
import {lookupRecipes,bindRecipe,validateRecipe} from './recipes.js';
import {PostmanReadAdapter} from '../adapters/postman.js';
const output=z.strictObject({ok:z.boolean(),data:z.unknown().optional(),error:z.strictObject({code:z.string()}).optional()});
async function result(action:()=>Promise<unknown>){try{const structuredContent={ok:true,data:await action()};return {content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent};}catch(e){const code=e instanceof Error&&/^(PPI|PROJECT|PATH|SENSITIVE|POSTMAN)_[A-Z_]+$/.test(e.message)?e.message:'PPI_OPERATION_FAILED';const structuredContent={ok:false,error:{code}};return {content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent,isError:true};}}
export function registerKnowledgeTools(server:McpServer){
 server.registerTool('project_knowledge',{
  title:'Query and validate persistent project API knowledge',description:'Approved projects only. Lookup validates dependency content/Git before reuse; refresh forces bounded reanalysis. Graph/impact return persisted evidence with explicit unvalidated state. No business HTTP or Postman writes. Cache failure falls back to fresh bounded analysis. Unresolved dynamic URLs never authorize request generation.',
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),action:z.enum(['lookup','validate','refresh','graph','impact','stats']),source_path:path.optional(),changed_paths:z.array(path).max(500).optional(),limit:z.number().int().min(1).max(500).default(100),budget:budgetSchema.optional()}),outputSchema:output,
 },async({project_id,action,source_path,changed_paths,limit,budget},context)=>result(async()=>{
  if(action==='stats')return knowledgeStats(project_id);if(!source_path)throw new Error('PPI_SOURCE_PATH_REQUIRED');
  if(action==='graph'||action==='impact')return queryGraph(project_id,source_path,changed_paths??[],limit,budget?.max_depth??16);
  return projectKnowledge(project_id,source_path,{force_refresh:action==='refresh',validate_only:action==='validate',budget:{...budget,signal:context.mcpReq.signal}});
 }));
 server.registerTool('postman_recipe',{
  title:'Reuse a source-bound Postman recipe',description:'Lookup persists no credentials. Bind and validate only read existing remote requests/collection context; never write or send. Bind records a source-matched baseline, not configuration or runtime success. Actual writes still require gbp_postman_readiness, preview, approval, apply and readback. Runtime remains unverified without a controlled evidence provider.',
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true},
  inputSchema:z.strictObject({project_id:z.string().min(1).max(100),action:z.enum(['lookup','bind','validate']),source_path:path.optional(),environment:z.string().regex(/^[\w.-]{1,200}$/).optional(),method:z.enum(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']).optional(),url:z.string().max(600).optional(),body_variant:z.string().regex(/^[a-f0-9]{64}$/).optional(),collection_uid:z.string().regex(/^[\w.-]{1,200}$/).optional(),request_id:z.string().regex(/^[\w.-]{1,200}$/).optional(),recipe_id:z.string().regex(/^recipe_[a-f0-9]{32}$/).optional(),limit:z.number().int().min(1).max(100).default(20)}),outputSchema:output,
 },async(input)=>result(async()=>{
  if(input.action==='lookup')return lookupRecipes(input.project_id,{...(input.source_path?{source_path:input.source_path}:{}),...(input.environment?{environment:input.environment}:{}),...(input.method?{method:input.method}:{}),...(input.url?{url:input.url}:{}),...(input.body_variant?{body_variant:input.body_variant}:{}),limit:input.limit});
  let adapter:PostmanReadAdapter|undefined;
  try{adapter=await PostmanReadAdapter.connect(input.project_id);
   if(input.action==='validate'){if(!input.recipe_id)throw new Error('PPI_RECIPE_ID_REQUIRED');return validateRecipe(input.project_id,input.recipe_id,adapter);}
   if(!input.source_path||!input.environment||!input.collection_uid||!input.request_id)throw new Error('PPI_RECIPE_INPUT_REQUIRED');
   return bindRecipe(input.project_id,{source_path:input.source_path,environment:input.environment,collection_uid:input.collection_uid,request_id:input.request_id},adapter);
  }finally{await adapter?.close();}
 }));
}
