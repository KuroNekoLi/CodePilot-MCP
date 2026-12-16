import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { evidenceInputSchema } from "./evidence/validators.js";
import type { MemoryEvidenceInput } from "./evidence/types.js";
import { captureEngineeringMemory, engineeringKinds, crossRelationTypes, proposeEngineeringLink, relatedEngineeringMemory, searchEngineeringMemory } from "./engineering.js";
const id=z.string().min(1).max(100);
const projects=z.array(id).min(1).max(5);
const endpoint=z.strictObject({project_id:id,memory_id:id});
const text=(max:number)=>z.string().trim().min(1).max(max);
export const engineeringCloseoutSchema=z.strictObject({title:text(200),source_kind:z.enum(["user","file","commit","task"]),source_ref:text(600),problem:text(700),decision:text(700),changes:text(700),verification:text(600),limitations:text(500),observed_at:z.iso.datetime({offset:true}),evidence:z.array(evidenceInputSchema).max(20).optional()});
export async function captureTaskCloseout(project_id:string,task_id:string,input:z.infer<typeof engineeringCloseoutSchema>){
  const {evidence,...fields}=input;
  const data=await captureEngineeringMemory({...fields,project_id,task_id,kind:"task_closeout",...(evidence===undefined?{}:{evidence:evidence as MemoryEvidenceInput[]})});
  return {...data,approval:nextApproval(data)};
}
function success(data:unknown){const result={ok:true,data};return {structuredContent:result,content:[{type:"text" as const,text:JSON.stringify(result)}]};}
function fail(error:unknown){const code=error instanceof Error&&/^[A-Z][A-Z0-9_]{2,80}$/.test(error.message)?error.message:"ENGINEERING_MEMORY_FAILED";const result={ok:false,error:{code}};return {structuredContent:result,content:[{type:"text" as const,text:JSON.stringify(result)}],isError:true};}
function nextApproval(result:{memory_id:string;project_id:string;approval_required:boolean}) {
  return result.approval_required?{required:true,next_action:{tool:"memory_manage",action:"review",review_action:"approve",project_id:result.project_id,memory_id:result.memory_id}}:{required:false};
}
export function registerEngineeringMemoryTools(server:McpServer){
  server.registerTool("engineering_memory_capture",{
    title:"Capture engineering history for review",description:"Capture a claim-sized historical incident/decision/change/verification/closeout using accessible chat, task or Git evidence. Never import raw chats or credentials. Use after substantive tasks; reuse existing reviewed knowledge, state limitations and do not invent evidence. Candidate only; existing memory_manage human review is required.",
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
    inputSchema:{project_id:id,kind:z.enum(engineeringKinds),title:text(200),source_kind:z.enum(["user","file","commit","task"]),source_ref:text(600),task_id:id.optional(),problem:text(700),decision:text(700),changes:text(700),verification:text(600),limitations:text(500),observed_at:z.iso.datetime({offset:true}),evidence:z.array(evidenceInputSchema).max(20).optional()}
  },async input=>{try{const {task_id,evidence,...fields}=input;const data=await captureEngineeringMemory({...fields,...(task_id===undefined?{}:{task_id}),...(evidence===undefined?{}:{evidence:evidence as MemoryEvidenceInput[]})});return success({...data,approval:nextApproval(data)});}catch(e){return fail(e);}});
  server.registerTool("engineering_memory_search",{
    title:"Search explicitly scoped project engineering knowledge",description:"Federate approved project memory searches across up to five explicitly selected approved projects. Historical records are discovery leads, not current runtime facts. No implicit global access.",
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},inputSchema:{project_ids:projects,query:text(500),limit_per_project:z.number().int().min(1).max(5).default(5),include_historical:z.boolean().default(true)}
  },async input=>{try{return success(await searchEngineeringMemory(input.project_ids,input.query,input.limit_per_project,input.include_historical));}catch(e){return fail(e);}});
  server.registerTool("engineering_memory_link",{
    title:"Propose cross-project memory navigation link",description:"Propose a directed, reviewed navigation lead between two visible approved memories in explicitly named projects. No foreign content copy, no automatic approval. Use memory_manage review. Relationship is never current fact.",
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
    inputSchema:{from:endpoint,to:endpoint,relation_type:z.enum(crossRelationTypes),rationale:text(700)}
  },async input=>{try{const data=await proposeEngineeringLink(input);return success({...data,approval:nextApproval(data)});}catch(e){return fail(e);}});
  server.registerTool("engineering_memory_related",{
    title:"Read reviewed cross-project links",description:"Bounded one-hop traversal over approved navigation links; every endpoint must be visible in the explicitly supplied approved project scope. No automatic mutation.",
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},inputSchema:{project_ids:projects,seed:endpoint,limit:z.number().int().min(1).max(10).default(10)}
  },async input=>{try{return success(await relatedEngineeringMemory(input.project_ids,input.seed,input.limit));}catch(e){return fail(e);}});
}
