import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { coordinatorRequest, remoteConfig } from "../coordinator/bbc-client.js";

const requestId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
function requesterConfig(env:NodeJS.ProcessEnv=process.env){
  if(!env.ORIGINAL_COORDINATOR_URL||!env.ORIGINAL_REQUEST_WORKER_ID||!env.ORIGINAL_REQUEST_WORKER_TOKEN)
    throw Error("ORIGINAL_REQUESTER_AUTHORIZATION_REQUIRED");
  return remoteConfig({BBC_WORKFLOW_COORDINATOR_URL:env.ORIGINAL_COORDINATOR_URL,
    BBC_WORKFLOW_WORKER_ID:env.ORIGINAL_REQUEST_WORKER_ID,BBC_WORKFLOW_WORKER_TOKEN:env.ORIGINAL_REQUEST_WORKER_TOKEN})!;
}
const result=(data:Record<string,unknown>)=>({content:[{type:"text" as const,text:JSON.stringify(data)}],structuredContent:data});

export function registerOriginalContent(server:McpServer){
  server.registerTool("original_content_request",{
    title:"Request original English lesson",
    description:"Request an original English lesson for the configured owner. The server selects the authorized Linux worker and enforces budget, deduplication and publication gates. VPS Gemini generates the lesson from the requested topic and CEFR. Choose a topic if the user did not specify one. Reuse request_id on retries.",
    inputSchema:z.strictObject({request_id:requestId.optional(),title:z.string().trim().min(1).max(80),level:z.enum(["A1","A2"]).default("A1")}),
    annotations:{readOnlyHint:false,idempotentHint:false,destructiveHint:false,openWorldHint:true}
  },async input=>{
    const id=input.request_id??randomUUID();
    try{
      const data=await coordinatorRequest<Record<string,unknown>>(requesterConfig(),"/workflows/original-content-v1/requests",
        {method:"POST",body:JSON.stringify({request_id:id,title:input.title,level:input.level})});
      return result(data);
    }catch(error){
      const code=error instanceof Error&&/^(ORIGINAL_REQUESTER_AUTHORIZATION_REQUIRED|BBC_COORDINATOR_[A-Z0-9_]+)$/.test(error.message)?error.message:"ORIGINAL_REQUEST_RECONCILE_REQUIRED";
      return {...result({code,request_id:id}),isError:true};
    }
  });
  server.registerTool("original_content_status",{
    title:"Read original lesson status",
    description:"Read the status and publication receipt state for a request_id submitted by this requester.",
    inputSchema:z.strictObject({request_id:requestId}),annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true}
  },async input=>{
    try{return result(await coordinatorRequest<Record<string,unknown>>(requesterConfig(),
      "/workflows/original-content-v1/requests/"+encodeURIComponent(input.request_id)));}
    catch(error){
      const code=error instanceof Error&&/^(ORIGINAL_REQUESTER_AUTHORIZATION_REQUIRED|BBC_COORDINATOR_[A-Z0-9_]+)$/.test(error.message)?error.message:"ORIGINAL_STATUS_UNAVAILABLE";
      return {...result({code}),isError:true};
    }
  });
}
