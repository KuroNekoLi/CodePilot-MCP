import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { checkedArtifactLimit, DEFAULT_ARTIFACT_BYTES, HARD_ARTIFACT_BYTES, digestChunks, digestFile } from "./artifact-stream.js";
import { z } from "zod";
import {
  assertWorkerLease, authenticateWorker, claimNextJob, createJobs, exportProgressCsv, getJob, hashCanonical,
  idempotent, issueWorker, listEvents, listJobs, openCoordinatorDatabase,
  registerArtifact, registerWorkflow, releaseLease, renewLease, reportCheckpoint,
  listJobArtifacts, listJobQualityReceipts, revokeWorker, stats, submitQualityReceipt, updateWorkerCapabilities,
  type CoordinatorStatus, type StageDefinition, recoverBbcCoordinatorStage, requestBbcRevision, completedBbcReplay, beginBbcPublication, resumeBbcPublication, assertBbcPublisherOwnership, completeBbcPublication, markBbcPublicationAmbiguous, type BbcPublicationIntent, type BbcPublisherTarget,
} from "./store.js";

export type CoordinatorServerOptions = { databasePath: string; artifactDirectory: string; adminToken: string; dashboardToken?: string; maxArtifactBytes?: number; maxArtifactStorageBytes?: number; maxConcurrentUploads?: number; bbcPublisher?: {target:BbcPublisherTarget; publish:(intent:BbcPublicationIntent, artifacts:ReadonlyMap<string,string>, assertOwned:()=>void)=>Promise<Record<string,unknown>>} };
const API = "/api/v1";
const JSON_LIMIT = 256 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const capabilitiesSchema = z.array(z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/)).max(100);
const leaseSchema = z.object({ fencing_token: z.number().int().positive() });
const statusSchema = z.enum(["PENDING","RUNNING","RETRYABLE","BLOCKED","REVIEW_REQUIRED","FAILED","CANCELLED","COMPLETED"]);
const workflowSchema = z.object({ workflow_id:idSchema,version:z.string().min(1).max(40),stages:z.array(z.object({
  id:idSchema,required_capabilities:capabilitiesSchema.optional(),completion_artifacts:capabilitiesSchema.optional(),completion_receipts:capabilitiesSchema.optional(),
})).min(1).max(100) });
const workerSchema = z.object({worker_id:idSchema,device_id:idSchema,runtime_id:idSchema,session_id:idSchema,instance_id:idSchema,
  platform:z.enum(["darwin","win32","linux"]),capabilities:capabilitiesSchema});
const jobSchema = z.object({job_key:idSchema,title:z.string().trim().min(1).max(500),stage:idSchema.optional(),priority:z.number().int().min(-1000).max(1000).optional(),max_attempts:z.number().int().min(1).max(20).optional(),checkpoint:z.record(z.string(),z.unknown()).optional()});
const jobsSchema = z.object({jobs:z.array(jobSchema).min(1).max(500)});
const checkpointSchema = z.object({fencing_token:z.number().int().positive(),stage:idSchema,status:statusSchema,patch:z.record(z.string(),z.unknown()).optional(),checkpoint:z.record(z.string(),z.unknown()).optional()});
const artifactSchema = z.object({fencing_token:z.number().int().positive(),sha256:z.string().regex(HASH),size_bytes:z.number().int().min(0).max(HARD_ARTIFACT_BYTES),artifact_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),schema_version:z.string().max(100).optional(),validator_version:z.string().max(100).optional(),dependency_hash:z.string().regex(HASH).optional()});
const receiptSchema = z.object({fencing_token:z.number().int().positive(),receipt_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),receipt_sha256:z.string().regex(HASH),dependency_hash:z.string().regex(HASH),validator_version:z.string().min(1).max(100),payload:z.record(z.string(),z.unknown())});

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string,string> = {}) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status,{"content-type":"application/json; charset=utf-8","content-length":String(bytes.length),"cache-control":"no-store","x-content-type-options":"nosniff",...headers});
  res.end(bytes);
}
function fail(res: ServerResponse, status: number, code: string, requestId: string, retryable = false) {
  send(res,status,{error:{code,message:code.replaceAll("_"," ").toLowerCase(),retryable,request_id:requestId}});
}
async function bodyBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > maxBytes) throw new Error("COORDINATOR_REQUEST_TOO_LARGE");
  const chunks:Buffer[]=[];let size=0;
  for await (const chunk of req) { const value=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=value.length;if(size>maxBytes)throw new Error("COORDINATOR_REQUEST_TOO_LARGE");chunks.push(value); }
  return Buffer.concat(chunks,size);
}
async function jsonBody(req:IncomingMessage):Promise<unknown> {
  const bytes=await bodyBytes(req,JSON_LIMIT);
  try{return JSON.parse(bytes.toString("utf8"));}catch{throw new Error("COORDINATOR_JSON_INVALID");}
}
function bearer(req:IncomingMessage):string|null {
  const value=req.headers.authorization;
  if(typeof value!=="string"||!value.startsWith("Bearer "))return null;
  return value.slice(7).trim();
}
function adminAllowed(req:IncomingMessage,expected:string):boolean {
  const value=req.headers["x-coordinator-admin-token"];
  if(typeof value!=="string"||value.length<32)return false;
  const a=Buffer.from(createHash("sha256").update(value).digest("hex"),"hex"),b=Buffer.from(createHash("sha256").update(expected).digest("hex"),"hex");
  return timingSafeEqual(a,b);
}
function dashboardAllowed(req:IncomingMessage,expected:string|undefined):boolean {
  const value=req.headers["x-coordinator-dashboard-token"];
  if(!expected||typeof value!=="string"||value.length<32)return false;
  const a=Buffer.from(createHash("sha256").update(value).digest("hex"),"hex"),b=Buffer.from(createHash("sha256").update(expected).digest("hex"),"hex");
  return timingSafeEqual(a,b);
}
const DASHBOARD_HTML=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Workflow Coordinator</title><style>body{font:15px system-ui;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#18212f}input,button{font:inherit;padding:.5rem}table{border-collapse:collapse;width:100%;margin-top:1rem}td,th{border-bottom:1px solid #ccd3dc;padding:.45rem;text-align:left}pre{white-space:pre-wrap;color:#536170}.grid{display:flex;gap:1rem;flex-wrap:wrap}.card{background:#f3f6f9;border-radius:.5rem;padding:1rem;min-width:140px}</style><h1>Workflow Coordinator</h1><p>Read-only status. Access value is kept in this page's memory only.</p><form id="form"><input id="access" type="password" autocomplete="off" placeholder="Dashboard access value" required><button>Connect</button></form><p id="status">Not connected</p><div id="summary" class="grid"></div><table><thead><tr><th>Job</th><th>Stage</th><th>Status</th><th>Attempt</th><th>Worker</th><th>Lease until</th></tr></thead><tbody id="jobs"></tbody></table><script>let accessValue='';const status=document.querySelector('#status');function cell(row,value){const td=document.createElement('td');td.textContent=String(value??'');row.append(td)}async function refresh(){if(!accessValue)return;try{const r=await fetch('/api/v1/dashboard',{headers:{'x-coordinator-dashboard-token':accessValue}});if(!r.ok)throw Error('HTTP '+r.status);const d=await r.json();status.textContent='Updated '+new Date().toLocaleTimeString();const s=document.querySelector('#summary');s.replaceChildren();const cards=[['Jobs',d.job_count],['Running',d.running_count],['Workers',d.workers.length],['Artifact storage',d.artifact_disk_bytes+' / '+d.artifact_quota_bytes+' bytes']];for(const [k,v] of cards){const c=document.createElement('div');c.className='card';const b=document.createElement('b');b.textContent=k;c.append(b,document.createElement('br'),document.createTextNode(v));s.append(c)}const body=document.querySelector('#jobs');body.replaceChildren();for(const j of d.jobs){const tr=document.createElement('tr');cell(tr,j.job_key);cell(tr,j.stage);cell(tr,j.status);cell(tr,j.attempt);cell(tr,j.lease_owner);cell(tr,j.lease_until_ms?new Date(j.lease_until_ms).toLocaleString():'');body.append(tr)}}catch(e){status.textContent='Unavailable: '+e.message}}document.querySelector('#form').addEventListener('submit',e=>{e.preventDefault();accessValue=document.querySelector('#access').value;refresh()});setInterval(refresh,30000);</script>`;
function parsed<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);if(!result.success)throw new Error("COORDINATOR_INPUT_INVALID");return result.data;
}
function artifactPath(root:string,sha256:string) {
  if(!HASH.test(sha256))throw new Error("COORDINATOR_ARTIFACT_HASH_INVALID");
  const base=resolve(root),folder=join(base,sha256.slice(0,2)),path=join(folder,sha256);
  if(!path.startsWith(base+"/"))throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
  return {base,folder,path,key:`${sha256.slice(0,2)}/${sha256}`};
}
function artifactDiskBytes(root:string,exclude:ReadonlySet<string>=new Set()):number {
  let bytes=0;
  for(const entry of readdirSync(root,{withFileTypes:true})){
    const path=join(root,entry.name);if(exclude.has(path))continue;const stat=lstatSync(path);
    if(stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
    if(stat.isDirectory())bytes+=artifactDiskBytes(path,exclude);else if(stat.isFile())bytes+=stat.size;else throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
  }
  return bytes;
}
function previewArtifactGc(db:ReturnType<typeof openCoordinatorDatabase>,root:string,graceMs:number,now:number){
  const referenced=new Set((db.prepare("SELECT sha256 FROM coordinator_artifacts").all() as Array<{sha256:string}>).map(row=>row.sha256)),orphans:Array<{sha256:string;size_bytes:number;age_ms:number}> = [];
  for(const folder of readdirSync(root,{withFileTypes:true})){
    if(!folder.isDirectory())continue;const dir=join(root,folder.name);if(lstatSync(dir).isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
    for(const file of readdirSync(dir,{withFileTypes:true})){
      if(!file.isFile()||!HASH.test(file.name)||referenced.has(file.name))continue;
      const path=join(dir,file.name),stat=lstatSync(path);if(stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
      const age=Math.max(0,now-stat.mtimeMs);if(age>=graceMs)orphans.push({sha256:file.name,size_bytes:stat.size,age_ms:age});
    }
  }
  return {mode:"preview_only",eligible_count:orphans.length,eligible_bytes:orphans.reduce((n,item)=>n+item.size_bytes,0),grace_ms:graceMs,artifacts:orphans};
}
async function verifyStoredArtifact(path:string,sha256:string,max:number) {
  const result=await digestFile(path,max);
  if(result.sha256!==sha256)throw new Error("COORDINATOR_ARTIFACT_STORE_HASH_MISMATCH");
  return result.size_bytes;
}
export function createCoordinatorServer(options:CoordinatorServerOptions):Server {
  if(options.adminToken.length<32)throw new Error("COORDINATOR_ADMIN_TOKEN_TOO_SHORT");
  const db=openCoordinatorDatabase(options.databasePath),artifactRoot=resolve(options.artifactDirectory),maxArtifactBytes=checkedArtifactLimit(options.maxArtifactBytes??DEFAULT_ARTIFACT_BYTES),maxArtifactStorageBytes=options.maxArtifactStorageBytes??1024*1024*1024;
  if(!Number.isSafeInteger(maxArtifactStorageBytes)||maxArtifactStorageBytes<maxArtifactBytes)throw new Error("COORDINATOR_ARTIFACT_QUOTA_INVALID");
  const maxConcurrentUploads=options.maxConcurrentUploads??4;
  if(!Number.isSafeInteger(maxConcurrentUploads)||maxConcurrentUploads<1||maxConcurrentUploads>16)throw new Error("COORDINATOR_UPLOAD_CONCURRENCY_INVALID");
  let reservedArtifactBytes=0,activeUploads=0;
  const activeTemps=new Set<string>();
  mkdirSync(artifactRoot,{recursive:true,mode:0o700});
  async function executeBbcPublication(intent:BbcPublicationIntent){
    const publisher=options.bbcPublisher!;
    try{
      const artifacts=new Map<string,string>();
      for(const ref of intent.artifact_refs){
        const target=artifactPath(artifactRoot,ref.sha256);
        if(target.key!==ref.storage_key||await verifyStoredArtifact(target.path,ref.sha256,maxArtifactBytes)!==ref.size_bytes)throw new Error("COORDINATOR_BBC_ARTIFACT_MISMATCH");
        artifacts.set(ref.sha256,target.path);
      }
      const assertOwned=()=>assertBbcPublisherOwnership(db,intent);
      assertOwned();
      const receipt=await publisher.publish(intent,artifacts,assertOwned);
      for(const ref of intent.artifact_refs)if(await verifyStoredArtifact(artifacts.get(ref.sha256)!,ref.sha256,maxArtifactBytes)!==ref.size_bytes)throw new Error("COORDINATOR_BBC_ARTIFACT_MISMATCH");
      const completed=completeBbcPublication(db,intent,receipt);
      return {publication_id:intent.publication_id,state:"COMPLETED",job:completed};
    }catch(error){markBbcPublicationAmbiguous(db,intent);throw error;}
  }
  const server=createServer(async(req,res)=>{
    const requestId=randomUUID(),method=req.method??"GET",url=new URL(req.url??"/","http://coordinator.local"),path=url.pathname;
    try{
      if(method==="GET"&&path==="/healthz")return send(res,200,{status:"ok"});
      if(method==="GET"&&path==="/readyz"){db.prepare("SELECT 1").get();return send(res,200,{status:"ready",schema_version:Number(db.pragma("user_version",{simple:true}))});}
      if(method==="GET"&&path==="/dashboard"){res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'","x-content-type-options":"nosniff"});res.end(DASHBOARD_HTML);return;}
      if(method==="GET"&&path===`${API}/dashboard`){if(!dashboardAllowed(req,options.dashboardToken))return fail(res,401,"COORDINATOR_DASHBOARD_AUTH_REQUIRED",requestId);const summary=stats(db),jobs=listJobs(db,{workflow_id:"bbc-pipeline-v1",limit:200}).map(({checkpoint:_checkpoint,...job})=>job),now=Date.now(),workerRows=summary.workers.map(worker=>({...worker,active:Number(worker.last_seen_ms)>now-90_000}));return send(res,200,{job_count:summary.jobs.filter((row:any)=>row.workflow_id==="bbc-pipeline-v1").reduce((count:number,row:any)=>count+Number(row.count),0),running_count:summary.jobs.filter((row:any)=>row.workflow_id==="bbc-pipeline-v1"&&row.status==="RUNNING").reduce((count:number,row:any)=>count+Number(row.count),0),jobs,workers:workerRows,artifact_disk_bytes:artifactDiskBytes(artifactRoot),artifact_quota_bytes:maxArtifactStorageBytes});}
      if(path.startsWith(`${API}/admin/`)){
        if(!adminAllowed(req,options.adminToken))return fail(res,401,"COORDINATOR_ADMIN_AUTH_REQUIRED",requestId);
        if(method==="POST"&&path===`${API}/admin/workflows`){const input=parsed(workflowSchema,await jsonBody(req));return send(res,201,registerWorkflow(db,input as {workflow_id:string;version:string;stages:StageDefinition[]}));}
        if(method==="POST"&&path===`${API}/admin/workers`){const input=parsed(workerSchema,await jsonBody(req));const key=req.headers["idempotency-key"];if(typeof key!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(key))throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");const requestHash=hashCanonical(input);const token=createHmac("sha256",options.adminToken).update(`worker:${key}:${requestHash}`).digest("base64url");return send(res,201,issueWorker(db,input,Date.now(),token));}
        const revoke=path.match(new RegExp(`^${API}/admin/workers/([^/]+)$`));
        if(method==="DELETE"&&revoke)return send(res,200,revokeWorker(db,decodeURIComponent(revoke[1]!)));
        if(method==="GET"&&path===`${API}/admin/jobs`){const rawStatus=url.searchParams.get("status"),status=rawStatus as CoordinatorStatus|null,workflowId=url.searchParams.get("workflow_id");return send(res,200,{jobs:listJobs(db,{...(workflowId?{workflow_id:workflowId}:{}),...(status?{status}:{}),limit:Number(url.searchParams.get("limit")??50),offset:Number(url.searchParams.get("offset")??0)})});}
        if(method==="GET"&&path===`${API}/admin/stats`)return send(res,200,{...stats(db),artifact_disk_bytes:artifactDiskBytes(artifactRoot),artifact_quota_bytes:maxArtifactStorageBytes});
        if(method==="GET"&&path===`${API}/admin/artifacts/gc-preview`){const hours=Number(url.searchParams.get("older_than_hours")??72);if(!Number.isFinite(hours)||hours<1||hours>24*365)throw new Error("COORDINATOR_GC_GRACE_INVALID");return send(res,200,previewArtifactGc(db,artifactRoot,hours*60*60_000,Date.now()));}
        if(method==="GET"&&path===`${API}/admin/jobs/export.csv`){const workflowId=url.searchParams.get("workflow_id");if(!workflowId)throw new Error("COORDINATOR_WORKFLOW_REQUIRED");const csv=exportProgressCsv(db,workflowId);res.writeHead(200,{"content-type":"text/csv; charset=utf-8","content-disposition":`attachment; filename=${workflowId}-progress.csv`,"cache-control":"no-store"});res.end(csv);return;}
        const revision=path.match(new RegExp("^"+API+"/admin/jobs/([^/]+)/request-revision$"));
        if(method==="POST"&&revision){
          const jobId=decodeURIComponent(revision[1]!);
          const input=parsed(z.object({expected_generation:z.number().int().positive(),hashes:z.object({media:z.string().regex(HASH),subtitle:z.string().regex(HASH),learning_content:z.string().regex(HASH)}).strict()}).strict(),await jsonBody(req));
          const key=req.headers["idempotency-key"];
          if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");
          return send(res,200,idempotent(db,"bbc-revision:"+jobId,key,input,Date.now(),()=>({job:requestBbcRevision(db,jobId,input)})));
        }
        const publicationRecovery=path.match(new RegExp("^"+API+"/admin/jobs/([^/]+)/recover-publication$"));
        if(method==="POST"&&publicationRecovery){
          if(!options.bbcPublisher)return fail(res,503,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE",requestId,true);
          const intent=resumeBbcPublication(db,decodeURIComponent(publicationRecovery[1]!),options.bbcPublisher.target);
          return send(res,200,await executeBbcPublication(intent));
        }
        const recovery=path.match(new RegExp("^"+API+"/admin/jobs/([^/]+)/recover-stage$"));
        if(method==="POST"&&recovery)return send(res,200,{job:recoverBbcCoordinatorStage(db,decodeURIComponent(recovery[1]!))});
        const events=path.match(new RegExp(`^${API}/admin/jobs/([^/]+)/events$`));
        if(method==="GET"&&events)return send(res,200,{events:listEvents(db,decodeURIComponent(events[1]!),Number(url.searchParams.get("limit")??100))});
        return fail(res,404,"COORDINATOR_ROUTE_NOT_FOUND",requestId);
      }
      const token=bearer(req);if(!token)return fail(res,401,"COORDINATOR_AUTH_REQUIRED",requestId);
      const worker=authenticateWorker(db,token);
      const cap=path.match(new RegExp(`^${API}/workers/([^/]+)/capabilities$`));
      if(method==="PUT"&&cap){const workerId=decodeURIComponent(cap[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);const input=parsed(z.object({capabilities:capabilitiesSchema}),await jsonBody(req));if(input.capabilities.some(capability=>!worker.capabilities.includes(capability)))return fail(res,403,"COORDINATOR_CAPABILITY_ESCALATION_FORBIDDEN",requestId);return send(res,200,updateWorkerCapabilities(db,workerId,input.capabilities));}
      const workerStatus=path.match(new RegExp(`^${API}/workers/([^/]+)$`));
      if(method==="GET"&&workerStatus){const workerId=decodeURIComponent(workerStatus[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);return send(res,200,{worker_id:worker.worker_id,capabilities:worker.capabilities});}
      const heartbeat=path.match(new RegExp(`^${API}/workers/([^/]+)/heartbeat$`));
      if(method==="POST"&&heartbeat){const workerId=decodeURIComponent(heartbeat[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);return send(res,200,{worker_id:worker.worker_id,capabilities:worker.capabilities,server_time_ms:Date.now()});}
      const workflowJobs=path.match(new RegExp(`^${API}/workflows/([^/]+)/jobs$`));
      if(method==="GET"&&workflowJobs){const workflowId=decodeURIComponent(workflowJobs[1]!);const rawStatus=url.searchParams.get("status"),status=rawStatus as CoordinatorStatus|null;const jobs=listJobs(db,{workflow_id:workflowId,...(status?{status}:{}),limit:Number(url.searchParams.get("limit")??50),offset:Number(url.searchParams.get("offset")??0)}).map(({checkpoint:_checkpoint,...job})=>job);return send(res,200,{jobs});}
      if(method==="POST"&&workflowJobs){const workflowId=decodeURIComponent(workflowJobs[1]!);const input=parsed(jobsSchema,await jsonBody(req));if(!worker.capabilities.includes("bbc.pipeline"))return fail(res,403,"COORDINATOR_JOB_CREATION_FORBIDDEN",requestId);if(input.jobs.some(item=>item.stage!==undefined&&item.stage!=="DISCOVERY"))return fail(res,403,"COORDINATOR_INITIAL_STAGE_FORBIDDEN",requestId);const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");authenticateWorker(db,token);const jobs=input.jobs.map(item=>({job_key:item.job_key,title:item.title,stage:"DISCOVERY",...(item.priority!==undefined?{priority:item.priority}:{}),...(item.max_attempts!==undefined?{max_attempts:item.max_attempts}:{}),...(item.checkpoint?{checkpoint:item.checkpoint}:{})}));return send(res,200,idempotent(db,`jobs-${hashCanonical(workflowId).slice(0,40)}`,key,input,Date.now(),()=>({jobs:createJobs(db,workflowId,jobs)})));}
      const claim=path.match(new RegExp(`^${API}/workflows/([^/]+)/jobs/claim$`));
      if(method==="POST"&&claim){const workflowId=decodeURIComponent(claim[1]!);const input=parsed(z.object({lease_ms:z.number().int().min(30_000).max(3_600_000).optional(),job_key:idSchema.optional()}),await jsonBody(req));const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");return send(res,200,idempotent(db,`claim-${hashCanonical([worker.worker_id,workflowId]).slice(0,40)}`,key,input,Date.now(),()=>({job:claimNextJob(db,worker.worker_id,workflowId,input.lease_ms,Date.now(),input.job_key)})));}
      const artifactPut=path.match(new RegExp(`^${API}/jobs/([^/]+)/artifacts/([a-f0-9]{64})/content$`));
      if(method==="PUT"&&artifactPut){const jobId=decodeURIComponent(artifactPut[1]!),fencingToken=Number(req.headers["x-fencing-token"]);if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");assertWorkerLease(db,jobId,worker.worker_id,fencingToken);const sha=artifactPut[2]!,target=artifactPath(artifactRoot,sha);
        const declared=req.headers["content-length"];
        if(typeof declared!=="string"||!/^\d+$/.test(declared))throw new Error("COORDINATOR_ARTIFACT_LENGTH_REQUIRED");
        const size=Number(declared);
        if(!Number.isSafeInteger(size)||size>maxArtifactBytes)throw new Error("COORDINATOR_ARTIFACT_TOO_LARGE");
        if(activeUploads>=maxConcurrentUploads)return fail(res,503,"COORDINATOR_UPLOAD_BUSY",requestId,true);
        mkdirSync(target.folder,{recursive:true,mode:0o700});
        for(const path of [target.base,target.folder]){const stat=lstatSync(path);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_DIRECTORY_UNSAFE");}
        const alreadyStored=existsSync(target.path),reserve=alreadyStored?0:size;
        if(artifactDiskBytes(artifactRoot,activeTemps)+reservedArtifactBytes+reserve>maxArtifactStorageBytes)throw new Error("COORDINATOR_ARTIFACT_QUOTA_EXCEEDED");
        const temp=join(target.folder,"."+sha+"."+randomUUID()+".tmp");
        reservedArtifactBytes+=reserve;activeUploads++;
        if(!alreadyStored)activeTemps.add(temp);
        try{
          const digest=await digestChunks(req,size,alreadyStored?undefined:temp);
          if(!req.complete||digest.size_bytes!==size)throw new Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");
          if(digest.sha256!==sha)throw new Error("COORDINATOR_ARTIFACT_HASH_MISMATCH");
          assertWorkerLease(db,jobId,worker.worker_id,fencingToken);
          let created=false;
          if(!alreadyStored){
            try{linkSync(temp,target.path);created=true;}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
          }
          if(!created){
            if(await verifyStoredArtifact(target.path,sha,maxArtifactBytes)!==size)throw new Error("COORDINATOR_ARTIFACT_STORE_CONFLICT");
            assertWorkerLease(db,jobId,worker.worker_id,fencingToken);
          }
          return send(res,201,{sha256:sha,storage_key:target.key,size_bytes:size,created});
        }finally{
          try{if(!alreadyStored&&existsSync(temp))unlinkSync(temp);}finally{activeTemps.delete(temp);reservedArtifactBytes-=reserve;activeUploads--;}
        }
      }
      const artifactGet=path.match(new RegExp(`^${API}/jobs/([^/]+)/artifacts/([a-f0-9]{64})/content$`));
      if(method==="GET"&&artifactGet){const jobId=decodeURIComponent(artifactGet[1]!),sha=artifactGet[2]!,fencingToken=Number(req.headers["x-fencing-token"]);if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");assertWorkerLease(db,jobId,worker.worker_id,fencingToken);if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=? LIMIT 1").get(jobId,sha))return fail(res,404,"COORDINATOR_ARTIFACT_NOT_FOUND",requestId);const target=artifactPath(artifactRoot,sha);if(!existsSync(target.path))return fail(res,404,"COORDINATOR_ARTIFACT_NOT_FOUND",requestId);const size=await verifyStoredArtifact(target.path,sha,maxArtifactBytes);res.writeHead(200,{"content-type":"application/octet-stream","content-length":String(size),"cache-control":"private, no-store","x-content-sha256":sha});await pipeline(createReadStream(target.path),res);return;}
      const jobMatch=path.match(new RegExp(`^${API}/jobs/([^/]+)(?:/(.*))?$`));
      if(jobMatch){const jobId=decodeURIComponent(jobMatch[1]!),action=jobMatch[2]??"";if(method==="GET"&&!action){const fencingToken=Number(req.headers["x-fencing-token"]);if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");assertWorkerLease(db,jobId,worker.worker_id,fencingToken);const job=getJob(db,jobId);if(!job)return fail(res,404,"COORDINATOR_JOB_NOT_FOUND",requestId);return send(res,200,{job});}
        if(method==="GET"&&action==="artifacts"){const fencingToken=Number(req.headers["x-fencing-token"]);assertWorkerLease(db,jobId,worker.worker_id,fencingToken);return send(res,200,{artifacts:listJobArtifacts(db,jobId)});}
        if(method==="GET"&&action==="quality-receipts"){const fencingToken=Number(req.headers["x-fencing-token"]);assertWorkerLease(db,jobId,worker.worker_id,fencingToken);return send(res,200,{receipts:listJobQualityReceipts(db,jobId)});}
        if(method==="POST"&&action==="lease/renew"){const input=parsed(leaseSchema.extend({lease_ms:z.number().int().min(30_000).max(3_600_000).optional()}),await jsonBody(req));return send(res,200,renewLease(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input.lease_ms));}
        if(method==="POST"&&action==="lease/release"){const input=parsed(leaseSchema,await jsonBody(req));return send(res,200,releaseLease(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token}));}
        if(method==="PUT"&&action==="checkpoint"){const input=parsed(checkpointSchema,await jsonBody(req));return send(res,200,{job:reportCheckpoint(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{stage:input.stage,status:input.status,...(input.patch?{patch:input.patch}:{}),...(input.checkpoint?{checkpoint:input.checkpoint}:{})})});}
        if(method==="POST"&&action==="artifacts"){const input=parsed(artifactSchema,await jsonBody(req));const target=artifactPath(artifactRoot,input.sha256);if(!existsSync(target.path))throw new Error("COORDINATOR_ARTIFACT_NOT_UPLOADED");const size=await verifyStoredArtifact(target.path,input.sha256,maxArtifactBytes);if(size!==input.size_bytes)throw new Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");return send(res,201,registerArtifact(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,storage_key:target.key,...(input.schema_version?{schema_version:input.schema_version}:{}),...(input.validator_version?{validator_version:input.validator_version}:{}),...(input.dependency_hash?{dependency_hash:input.dependency_hash}:{})}));}
        if(method==="POST"&&action==="quality-receipts"){const input=parsed(receiptSchema,await jsonBody(req));return send(res,201,submitQualityReceipt(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input));}
        if(method==="POST"&&action==="publications/prepare"){
          const publisher=options.bbcPublisher;
          if(!publisher)return fail(res,503,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE",requestId,true);
          const input=parsed(leaseSchema.extend({idempotency_key:idSchema,manifest_hash:z.string().regex(HASH)}),await jsonBody(req));
          if(req.headers["idempotency-key"]!==input.idempotency_key)throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");
          const lease={worker_id:worker.worker_id,fencing_token:input.fencing_token};
          const replay=completedBbcReplay(db,jobId,lease,input);
          if(replay)return send(res,200,replay);
          const intent=beginBbcPublication(db,jobId,lease,input,publisher.target);
          return send(res,200,await executeBbcPublication(intent));
        }
      }
      return fail(res,404,"COORDINATOR_ROUTE_NOT_FOUND",requestId);
    }catch(error){
      const code=error instanceof Error?error.message:"COORDINATOR_INTERNAL_ERROR";
      const status=code.includes("AUTH")?401:code.includes("FORBIDDEN")?403:code.includes("NOT_FOUND")?404:code.includes("CONFLICT")||code.includes("LEASE_LOST")||code.includes("ALREADY")||code.includes("EXISTS")||code.includes("IMMUTABLE")||code.includes("GATES_INCOMPLETE")||code.includes("STATE_INVALID")||code.includes("NOT_ELIGIBLE")?409:code.includes("TOO_LARGE")||code.includes("QUOTA_EXCEEDED")?413:code.includes("INVALID")||code.includes("REQUIRED")||code.includes("RANGE")||code.includes("LIMIT")||code.includes("MISMATCH")?400:500;
      if(status===500)console.error(JSON.stringify({event:"coordinator_request_failed",request_id:requestId,error_code:code}));
      if(!res.headersSent)fail(res,status,code,requestId);
      else res.destroy();
    }
  });
  server.on("close",()=>db.close());
  return server;
}
