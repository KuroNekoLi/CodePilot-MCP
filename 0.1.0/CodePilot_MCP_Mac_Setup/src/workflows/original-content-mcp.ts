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
  const digest=z.string().regex(/^[a-f0-9]{64}$/);
  server.registerTool("original_material_create",{
    title:"Create agent-authored original material job",
    description:"Create a first-class original-material job (agent-authored script + TTS/recorded media) in bbc-pipeline-v1 at CLASSIFICATION, equivalent to the Muse gateway yt_original_create. Rights are fail-closed. Then register original_script/original_media artifacts and run the downstream stages with bbc_news_pipeline. Reuse request_id on retries; same script_sha256 dedupes.",
    inputSchema:z.strictObject({request_id:requestId,agent_slot:z.number().int().min(1).max(5).default(1),lease_ms:z.number().int().min(30000).max(3600000).default(3600000),title:z.string().trim().min(1).max(500),level:z.string().trim().min(1).max(20),category_hint:z.string().trim().min(1).max(500).optional(),script_sha256:digest,media_sha256:digest,media_size_bytes:z.number().int().min(1).max(256*1024*1024),media_duration_ms:z.number().int().min(1).max(600000),rights:z.strictObject({script:z.string().trim().min(1).max(100),voice:z.string().trim().min(1).max(100),tts_provider:z.string().trim().min(1).max(500).optional(),voice_license:z.string().trim().min(1).max(500).optional(),source_inspiration_url:z.string().url().optional()})}),
    annotations:{readOnlyHint:false,idempotentHint:true,destructiveHint:false,openWorldHint:false}
  },async input=>{
    try{
      const config=remoteConfig();
      if(!config)throw Error("ORIGINAL_MATERIAL_COORDINATOR_REQUIRED");
      const {request_id,...body}=input;
      const data=await coordinatorRequest<Record<string,unknown>>(config,"/workflows/bbc-pipeline-v1/original-jobs",
        {method:"POST",headers:{"idempotency-key":request_id,"x-bbc-agent-slot":String(input.agent_slot)},body:JSON.stringify(body)});
      return result(data);
    }catch(error){
      const code=error instanceof Error&&/^(ORIGINAL_[A-Z0-9_]+|BBC_COORDINATOR_[A-Z0-9_]+|TITLE_TOO_LONG_FOR_ELP_INDEX)$/.test(error.message)?error.message:"ORIGINAL_MATERIAL_RECONCILE_REQUIRED";
      return {...result({code,request_id:input.request_id}),isError:true};
    }
  });
  server.registerTool("original_material_claim",{
    title:"Claim agent-authored original material job",
    description:"Re-claim an existing original-material job by script_sha256 after lease release or stage advance, equivalent to yt_original_claim.",
    inputSchema:z.strictObject({request_id:requestId,script_sha256:digest,agent_slot:z.number().int().min(1).max(5).default(1),lease_ms:z.number().int().min(30000).max(3600000).default(3600000),expected_stage:z.enum(["CLASSIFICATION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"])}),
    annotations:{readOnlyHint:false,idempotentHint:true,destructiveHint:false,openWorldHint:false}
  },async input=>{
    try{
      const config=remoteConfig();
      if(!config)throw Error("ORIGINAL_MATERIAL_COORDINATOR_REQUIRED");
      const data=await coordinatorRequest<Record<string,unknown>>(config,"/workflows/bbc-pipeline-v1/jobs/claim",
        {method:"POST",headers:{"idempotency-key":input.request_id,"x-bbc-agent-slot":String(input.agent_slot)},body:JSON.stringify({job_key:"orig-"+input.script_sha256,agent_slot:input.agent_slot,lease_ms:input.lease_ms,today_only:true,allowed_stages:[input.expected_stage],v3_only:true})});
      return result(data);
    }catch(error){
      const code=error instanceof Error&&/^(ORIGINAL_[A-Z0-9_]+|BBC_COORDINATOR_[A-Z0-9_]+)$/.test(error.message)?error.message:"ORIGINAL_MATERIAL_RECONCILE_REQUIRED";
      return {...result({code,request_id:input.request_id}),isError:true};
    }
  });

}
