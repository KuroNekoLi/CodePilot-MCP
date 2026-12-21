import { completeStage, reviewTemplate } from "./completion.js";
import { subtitleCoverageFields, SUBTITLE_DECISION_GUIDANCE, BBC_AGENT_CONTRACT_VERSION, BBC_QUALITY_POLICY_V2 } from "../workflows/bbc-quality.js";
import { assertLocalJob, runLocalDownload, completeLocalAsr, runLocalNative, runLocalFinal } from "./local-runtime.js";
import { listCategoriesRemote, hashCanonical } from "../coordinator/bbc-client.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { discoverToday, runQuality, advanceVerified, ExecutionRegistry } from "./execution.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadSkillBundle, signTicket, verifyTicket, type Ticket } from "./transfer.js";
import { isYoutubeDiscoveryInRange, resolveYoutubeDateRange } from "../coordinator/bbc-retention.js";
import { classifyErrorSource } from "../error-attribution.js";
import { listAuthenticSources, discoverAuthentic, requestAuthentic, claimAuthentic, runAuthenticStage, readAuthenticSegments } from "../workflows/authentic-agent.js";

const WORKFLOW = "bbc-pipeline-v1";
const SUPPORTED_STAGES = ["DISCOVERY","DOWNLOAD","CLASSIFICATION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"] as const;
const SEMANTIC_STAGES = ["TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"] as const;
const LOCAL_STAGES = ["DISCOVERY","DOWNLOAD","CLASSIFICATION","TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"] as const;
const API = "/api/v1";
const LIMIT = 256 * 1024;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const slot = z.number().int().min(1).max(5);
const fence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const lease = z.number().int().min(30_000).max(3_600_000);
const jobKey = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const statuses = z.enum(["PENDING","RUNNING","RETRYABLE","BLOCKED","REVIEW_REQUIRED","FAILED","CANCELLED","COMPLETED"]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const artifactSize = z.number().int().min(1).max(256*1024*1024);
const candidateTypes:Record<string,string[]>={DOWNLOAD:["media"],CLASSIFICATION:["original_script","original_media","media","original_transcript"],TRANSCRIPTION:["muse_publisher_decision","transcript_correction"],SUBTITLE_GENERATION:["bilingual_srt_candidate","muse_translation_review","original_script","original_media","media","original_transcript"],SUBTITLE_REVIEW:["muse_subtitle_decision","bilingual_srt_candidate"],LEARNING_CONTENT_GENERATION:["learning_content_candidate","muse_learning_review"]};
const leaseArgs = {job_id:id, fencing_token:fence, agent_slot:slot};
type RecordData = Record<string, unknown>;

export type MuseGatewayOptions = {
  coordinatorBase: string;
  workerId: string;
  workerCredential: string;
  clientKeySha256: string;
  allowedHost: string;
  enableLeaseWrites?: boolean;
  upstreamTimeoutMs?: number;
  skillRoot?: string;
  enablePipelineTools?: boolean;
  enableNativeValidation?: boolean;
  enablePublication?: boolean;
  enableExecution?: boolean;
  enableCompletion?: boolean;
  semanticOnly?: boolean;
  localRuntime?: boolean;
  runtimeIdentity?: ReturnType<typeof loadRuntimeIdentity>;
};

const RUNTIME_FILES=["error-attribution.js","muse/gateway.js","muse/main.js","muse/transfer.js","muse/execution.js","muse/completion.js","muse/local-runtime.js","coordinator/bbc-client.js","coordinator/bbc-retention.js","coordinator/job-key.js","coordinator/worker-pool.js","workflows/bbc-quality.js","workflows/bbc-quality-v3.js","workflows/bbc-transcript-correction.js","workflows/authentic-agent.js","workflows/authentic-content.js","workflows/common-content.js"];
export function runtimeRevision(value:unknown){return typeof value==="string"&&/^[a-f0-9]{40}$/.test(value)?value:null;}
export function loadRuntimeIdentity(read:(name:string)=>Buffer=name=>readFileSync(new URL("../"+name,import.meta.url))){
  let fingerprint:string|null=null;
  try{const entries=RUNTIME_FILES.map(name=>[name,createHash("sha256").update(read(name)).digest("hex")]);fingerprint=createHash("sha256").update(JSON.stringify(entries)).digest("hex");}catch{}
  let revision:string|null=null;
  try{const metadata=JSON.parse(read("muse-build-metadata.json").toString("utf8"));if(metadata.schema_version===1&&fingerprint&&metadata.runtime_sha256===fingerprint)revision=runtimeRevision(metadata.revision);}catch{}
  return {revision,runtime_sha256:fingerprint,revision_source:revision?"build_metadata":"unknown"};
}
export function runtimeCompatibility(data:RecordData,o:Pick<MuseGatewayOptions,"localRuntime"|"semanticOnly">){
  const compatible=data.muse_today_claim_policy===2&&(!(o.localRuntime||o.semanticOnly)||data.muse_semantic_claim_policy===1)&&(!o.semanticOnly||data.muse_durable_recovery_policy===1);
  return {status:compatible?"COMPATIBLE":"INCOMPATIBLE",scope:"worker_claim_contract",update_required:!compatible};
}
function sha256(value:string) {return createHash("sha256").update(value).digest();}
function validateOptions(o:MuseGatewayOptions) {
  if(o.semanticOnly&&(!o.enableLeaseWrites||!o.enablePipelineTools||!o.enableCompletion||o.enableExecution||o.enableNativeValidation||o.enablePublication))throw Error("MUSE_SEMANTIC_PROFILE_INVALID");
  if(o.localRuntime&&(o.semanticOnly||!o.enableLeaseWrites||!o.enablePipelineTools||!o.enableExecution||!o.enableCompletion||o.enableNativeValidation||o.enablePublication))throw Error("MUSE_LOCAL_PROFILE_INVALID");
  const base=new URL(o.coordinatorBase);
  if(!["http:","https:"].includes(base.protocol)||base.username||base.password||base.search||base.hash||base.pathname!=="/")throw Error("MUSE_UPSTREAM_INVALID");
  if(base.protocol==="http:"&&!["127.0.0.1","localhost","[::1]","migration-workflow-coordinator","migration-workflow-coordinator-production"].includes(base.hostname))throw Error("MUSE_UPSTREAM_HTTPS_REQUIRED");
  if(!id.safeParse(o.workerId).success||!/^[a-f0-9]{64}$/.test(o.clientKeySha256)||!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(o.allowedHost)||o.workerCredential.length<32||/\s/.test(o.workerCredential))throw Error("MUSE_CONFIGURATION_INVALID");
  if(timingSafeEqual(sha256(o.workerCredential),Buffer.from(o.clientKeySha256,"hex")))throw Error("MUSE_CREDENTIALS_MUST_BE_DISTINCT");
  const timeout=o.upstreamTimeoutMs??12_000;
  if(!Number.isSafeInteger(timeout)||timeout<100||timeout>12_000)throw Error("MUSE_UPSTREAM_TIMEOUT_INVALID");
  return {base:base.origin,timeout};
}
class CoordinatorError extends Error {}
async function upstream(o:MuseGatewayOptions,method:string,path:string,opts:{body?:RecordData;slot?:number;fence?:number;key?:string}={}):Promise<RecordData>{
  const {base,timeout}=validateOptions(o);
  let response:Response;
  try {
    response=await fetch(base+API+path,{method,redirect:"error",signal:AbortSignal.timeout(timeout),headers:{
      authorization:"Bearer "+o.workerCredential,accept:"application/json","x-maintenance-protocol":"2",
      ...(opts.body?{"content-type":"application/json"}:{}),
      ...(opts.slot!==undefined?{"x-bbc-agent-slot":String(opts.slot)}:{}),
      ...(opts.fence!==undefined?{"x-fencing-token":String(opts.fence)}:{}),
      ...(opts.key?{"idempotency-key":opts.key}:{})
    },...(opts.body?{body:JSON.stringify(opts.body)}:{})});
    const reader=response.body?.getReader(); const chunks:Uint8Array[]=[];let size=0;
    if(reader)try{for(;;){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>1024*1024){await reader.cancel();throw Error("MUSE_RESPONSE_TOO_LARGE");}chunks.push(item.value);}}finally{reader.releaseLock();}
    const data=JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordData;
    if(!response.ok){
      const raw=(data.error as RecordData|undefined)?.code;
      throw new CoordinatorError(typeof raw==="string"&&/^[A-Z0-9_]{1,100}$/.test(raw)?raw:"COORDINATOR_HTTP_"+response.status);
    }
    if(!data||typeof data!=="object"||Array.isArray(data))throw Error("MUSE_RESPONSE_INVALID");
    return data;
  }catch(error){if(error instanceof CoordinatorError)throw error;throw new CoordinatorError("MUSE_UPSTREAM_UNAVAILABLE_RECONCILE_BEFORE_RETRY");}
}
function result(data:RecordData){return {content:[{type:"text" as const,text:JSON.stringify(data)}],structuredContent:data};}
async function safe(fn:()=>Promise<RecordData>){try{return result(await fn());}catch(error){const code=error instanceof CoordinatorError?error.message:error instanceof Error&&/^(MUSE|BBC|COORDINATOR|CONTENT|ORIGINAL|AUTHENTIC|TITLE)_[A-Z0-9_]{1,150}$/.test(error.message)?error.message:"MUSE_INTERNAL_ERROR";return {...result({code,...classifyErrorSource(code,{domain:"muse"})}),isError:true};}}
function today(job:RecordData,now=Date.now()){
  if(job.source_type==="original"&&typeof job.original_business_date==="string"){
    const ageDays=(Date.parse(new Date(now+8*3600_000).toISOString().slice(0,10)+"T00:00:00Z")-Date.parse(job.original_business_date+"T00:00:00Z"))/86400_000;
    return Number.isInteger(ageDays)&&ageDays>=0&&ageDays<=7;
  }
  return isYoutubeDiscoveryInRange(job,now,resolveYoutubeDateRange("today",undefined,undefined,now));
}
function summary(job:RecordData){
  const keys=["job_id","job_key","title","stage","status","source_channel_id","published_at","caption_source_state","lease_until_ms","source_type","original_business_date","material_id"];
  return Object.fromEntries(keys.filter(key=>Object.hasOwn(job,key)).map(key=>[key,job[key]]));
}
export function correctionRegistrationDependency(job:RecordData,artifactSha:string,supplied?:string){
  const cp=job.checkpoint as RecordData|undefined;
  const current=cp?.v3_full_asr as RecordData|undefined;
  const correction=cp?.v3_transcript_correction as RecordData|undefined;
  const expected=correction?.sha256===artifactSha?correction.original_sha256:current?.sha256;
  if(job.stage!=="TRANSCRIPTION"||cp?.v3_transcript_path!=="ASR"||typeof expected!=="string"||!digest.safeParse(expected).success||(supplied!==undefined&&supplied!==expected))
    throw new CoordinatorError("MUSE_CORRECTION_DEPENDENCY_MISMATCH");
  return expected;
}
export function subtitleDecisionContract(job:RecordData){
  const cp=job.checkpoint as RecordData|undefined;
  if(job.stage!=="SUBTITLE_REVIEW"||!["ASR","PUBLISHER","ORIGINAL"].includes(String(cp?.v3_transcript_path)))return undefined;
  const publisher=cp?.v3_transcript_path==="PUBLISHER",original=cp?.v3_transcript_path==="ORIGINAL";
  return {transcript_path:cp?.v3_transcript_path,required_coverage_fields:subtitleCoverageFields(publisher,original),comparison_artifact_type:publisher?"v3_publisher_comparison":original?"v3_original_comparison":"v3_full_comparison",instructions:SUBTITLE_DECISION_GUIDANCE};
}
function leaseResult(data:RecordData,workerId:string){
  if(data.job===null)return {job:null};
  const job=data.job as RecordData|undefined;
  if(!job||job.lease_owner!==workerId)throw new CoordinatorError("MUSE_LEASE_OWNER_INVALID");
  return {job:{...summary(job),agent_slot:job.agent_slot,fencing_token:job.fencing_token,checkpoint:job.checkpoint,...(subtitleDecisionContract(job)?{subtitle_decision_contract:subtitleDecisionContract(job)}:{}),...(Object.hasOwn(job,"recovery_status")?{recovery_status:job.recovery_status}:{})}};
}
async function verifyWorker(o:MuseGatewayOptions,requirePolicy=false){
    const data=await upstream(o,"GET","/workers/"+encodeURIComponent(o.workerId));
    if(data.worker_id!==o.workerId||!Array.isArray(data.capabilities)||!data.capabilities.includes("bbc.pipeline"))throw new CoordinatorError("MUSE_WORKER_IDENTITY_OR_GRANT_INVALID");
    if(requirePolicy&&o.semanticOnly&&data.muse_durable_recovery_policy!==1)throw new CoordinatorError("MUSE_COORDINATOR_UPGRADE_REQUIRED");
    if(requirePolicy&&data.muse_today_claim_policy!==2)throw new CoordinatorError("MUSE_COORDINATOR_UPGRADE_REQUIRED");
    if((o.semanticOnly||o.localRuntime)&&data.muse_semantic_claim_policy!==1)throw new CoordinatorError("MUSE_COORDINATOR_UPGRADE_REQUIRED");
    return data;
  }

type SkillBundle=ReturnType<typeof loadSkillBundle>;
function ticketUrl(o:MuseGatewayOptions,ticket:Ticket){
  return "https://"+o.allowedHost+"/transfer/"+signTicket(ticket,o.workerCredential);
}
async function activeJob(o:MuseGatewayOptions,a:{job_id:string;fencing_token:number;agent_slot:number}){
  const data=await upstream(o,"GET","/jobs/"+encodeURIComponent(a.job_id),{slot:a.agent_slot,fence:a.fencing_token});
  const job=data.job as RecordData|undefined;
  if(!job||job.workflow_id!==WORKFLOW||job.lease_owner!==o.workerId||!(o.semanticOnly&&SEMANTIC_STAGES.some(s=>s===job.stage)||o.localRuntime&&LOCAL_STAGES.some(s=>s===job.stage)||SUPPORTED_STAGES.some(s=>s===job.stage)||o.enableExecution&&job.stage==="TRANSCRIPTION"||o.enableNativeValidation&&job.stage==="NATIVE_VALIDATION"||o.enablePublication&&job.stage==="FIREBASE_SYNCHRONIZATION"||o.enableCompletion&&o.enableExecution&&["CONTENT_VALIDATION","LOCAL_PUBLICATION"].includes(String(job.stage))))throw new CoordinatorError("MUSE_STAGE_OR_LEASE_INVALID");
  if(o.semanticOnly&&(!SEMANTIC_STAGES.some(stage=>stage===job.stage)||(job.checkpoint as RecordData|undefined)?.quality_pipeline_version!==3))throw new CoordinatorError("MUSE_STAGE_OR_LEASE_INVALID");
  if(o.localRuntime)assertLocalJob(job,o.workerId,String(job.stage));
  return job;
}
function stages(o:MuseGatewayOptions,data:RecordData){
  if(o.semanticOnly)return [...SEMANTIC_STAGES];
  if(o.localRuntime)return [...LOCAL_STAGES];
  return [...(o.enableExecution?["DISCOVERY","DOWNLOAD","SUBTITLE_REVIEW"]:SUPPORTED_STAGES),...(o.enableExecution&&o.enableCompletion&&o.enablePipelineTools?["CLASSIFICATION","SUBTITLE_GENERATION","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION",...(o.enableNativeValidation&&data.muse_native_validation===true?["LOCAL_PUBLICATION"]:[])]:[]),...(o.enableExecution&&o.enablePipelineTools&&data.muse_publisher_routing===1?["TRANSCRIPTION"]:[]),...(o.enablePipelineTools&&o.enableNativeValidation&&data.muse_native_validation===true?["NATIVE_VALIDATION"]:[]),...(o.enablePublication&&o.enablePipelineTools&&o.enableNativeValidation&&data.muse_native_validation===true&&data.muse_publication_policy===1?["FIREBASE_SYNCHRONIZATION"]:[])];
}
const museReadOnly={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false} as const;
const museIdempotentWrite={readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false} as const;
const museOpenIdempotentWrite={readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true} as const;
const museNonIdempotentWrite={readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false} as const;
function createMcp(o:MuseGatewayOptions,bundle:SkillBundle|undefined,execution:ExecutionRegistry){
  const server=new McpServer({name:"codepilot-muse-worker",version:"0.1.0"});
  const workflowPath="/workflows/"+WORKFLOW+"/jobs";
  const jobPath=(jobId:string)=>"/jobs/"+encodeURIComponent(jobId);
  server.registerTool("yt_worker_status",{title:"Read Muse worker identity and capabilities",description:"Read the dedicated worker identity and granted capabilities. No secrets.",inputSchema:z.strictObject({}),annotations:museReadOnly},()=>safe(async()=>{
    const data=await verifyWorker(o);
    return {worker_id:data.worker_id,capabilities:data.capabilities,tool_capabilities:data.tool_capabilities,runtime_revision:o.runtimeIdentity?.revision??null,gateway_revision:o.runtimeIdentity?.revision??null,runtime_sha256:o.runtimeIdentity?.runtime_sha256??null,revision_source:o.runtimeIdentity?.revision_source??"unknown",coordinator_revision:runtimeRevision(data.coordinator_revision),publisher_revision:null,publisher_revision_source:"publication_receipt",contract_version:BBC_AGENT_CONTRACT_VERSION,quality_policy_version:BBC_QUALITY_POLICY_V2,skill_manifest_sha256:bundle?.version??null,compatibility:runtimeCompatibility(data,o),today_claim_policy:data.muse_today_claim_policy??null,lease_writes_enabled:o.enableLeaseWrites===true&&data.muse_today_claim_policy===2,...(o.semanticOnly?{execution_profile:"semantic-only",allowed_stages:[...SEMANTIC_STAGES]}:o.localRuntime?{execution_profile:"local-runtime",platform:process.platform,allowed_stages:[...LOCAL_STAGES]}:{})};
  }));
  server.registerTool("yt_task_list",{title:"List today's Muse workflow tasks",description:"List a bounded page of today's jobs in Asia/Taipei. Empty filtered pages may have next_offset.",inputSchema:z.strictObject({limit:z.number().int().min(1).max(50).default(20),offset:z.number().int().min(0).max(1000000).default(0),status:statuses.optional()}),annotations:museReadOnly},a=>safe(async()=>{
    await verifyWorker(o,true);
    const query=new URLSearchParams({limit:String(a.limit),offset:String(a.offset)});
    query.set("today_only","true");
    if(a.status)query.set("status",a.status);
    const data=await upstream(o,"GET",workflowPath+"?"+query.toString());
    const jobs=data.jobs;
    if(!Array.isArray(jobs))throw new CoordinatorError("MUSE_JOB_LIST_INVALID");
    return {jobs:jobs.filter(x=>x&&typeof x==="object"&&today(x as RecordData)&&(!o.semanticOnly||((x as RecordData).quality_pipeline_version===3&&SEMANTIC_STAGES.some(stage=>stage===(x as RecordData).stage)))&&(!o.localRuntime||["DISCOVERY","DOWNLOAD"].includes(String((x as RecordData).stage))||(x as RecordData).quality_pipeline_version===3)).map(x=>summary(x as RecordData)),next_offset:data.next_offset??null};
  }));
  if(bundle)server.registerTool("yt_skill_manifest",{title:"Get pinned Muse skill manifest",description:"Get pinned Pipeline and ELP Kit files, SHA-256 and short-lived HTTPS download URLs. Verify each hash before use.",inputSchema:z.strictObject({}),annotations:museReadOnly},()=>safe(async()=>{
    await verifyWorker(o);
    const exp=Date.now()+5*60_000;
    return {version:bundle.version,contract_version:BBC_AGENT_CONTRACT_VERSION,quality_policy_version:BBC_QUALITY_POLICY_V2,kit_version:bundle.kit_version,distribution_version:bundle.distribution_version,expires_at_ms:exp,files:bundle.entries.map(entry=>({...entry,url:ticketUrl(o,{kind:"skill",name:entry.name,sha256:entry.sha256,exp})}))};
  }));
  if(o.enableLeaseWrites){
    server.registerTool("yt_task_claim",{title:"Claim today's Muse task by video ID",description:"Claim one exact video ID published today in Asia/Taipei. Reuse request_id after an uncertain result; reconcile before retries.",inputSchema:z.strictObject({video_id:jobKey,agent_slot:slot,request_id:id,lease_ms:lease.default(300000),expected_stage:z.enum(LOCAL_STAGES).optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{const policy=await verifyWorker(o,true);if(o.localRuntime&&!a.expected_stage||!o.localRuntime&&a.expected_stage)throw new CoordinatorError("MUSE_LOCAL_EXPECTED_STAGE_REQUIRED");return leaseResult(await upstream(o,"POST",workflowPath+"/claim",{slot:a.agent_slot,key:a.request_id,body:{job_key:a.video_id,agent_slot:a.agent_slot,lease_ms:a.lease_ms,today_only:true,allowed_stages:o.localRuntime?[a.expected_stage!]:stages(o,policy),...(o.semanticOnly||o.localRuntime&&!["DISCOVERY","DOWNLOAD"].includes(a.expected_stage!)?{v3_only:true}:{}),...(o.semanticOnly?{semantic_only:true}:{}),...(o.enableExecution&&!o.localRuntime&&policy.muse_publisher_routing===1?{publisher_only:true}:{})}}),o.workerId);}));
    server.registerTool("yt_original_create",{title:"Create original-material job",description:"Create a first-class original-material job (original script + TTS/recorded media) in the existing pipeline at CLASSIFICATION, skipping discovery/download/ASR. Rights are fail-closed: script must be original and voice license confirmed. Reuse request_id after an uncertain result; same script_sha256 dedupes to the existing job. Then register original_script/original_media artifacts with yt_artifact_transfer + yt_artifact_register.",inputSchema:z.strictObject({request_id:id,agent_slot:slot,lease_ms:lease.default(3600000),title:z.string().trim().min(1).max(500),level:z.string().trim().min(1).max(20),category_hint:z.string().trim().min(1).max(500).optional(),script_sha256:digest,media_sha256:digest,media_size_bytes:artifactSize,media_duration_ms:z.number().int().min(1).max(600000),rights:z.strictObject({script:z.string().trim().min(1).max(100),voice:z.string().trim().min(1).max(100),tts_provider:z.string().trim().min(1).max(500).optional(),voice_license:z.string().trim().min(1).max(500).optional(),source_inspiration_url:z.string().url().optional()})}),annotations:museIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);const{request_id,...body}=a;return upstream(o,"POST","/workflows/"+WORKFLOW+"/original-jobs",{slot:a.agent_slot,key:request_id,body});}));
    server.registerTool("yt_original_claim",{title:"Claim original-material job",description:"Re-claim an existing original-material job by script_sha256 after its lease was released or a stage advance returned it to PENDING. Specify expected_stage from yt_task_list. Reuse request_id after an uncertain result.",inputSchema:z.strictObject({script_sha256:digest,agent_slot:slot,request_id:id,lease_ms:lease.default(3600000),expected_stage:z.enum(LOCAL_STAGES)}),annotations:museIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return leaseResult(await upstream(o,"POST",workflowPath+"/claim",{slot:a.agent_slot,key:a.request_id,body:{job_key:"orig-"+a.script_sha256,agent_slot:a.agent_slot,lease_ms:a.lease_ms,today_only:true,allowed_stages:[a.expected_stage],v3_only:true}}),o.workerId);}));
    server.registerTool("yt_source_list",{title:"List material sources",description:"List every configured material source (YouTube channels, RSS, Gemini original) with discovery mode and whether this agent can currently use it for publish. Check admitted/agent_usable before claiming.",inputSchema:z.strictObject({}),annotations:museReadOnly},()=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET","/workflows/"+WORKFLOW+"/sources");}));
    server.registerTool("yt_schedule_status",{title:"Read autonomous schedule status",description:"Read autonomous YouTube schedule definitions, progress and recent autonomous jobs. Creating/editing schedules remains an owner/admin operation.",inputSchema:z.strictObject({}),annotations:museReadOnly},()=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET","/workflows/"+WORKFLOW+"/schedules");}));
    server.registerTool("yt_gemini_original_request",{title:"Request Gemini original lesson",description:"Request a Gemini-generated original English lesson (A1/A2) through original-content-v1. Server enforces budget, deduplication and publication gates; poll yt_gemini_original_status with the same request_id.",inputSchema:z.strictObject({request_id:id,title:z.string().trim().min(1).max(80),level:z.enum(["A1","A2"]).default("A1")}),annotations:museOpenIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"POST","/workflows/original-content-v1/requests",{body:{request_id:a.request_id,title:a.title,level:a.level}});}));
    server.registerTool("yt_gemini_original_status",{title:"Read Gemini original lesson status",description:"Read status and publication state for a Gemini original request_id submitted by this worker.",inputSchema:z.strictObject({request_id:id}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET","/workflows/original-content-v1/requests/"+encodeURIComponent(a.request_id));}));
    server.registerTool("authentic_source_list",{title:"List authentic (non-YouTube) sources",description:"List authentic RSS/direct-audio sources with topics, CEFR levels, rights status and agent_usable. Filter by topic (e.g. science, history, business) or level. Only agent_usable sources may be used; rights-unconfirmed sources are catalog-only.",inputSchema:z.strictObject({topic:z.string().trim().min(1).max(40).optional(),level:z.enum(["A1","A2","B1","B2","C1","C2"]).optional()}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);const q=new URLSearchParams();if(a.topic)q.set("topic",a.topic);if(a.level)q.set("level",a.level);return upstream(o,"GET","/workflows/authentic-content-v1/sources"+(q.size?"?"+q:""));}) );
    server.registerTool("authentic_claim",{title:"Claim authentic material job",description:"Claim an authentic-content-v1 job by job_key (from authentic_request) after lease release or stage advance. Specify expected_stage. Reuse request_id after an uncertain result.",inputSchema:z.strictObject({request_id:id,job_key:z.string().min(1).max(200),agent_slot:slot,lease_ms:lease.default(3600000),expected_stage:z.enum(["DISCOVERY","SOURCE_VALIDATION","MEDIA_ACQUISITION","TRANSCRIPT_ACQUISITION","ALIGNMENT","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","PUBLICATION"]).optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"POST","/workflows/authentic-content-v1/jobs/claim",{slot:a.agent_slot,key:a.request_id,body:{job_key:a.job_key,agent_slot:a.agent_slot,lease_ms:a.lease_ms,...(a.expected_stage?{allowed_stages:[a.expected_stage]}:{})}});}));
    server.registerTool("authentic_status",{title:"Read authentic job status",description:"Read an authentic job you own, using its live fencing token. For publication state after authentic_publish, poll yt_local_publication_status / central readback.",inputSchema:z.strictObject(leaseArgs),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET",jobPath(a.job_id),{slot:a.agent_slot,fence:a.fencing_token});}));
    server.registerTool("yt_task_get",{title:"Read owned Muse task state",description:"Read a job owned by this worker, using its live fencing token and agent slot.",inputSchema:z.strictObject(leaseArgs),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return leaseResult(await upstream(o,"GET",jobPath(a.job_id),{slot:a.agent_slot,fence:a.fencing_token}),o.workerId);}));
    server.registerTool("yt_task_renew",{title:"Renew active Muse task lease",description:"Renew a live lease without changing its negotiated duration. On timeout reconcile with yt_task_get.",inputSchema:z.strictObject({...leaseArgs,lease_ms:lease.optional()}),annotations:museNonIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"POST",jobPath(a.job_id)+"/lease/renew",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,...(a.lease_ms===undefined?{}:{lease_ms:a.lease_ms})}});}));
    server.registerTool("yt_task_release",{title:"Release active Muse task lease",description:"Release a live lease. Does not advance a stage.",inputSchema:z.strictObject(leaseArgs),annotations:museNonIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"POST",jobPath(a.job_id)+"/lease/release",{slot:a.agent_slot,body:{fencing_token:a.fencing_token}});}));
  }
  if(o.enableLeaseWrites&&o.enablePipelineTools){
    server.registerTool("yt_task_recovery_claim",{title:"Claim Muse task for recovery",description:"Acquire a recovery lease only for today's supported-stage job; local callers must specify expected_stage.",inputSchema:z.strictObject({job_id:id,expected_status:z.enum(["REVIEW_REQUIRED","FAILED","BLOCKED"]),agent_slot:slot,request_id:id,lease_ms:lease.default(300000),expected_stage:z.enum(LOCAL_STAGES).optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{
      const policy=await verifyWorker(o,true);
      if(o.localRuntime&&!a.expected_stage||!o.localRuntime&&a.expected_stage)throw new CoordinatorError("MUSE_LOCAL_EXPECTED_STAGE_REQUIRED");
      return leaseResult(await upstream(o,"POST",jobPath(a.job_id)+"/recovery-claim",{slot:a.agent_slot,key:a.request_id,body:{expected_status:a.expected_status,agent_slot:a.agent_slot,lease_ms:a.lease_ms,today_only:true,allowed_stages:o.localRuntime?[a.expected_stage!]:stages(o,policy),...(o.semanticOnly||o.localRuntime&&!["DISCOVERY","DOWNLOAD"].includes(a.expected_stage!)?{v3_only:true}:{}),...(o.semanticOnly?{semantic_only:true}:{}),...(o.enableExecution&&!o.localRuntime&&policy.muse_publisher_routing===1?{publisher_only:true}:{})}}),o.workerId);
    }));
    server.registerTool("yt_recovery_review_submit",{title:"Submit Muse recovery review receipt",description:"Submit only a recovery_review receipt for your current recovery lease, with actual resolved evidence tied to registered artifacts of this job. Runtime computes receipt hash. Never advances a stage or overrides quality gates.",inputSchema:z.strictObject({...leaseArgs,resolution:z.string().trim().min(12).max(1000),evidence:z.array(z.strictObject({artifact_sha256:digest,artifact_type:z.string().min(1).max(80),reason:z.string().trim().min(12).max(1000)})).min(1).max(12)}),annotations:museIdempotentWrite},a=>safe(async()=>{
      await verifyWorker(o,true);
      const job=await activeJob(o,a);
      if(!Object.hasOwn(job,"recovery_status"))throw new CoordinatorError("MUSE_COORDINATOR_UPGRADE_REQUIRED");
      if(!["REVIEW_REQUIRED","FAILED","BLOCKED"].includes(String(job.recovery_status)))throw new CoordinatorError("MUSE_RECOVERY_LEASE_REQUIRED");
      const data=await upstream(o,"GET",jobPath(a.job_id)+"/artifacts",{slot:a.agent_slot,fence:a.fencing_token});
      const artifacts=data.artifacts as RecordData[];
      if(!Array.isArray(artifacts))throw new CoordinatorError("MUSE_ARTIFACT_LIST_INVALID");
      const evidence=a.evidence.map(e=>{
        const ref=artifacts.find(r=>r.sha256===e.artifact_sha256&&r.artifact_type===e.artifact_type&&Number(r.size_bytes)>0);
        if(!ref)throw new CoordinatorError("MUSE_RECOVERY_EVIDENCE_ARTIFACT_NOT_REGISTERED");
        return {...e,stage:ref.stage,dependency_hash:ref.dependency_hash??null,size_bytes:ref.size_bytes};
      });
      const dependency=hashCanonical({job_id:a.job_id,stage:job.stage,artifacts:evidence.map(({artifact_sha256,artifact_type,dependency_hash})=>({artifact_sha256,artifact_type,dependency_hash}))});
      const payload={resolved:true,job_id:a.job_id,stage:job.stage,worker_id:o.workerId,fencing_token:a.fencing_token,original_status:job.recovery_status,resolution:a.resolution,evidence};
      return upstream(o,"POST",jobPath(a.job_id)+"/quality-receipts",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,receipt_type:"recovery_review",receipt_sha256:hashCanonical(payload),dependency_hash:dependency,validator_version:"muse-recovery-review-v1",payload}});
    }));
    server.registerTool("yt_checkpoint",{title:"Record Muse stage checkpoint",description:"Record bounded progress or failure on the current stage; never advances or publishes.",inputSchema:z.strictObject({...leaseArgs,status:z.enum(["RUNNING","RETRYABLE","REVIEW_REQUIRED","FAILED","BLOCKED"]),progress:z.string().max(1000)}),annotations:museNonIdempotentWrite},a=>safe(async()=>{
      await verifyWorker(o,true);
      const job=await activeJob(o,a);
      const data=await upstream(o,"PUT",jobPath(a.job_id)+"/checkpoint",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,stage:job.stage,status:a.status,checkpoint:{muse_progress:a.progress}}});
      return {job:summary(data.job as RecordData)};
    }));
    server.registerTool("yt_artifact_list",{title:"List registered Muse job artifacts",description:"List registered artifact metadata for your live lease.",inputSchema:z.strictObject(leaseArgs),annotations:museReadOnly},a=>safe(async()=>{
      await verifyWorker(o,true);
      const data=await upstream(o,"GET",jobPath(a.job_id)+"/artifacts",{slot:a.agent_slot,fence:a.fencing_token});
      const artifacts=data.artifacts as RecordData[];
      if(!Array.isArray(artifacts))throw new CoordinatorError("MUSE_ARTIFACT_LIST_INVALID");
      return {artifacts:artifacts.map(({sha256,size_bytes,artifact_type,stage,dependency_hash})=>({sha256,size_bytes,artifact_type,stage,dependency_hash})),manifest_hash:data.manifest_hash};
    }));
    server.registerTool("yt_artifact_transfer",{title:"Issue Muse artifact transfer ticket",description:"Issue a five-minute method-, lease-, size- and SHA-bound HTTPS transfer URL. Upload raw bytes, not JSON; then register candidate.",inputSchema:z.strictObject({...leaseArgs,method:z.enum(["GET","PUT"]),sha256:digest,size_bytes:artifactSize,artifact_type:z.string().max(80).optional()}),annotations:museReadOnly},a=>safe(async()=>{
      await verifyWorker(o,true);
      const job=await activeJob(o,a);
      if(a.method==="PUT"&&!((!(o.localRuntime&&job.stage==="DOWNLOAD")&&candidateTypes[String(job.stage)]?.includes(a.artifact_type??""))||job.stage==="TRANSCRIPTION"&&a.artifact_type==="muse_asr_review"))throw new CoordinatorError("MUSE_ARTIFACT_TYPE_NOT_ALLOWED");
      if(a.method==="GET"){
        const data=await upstream(o,"GET",jobPath(a.job_id)+"/artifacts",{slot:a.agent_slot,fence:a.fencing_token});
        if(!Array.isArray(data.artifacts)||!data.artifacts.some((x:RecordData)=>x.sha256===a.sha256&&x.size_bytes===a.size_bytes))throw new CoordinatorError("MUSE_ARTIFACT_NOT_REGISTERED");
      }
      const exp=Math.min(Date.now()+5*60_000,Number(job.lease_until_ms));
      if(!Number.isSafeInteger(exp)||exp<=Date.now())throw new CoordinatorError("MUSE_LEASE_EXPIRED");
      return {url:ticketUrl(o,{kind:"artifact",method:a.method,job_id:a.job_id,sha256:a.sha256,size_bytes:a.size_bytes,fencing_token:a.fencing_token,agent_slot:a.agent_slot,exp}),method:a.method,sha256:a.sha256,size_bytes:a.size_bytes,expires_at_ms:exp};
    }));
    server.registerTool("yt_artifact_register",{title:"Register uploaded Muse candidate artifact",description:"Register an uploaded candidate artifact after Coordinator checks its content hash. No quality receipt or final artifact.",inputSchema:z.strictObject({...leaseArgs,sha256:digest,size_bytes:artifactSize,artifact_type:z.string().max(80),dependency_hash:digest.optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{
      await verifyWorker(o,true);
      const job=await activeJob(o,a);
      if(!((!(o.localRuntime&&job.stage==="DOWNLOAD")&&candidateTypes[String(job.stage)]?.includes(a.artifact_type))||job.stage==="TRANSCRIPTION"&&a.artifact_type==="muse_asr_review"))throw new CoordinatorError("MUSE_ARTIFACT_TYPE_NOT_ALLOWED");
      const dependency=a.artifact_type==="transcript_correction"?correctionRegistrationDependency(job,a.sha256,a.dependency_hash):a.dependency_hash;
      return upstream(o,"POST",jobPath(a.job_id)+"/artifacts",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,sha256:a.sha256,size_bytes:a.size_bytes,artifact_type:a.artifact_type,...(dependency?{dependency_hash:dependency}:{})}});
    }));
  }
  if(o.enableLeaseWrites&&o.enablePipelineTools&&(o.enableExecution||o.semanticOnly)){
    const config=(agentSlot:number)=>({baseUrl:validateOptions(o).base,workerId:o.workerId,token:o.workerCredential,timeoutMs:12000,agentSlot});
    if(o.enableCompletion)server.registerTool("yt_semantic_review_template",{title:"Get Muse semantic review template",description:"Return exact server-derived hashes, paginated row IDs/SHA and an unapproved review_draft for the current registered ASR, translation or learning candidate. Fill disposition and rationale after actual semantic review; not a quality receipt.",inputSchema:z.strictObject({...leaseArgs,candidate_sha256:digest,offset:z.number().int().min(0).max(100000).default(0),limit:z.number().int().min(1).max(100).default(50)}),annotations:museReadOnly},a=>safe(async()=>{
      await verifyWorker(o,true);await activeJob(o,a);return reviewTemplate(config(a.agent_slot),a);
    }));
    const runKey=(kind:string,requestId:string,jobId?:string,fenceValue?:number,agentSlot?:number)=>JSON.stringify([kind,requestId,jobId??null,fenceValue??null,agentSlot??null]);
    if(o.enableExecution){
    server.registerTool("yt_discovery_start",{title:"Start today's YouTube channel discovery",description:"Start bounded existing multi-channel discovery for today (Asia/Taipei). Poll the request_id; no historical unlock.",inputSchema:z.strictObject({request_id:id,limit:z.number().int().min(1).max(200).default(50)}),annotations:museOpenIdempotentWrite},a=>safe(async()=>{
      await verifyWorker(o,true);return execution.start(runKey("discovery",a.request_id),"discovery",a,()=>discoverToday(config(1),a.limit));
    }));
    server.registerTool("yt_discovery_status",{title:"Poll Muse discovery sweep status",description:"Poll the existing discovery sweep adapter.",inputSchema:z.strictObject({request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
      await verifyWorker(o,true);return execution.status(runKey("discovery",a.request_id));
    }));
    }
    server.registerTool("yt_quality_start",{title:"Start V3 quality operation",description:"Run existing V3 quality operations using registered artifact hashes. No arbitrary paths or receipt payloads. Poll request_id; FALLBACK requires ASR worker handoff.",inputSchema:z.strictObject({...leaseArgs,request_id:id,operation:z.enum(["source-probe","preflight","captions","publisher-plan","publisher-sample","publisher-accept","publisher-fallback","compare","freeze","final-preflight","full-window","full-summary","targeted","correct","revalidate"]),media_sha256:digest.optional(),subtitle_sha256:digest.optional(),learning_sha256:digest.optional(),decision_sha256:digest.optional(),correction_sha256:digest.optional(),window_index:z.number().int().min(0).max(179).optional(),language:z.string().regex(/^(auto|[a-z]{2,3})$/).optional(),issue_id:z.string().min(1).max(100).optional(),severity:z.enum(["P0","P1"]).optional(),start_ms:z.number().int().min(0).max(21600000).optional(),end_ms:z.number().int().min(1).max(21600000).optional(),prior_attempts:z.number().int().min(0).max(3).optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{
      const policy=await verifyWorker(o,true);if(policy.muse_publisher_routing!==1)throw new CoordinatorError("MUSE_COORDINATOR_UPGRADE_REQUIRED");
      const job=await activeJob(o,a);
      if(o.semanticOnly&&!(job.stage==="TRANSCRIPTION"&&["correct","revalidate"].includes(a.operation)||job.stage==="SUBTITLE_REVIEW"&&["compare","freeze"].includes(a.operation)))throw new CoordinatorError("MUSE_SEMANTIC_OPERATION_NOT_ALLOWED");
      if(!o.localRuntime&&(["full-window","full-summary","targeted"].includes(a.operation)||a.language!==undefined||a.issue_id!==undefined||a.severity!==undefined||a.start_ms!==undefined||a.end_ms!==undefined||a.prior_attempts!==undefined))throw new CoordinatorError("MUSE_LOCAL_RUNTIME_REQUIRED");
      return execution.start(runKey("quality",a.request_id,a.job_id,a.fencing_token,a.agent_slot),a.job_id,a,()=>runQuality(config(a.agent_slot),a));
    }));
    server.registerTool("yt_quality_status",{title:"Poll V3 quality operation status",description:"Poll V3 operation by original lease identity. Reconcile central checkpoint before retry after lost process.",inputSchema:z.strictObject({...leaseArgs,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
      await verifyWorker(o,true);return execution.status(runKey("quality",a.request_id,a.job_id,a.fencing_token,a.agent_slot));
    }));
    if(o.semanticOnly||o.localRuntime){
      const asrComplete=z.strictObject({...leaseArgs,request_id:id,review_sha256:digest});
      server.registerTool("yt_asr_complete_start",{title:"Validate and complete Muse ASR stage",description:"Validate the exact full ASR candidate and registered segment review, then write its Coordinator receipt. No local ASR tool is required.",inputSchema:asrComplete,annotations:museIdempotentWrite},a=>safe(async()=>{
        await verifyWorker(o,true);await activeJob(o,a);
        return execution.start(runKey("asr-complete",a.request_id,a.job_id,a.fencing_token,a.agent_slot),a.job_id,a,()=>completeLocalAsr(config(a.agent_slot),a,a.review_sha256));
      }));
      server.registerTool("yt_asr_complete_status",{title:"Poll Muse ASR completion status",description:"Poll the ASR revalidation operation using the original request ID and lease.",inputSchema:z.strictObject({...leaseArgs,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
        await verifyWorker(o,true);return execution.status(runKey("asr-complete",a.request_id,a.job_id,a.fencing_token,a.agent_slot));
      }));
    }
    if(o.localRuntime){
      const localStart=z.strictObject({...leaseArgs,request_id:id,operation:z.enum(["download","asr-complete","native","final","publish"]),review_sha256:digest.optional()});
      server.registerTool("yt_local_start",{title:"Start fixed local Muse runtime step",description:"Run a fixed local device operation under the live lease. No caller paths, commands or credentials. Poll yt_local_status with the same request_id. ASR completion requires an exact registered segment review.",inputSchema:localStart,annotations:museOpenIdempotentWrite},a=>safe(async()=>{
        await verifyWorker(o,true);const job=await activeJob(o,a);
        const required={download:"DOWNLOAD","asr-complete":"TRANSCRIPTION",native:"NATIVE_VALIDATION",final:"LOCAL_PUBLICATION",publish:"FIREBASE_SYNCHRONIZATION"}[a.operation];
        if(job.stage!==required||((a.operation==="asr-complete")!==Boolean(a.review_sha256)))throw new CoordinatorError("MUSE_LOCAL_OPERATION_STAGE_INVALID");
        const c=config(a.agent_slot);
        return execution.start(runKey("local-"+a.operation,a.request_id,a.job_id,a.fencing_token,a.agent_slot),a.job_id,a,()=>a.operation==="download"?runLocalDownload(c,a):a.operation==="asr-complete"?completeLocalAsr(c,a,a.review_sha256!):a.operation==="native"?runLocalNative(c,a):runLocalFinal(c,a,a.operation==="publish"?a.request_id:undefined));
      }));
      server.registerTool("yt_local_status",{title:"Poll local Muse runtime operation",description:"Poll a fixed local runtime operation by its original request and lease identity.",inputSchema:z.strictObject({...leaseArgs,request_id:id,operation:z.enum(["download","asr-complete","native","final","publish"])}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return execution.status(runKey("local-"+a.operation,a.request_id,a.job_id,a.fencing_token,a.agent_slot));}));
      server.registerTool("authentic_discover",{title:"Discover episodes from an authentic source",description:"Fetch the official RSS feed of an agent_usable authentic source on this worker and list episodes (index 0 = latest). Use before authentic_request to pick an episode; skip episodes crediting third parties (AP/Reuters/AFP/music).",inputSchema:z.strictObject({source_id:id,agent_slot:slot.default(1),limit:z.number().int().min(1).max(100).default(20)}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return discoverAuthentic(config(a.agent_slot),a.source_id,a.limit) as Promise<RecordData>;}));
      server.registerTool("authentic_request",{title:"Create authentic material job from a source episode",description:"Create an authentic-content-v1 job from a chosen episode of an agent_usable source (selection latest/oldest, index, or external_id from authentic_discover) and claim its DISCOVERY lease. Then run stages with authentic_stage_start. Reuse request_id on retries.",inputSchema:z.strictObject({request_id:id,source_id:id,level:z.enum(["A1","A2","B1","B2","C1","C2"]),agent_slot:slot.default(1),lease_ms:lease.default(3600000),selection:z.enum(["latest","oldest"]).optional(),index:z.number().int().min(0).max(499).optional(),external_id:z.string().min(1).max(1024).optional()}),annotations:museOpenIdempotentWrite},a=>safe(async()=>{await verifyWorker(o,true);return requestAuthentic(config(a.agent_slot),a) as Promise<RecordData>;}));
      server.registerTool("authentic_stage_start",{title:"Run one authentic pipeline stage",description:"Claim by job_key and run exactly one authentic stage locally: DISCOVERY, SOURCE_VALIDATION (review must confirm per-episode third-party screening), MEDIA_ACQUISITION, TRANSCRIPT_ACQUISITION (ASR), ALIGNMENT, SUBTITLE_GENERATION (translations array, one Traditional Chinese line per segment), SUBTITLE_REVIEW, LEARNING_CONTENT_GENERATION (learning_document_json), CONTENT_VALIDATION (manifest + server native validation), PUBLICATION (category + review_evidence; server-owned publish). Poll authentic_stage_status. Stage completion releases the lease; repeat for the next stage.",inputSchema:z.strictObject({request_id:id,job_key:z.string().min(1).max(200),agent_slot:slot.default(1),lease_ms:lease.default(3600000),expected_stage:z.enum(["DISCOVERY","SOURCE_VALIDATION","MEDIA_ACQUISITION","TRANSCRIPT_ACQUISITION","ALIGNMENT","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","PUBLICATION"]).optional(),job_id:id.optional(),fencing_token:fence.optional(),review:z.strictObject({approved:z.literal(true),reviewer:z.string().trim().min(1).max(120),notes:z.string().trim().min(1).max(2000)}).optional(),translations:z.array(z.string().trim().min(1).max(500)).min(1).max(20000).optional(),learning_document_json:z.string().min(2).max(2000000).optional(),category:z.string().trim().min(1).max(80).optional(),review_evidence:z.string().trim().min(12).max(2000).optional(),segment_indices:z.array(z.number().int().min(0)).min(1).max(20000).optional(),omission_reason:z.string().trim().min(1).max(1000).optional()}),annotations:museOpenIdempotentWrite},a=>safe(async()=>{
        await verifyWorker(o,true);
        return execution.start(runKey("authentic-stage",a.request_id,a.job_key,undefined,a.agent_slot),a.job_key,a,()=>runAuthenticStage(config(a.agent_slot),{request_id:a.request_id,job_key:a.job_key,agent_slot:a.agent_slot,lease_ms:a.lease_ms,expected_stage:a.expected_stage,job_id:a.job_id,fencing_token:a.fencing_token,review:a.review,translations:a.translations,learningDocument:a.learning_document_json?Buffer.from(a.learning_document_json):undefined,category:a.category,reviewEvidence:a.review_evidence,segmentIndices:a.segment_indices,omissionReason:a.omission_reason}),{stage:a.expected_stage??null,job_key:a.job_key});
      }));
      server.registerTool("authentic_segments",{title:"Read authentic transcript/aligned segments",description:"Read transcript segments (before ALIGNMENT, with overlaps_previous flags) or aligned segments (after ALIGNMENT) for an authentic job you hold a lease on. Use to review ASR text,裁選 segment_indices for ALIGNMENT, and prepare SUBTITLE_GENERATION translations. Claim first with authentic_claim. Paginate with offset/limit.",inputSchema:z.strictObject({job_id:id,fencing_token:fence,agent_slot:slot.default(1),offset:z.number().int().min(0).max(20000).default(0),limit:z.number().int().min(1).max(1000).default(200)}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return readAuthenticSegments(config(a.agent_slot),{job_id:a.job_id,fencing_token:a.fencing_token,offset:a.offset,limit:a.limit}) as Promise<RecordData>;}));
      server.registerTool("authentic_stage_status",{title:"Poll authentic stage operation",description:"Poll an authentic_stage_start operation by request_id, job_key and agent_slot. Inspect central job state before retrying after a restart.",inputSchema:z.strictObject({request_id:id,job_key:z.string().min(1).max(200),agent_slot:slot.default(1)}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return execution.status(runKey("authentic-stage",a.request_id,a.job_key,undefined,a.agent_slot));}));
      server.registerTool("yt_local_publication_find",{title:"Find central publication by request ID",description:"Reconcile a lost central publish response by original request_id.",inputSchema:z.strictObject({job_id:id,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET",jobPath(a.job_id)+"/publication-request/"+encodeURIComponent(a.request_id));}));
      server.registerTool("yt_local_publication_status",{title:"Read central publication status",description:"Read the central Publisher state after it takes ownership.",inputSchema:z.strictObject({job_id:id,publication_id:id}),annotations:museReadOnly},a=>safe(async()=>{await verifyWorker(o,true);return upstream(o,"GET",jobPath(a.job_id)+"/publications/"+encodeURIComponent(a.publication_id));}));
    }
    if(o.enableCompletion){
      if(!o.semanticOnly)server.registerTool("yt_category_list",{title:"List ELP publication categories",description:"Read the current ELP taxonomy from the configured Publisher.",inputSchema:z.strictObject({}),annotations:museReadOnly},()=>safe(async()=>{await verifyWorker(o,true);return listCategoriesRemote(config(1));}));
      server.registerTool("yt_completion_start",{title:"Complete Muse semantic stage",description:"Complete current classification, translation, learning, content or local-publication stage with exact registered evidence. Poll original request_id. Semantic review remains the agent's responsibility.",inputSchema:z.strictObject({...leaseArgs,request_id:id,candidate_sha256:digest.optional(),review_sha256:digest.optional(),category:z.string().min(1).max(60).optional(),taxonomy_hash:digest.optional(),reason:z.string().min(12).max(1000).optional()}),annotations:museIdempotentWrite},a=>safe(async()=>{
        await verifyWorker(o,true);const job=await activeJob(o,a);
        if(o.localRuntime&&job.stage==="LOCAL_PUBLICATION")throw new CoordinatorError("MUSE_LOCAL_FINAL_OPERATION_REQUIRED");
        return execution.start(runKey("completion",a.request_id,a.job_id,a.fencing_token,a.agent_slot),a.job_id,a,()=>completeStage(config(a.agent_slot),a));
      }));
      server.registerTool("yt_completion_status",{title:"Poll Muse stage completion status",description:"Poll the completion operation using its original request and lease identity. Inspect central state before retry after restart.",inputSchema:z.strictObject({...leaseArgs,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
        await verifyWorker(o,true);return execution.status(runKey("completion",a.request_id,a.job_id,a.fencing_token,a.agent_slot));
      }));
    }
    if(o.enableExecution||o.semanticOnly)server.registerTool("yt_stage_advance",{title:"Advance verified Muse task stage",description:"Advance only a source-probed DISCOVERY, verified DOWNLOAD, accepted publisher TRANSCRIPTION or frozen SUBTITLE_REVIEW. Existing central quality gates still apply.",inputSchema:z.strictObject(leaseArgs),annotations:museNonIdempotentWrite},a=>safe(async()=>{
      await verifyWorker(o,true);await activeJob(o,a);const data=await advanceVerified(config(a.agent_slot),a) as {job:RecordData};return {job:summary(data.job)};
    }));
  }
  if(o.enableLeaseWrites&&o.enablePipelineTools&&o.enableNativeValidation){
    async function nativePolicy(){const policy=await verifyWorker(o,true);if(policy.muse_native_validation!==true)throw new CoordinatorError("MUSE_NATIVE_VALIDATOR_UNAVAILABLE");return policy;}
    server.registerTool("yt_native_start",{title:"Start server-side ELP Dart validation",description:"Start actual server-side ELP Dart validation of the current exact artifacts. Poll with the same request_id; never supply a quality receipt.",inputSchema:z.strictObject({...leaseArgs,request_id:id}),annotations:museIdempotentWrite},a=>safe(async()=>{
      await nativePolicy();return upstream(o,"POST",jobPath(a.job_id)+"/native-validation/start",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,request_id:a.request_id}});
    }));
    server.registerTool("yt_native_status",{title:"Poll server-side ELP Dart validation",description:"Poll native validation with the live lease. After a Coordinator restart, start again with the same current inputs.",inputSchema:z.strictObject({...leaseArgs,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
      await nativePolicy();return upstream(o,"GET",jobPath(a.job_id)+"/native-validation/status/"+encodeURIComponent(a.request_id),{slot:a.agent_slot,fence:a.fencing_token});
    }));
    server.registerTool("yt_native_advance",{title:"Advance NATIVE_VALIDATION stage",description:"Advance NATIVE_VALIDATION only after a trusted exact-hash server receipt exists. Existing Coordinator gates remain authoritative.",inputSchema:z.strictObject(leaseArgs),annotations:museNonIdempotentWrite},a=>safe(async()=>{
      await nativePolicy();const data=await upstream(o,"POST",jobPath(a.job_id)+"/native-validation/advance",{slot:a.agent_slot,body:{fencing_token:a.fencing_token}});return {job:summary(data.job as RecordData)};
    }));
    if(o.enablePublication){
      server.registerTool("yt_publication_prepare",{title:"Prepare server-owned Firebase publication",description:"Request existing server-owned publication for a V3 job only with a trusted server native receipt and all existing gates. Never supply credentials or receipts.",inputSchema:z.strictObject({...leaseArgs,request_id:id,manifest_hash:digest}),annotations:museOpenIdempotentWrite},a=>safe(async()=>{
        const policy=await nativePolicy();if(policy.muse_publication_policy!==1)throw new CoordinatorError("MUSE_PUBLICATION_POLICY_REQUIRED");
        const data=await upstream(o,"POST",jobPath(a.job_id)+"/publications/prepare",{slot:a.agent_slot,body:{fencing_token:a.fencing_token,idempotency_key:a.request_id,manifest_hash:a.manifest_hash,require_server_native:true}});
        return {publication_id:data.publication_id,state:data.state,publication_generation:data.publication_generation,manifest_hash:data.manifest_hash,server_owned:data.server_owned};
      }));
      server.registerTool("yt_publication_find",{title:"Find Firebase publication by request ID",description:"Reconcile a lost prepare response using its original request_id. Never blindly retry publication after ownership transfers.",inputSchema:z.strictObject({job_id:id,request_id:id}),annotations:museReadOnly},a=>safe(async()=>{
        const policy=await verifyWorker(o,true);if(policy.muse_publication_policy!==1)throw new CoordinatorError("MUSE_PUBLICATION_POLICY_REQUIRED");
        return upstream(o,"GET",jobPath(a.job_id)+"/publication-request/"+encodeURIComponent(a.request_id));
      }));
      server.registerTool("yt_publication_status",{title:"Poll server-owned Firebase publication status",description:"Poll server-owned publication requested by this dedicated worker. No live lease is needed after publication takes ownership.",inputSchema:z.strictObject({job_id:id,publication_id:id}),annotations:museReadOnly},a=>safe(async()=>{
        await verifyWorker(o,true);return upstream(o,"GET",jobPath(a.job_id)+"/publications/"+encodeURIComponent(a.publication_id));
      }));
    }
  }
  return server;
}
function reject(res:ServerResponse,status:number,code:string){
  res.writeHead(status,{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff",...(status===405?{allow:"POST"}:{}),...(status===401?{"www-authenticate":"Bearer"}:{})});
  res.end(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32000,message:code}}));
}
async function readBody(req:IncomingMessage){
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of req){const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=bytes.length;if(size>LIMIT)throw Error("MUSE_REQUEST_TOO_LARGE");chunks.push(bytes);}
  return Buffer.concat(chunks).toString("utf8");
}
async function transfer(o:MuseGatewayOptions,bundle:SkillBundle|undefined,req:IncomingMessage,res:ServerResponse){
  let ticket:Ticket;
  try{ticket=verifyTicket(req.url!.slice("/transfer/".length),o.workerCredential);}catch{reject(res,403,"MUSE_TRANSFER_DENIED");return;}
  try{
    await verifyWorker(o,ticket.kind==="artifact");
    if(ticket.kind==="skill"){
      const file=bundle?.files.get(ticket.name);
      if(req.method!=="GET"||!file||file.sha256!==ticket.sha256){reject(res,403,"MUSE_TRANSFER_DENIED");return;}
      res.writeHead(200,{"content-type":"application/octet-stream","content-length":file.bytes.length,"x-content-sha256":file.sha256,"cache-control":"no-store","x-content-type-options":"nosniff"});res.end(file.bytes);return;
    }
    if(!o.enableLeaseWrites||!o.enablePipelineTools||req.method!==ticket.method){reject(res,403,"MUSE_TRANSFER_DENIED");return;}
    if(ticket.method==="PUT"&&Number(req.headers["content-length"]??-1)!==ticket.size_bytes){reject(res,400,"MUSE_TRANSFER_SIZE_MISMATCH");return;}
    const job=await activeJob(o,ticket);
    if(ticket.exp<=Date.now()||Number(job.lease_until_ms)<=Date.now())throw new CoordinatorError("MUSE_LEASE_EXPIRED");
    const {base}=validateOptions(o);
    const response=await fetch(base+API+"/jobs/"+encodeURIComponent(ticket.job_id)+"/artifacts/"+ticket.sha256+"/content",{
      method:ticket.method,redirect:"error",signal:AbortSignal.timeout(Math.max(1,Math.min(120000,ticket.exp-Date.now()))),
      headers:{authorization:"Bearer "+o.workerCredential,"x-maintenance-protocol":"2","x-bbc-agent-slot":String(ticket.agent_slot),"x-fencing-token":String(ticket.fencing_token),...(ticket.method==="PUT"?{"content-length":String(ticket.size_bytes),"content-type":"application/octet-stream"}:{})},
      ...(ticket.method==="PUT"?{body:req as unknown as BodyInit,duplex:"half"}:{})
    } as RequestInit);
    if(!response.ok){await response.body?.cancel();reject(res,response.status>=400&&response.status<500?response.status:502,"MUSE_UPSTREAM_TRANSFER_FAILED");return;}
    if(ticket.method==="GET"&&(Number(response.headers.get("content-length"))!==ticket.size_bytes||response.headers.get("x-content-sha256")!==ticket.sha256)){await response.body?.cancel();reject(res,502,"MUSE_TRANSFER_INTEGRITY_FAILED");return;}
    const headers:Record<string,string>={"cache-control":"no-store","x-content-type-options":"nosniff","content-type":ticket.method==="GET"?"application/octet-stream":"application/json"};
    if(ticket.method==="GET"){headers["content-length"]=String(ticket.size_bytes);headers["x-content-sha256"]=ticket.sha256;}
    res.writeHead(response.status,headers);
    if(response.body)await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),res);else res.end();
  }catch{if(!res.headersSent)reject(res,502,"MUSE_TRANSFER_FAILED_RECONCILE");else res.destroy();}
}
export function createMuseGateway(o:MuseGatewayOptions){
  validateOptions(o);
  o={...o,runtimeIdentity:loadRuntimeIdentity()};
  const bundle=o.skillRoot?loadSkillBundle(o.skillRoot):undefined;
  const execution=new ExecutionRegistry();
  const expected=Buffer.from(o.clientKeySha256,"hex");let active=0,paused=false;
  const server=createServer(async(req,res)=>{
    if(paused){reject(res,503,"MUSE_LOCAL_RESTART_PENDING");return;}
    if(req.url?.startsWith("/transfer/")){
      if(req.headers.host!==o.allowedHost||req.headers.origin!==undefined){reject(res,403,"MUSE_HOST_OR_ORIGIN_INVALID");return;}
      if(active>=8){reject(res,429,"MUSE_BUSY");return;}
      active++;try{await transfer(o,bundle,req,res);}finally{active--;}return;
    }
    if(req.url!=="/mcp"){reject(res,404,"MUSE_ROUTE_NOT_FOUND");return;}
    if(req.method!=="POST"){reject(res,405,"MUSE_POST_ONLY");return;}
    if(req.headers.host!==o.allowedHost||req.headers.origin!==undefined){reject(res,403,"MUSE_HOST_OR_ORIGIN_INVALID");return;}
    const auth=req.headers.authorization;
    if(!auth?.startsWith("Bearer ")||auth.length>1024||!timingSafeEqual(sha256(auth.slice(7)),expected)){reject(res,401,"MUSE_AUTH_REQUIRED");return;}
    if(active>=8){reject(res,429,"MUSE_BUSY");return;}
    if(Number(req.headers["content-length"]??0)>LIMIT){reject(res,413,"MUSE_REQUEST_TOO_LARGE");return;}
    active++;
    let mcp:McpServer|undefined;
    try{
      const body=await readBody(req);
      const parsed:unknown=JSON.parse(body);
      if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)){reject(res,400,"MUSE_SINGLE_JSON_RPC_REQUIRED");return;}
      const message=parsed as RecordData;
      if(!["initialize","notifications/initialized","tools/list","tools/call","ping"].includes(String(message.method))){reject(res,400,"MUSE_METHOD_NOT_ALLOWED");return;}
      // Each request has its own stateless SDK transport. All authorization is per request.
      mcp=createMcp(o,bundle,execution);
      const transport=new WebStandardStreamableHTTPServerTransport({enableJsonResponse:true});
      await mcp.connect(transport);
      const headers=new Headers();
      for(const name of ["accept","content-type","mcp-protocol-version"]){const value=req.headers[name];if(typeof value==="string")headers.set(name,value);}
      const request=new Request("http://"+o.allowedHost+"/mcp",{method:"POST",headers,body});
      const response=await transport.handleRequest(request);
      const bytes=Buffer.from(await response.arrayBuffer());
      const responseHeaders:Record<string,string>={"cache-control":"no-store","x-content-type-options":"nosniff"};
      for(const name of ["content-type","mcp-protocol-version"]){const value=response.headers.get(name);if(value)responseHeaders[name]=value;}
      res.writeHead(response.status,responseHeaders);res.end(bytes);
    }catch(error){if(!res.headersSent)reject(res,error instanceof SyntaxError?400:error instanceof Error&&error.message==="MUSE_REQUEST_TOO_LARGE"?413:500,"MUSE_REQUEST_FAILED");else res.destroy();}
    finally{active--;if(mcp)await mcp.close().catch(()=>{});}
  });
  server.requestTimeout=25_000;server.headersTimeout=10_000;server.keepAliveTimeout=5_000;
  return Object.assign(server,{tryPauseForRestart(){if(active!==0||paused)return false;paused=true;return true;},resumeAfterDeferredRestart(){paused=false;}});
}
