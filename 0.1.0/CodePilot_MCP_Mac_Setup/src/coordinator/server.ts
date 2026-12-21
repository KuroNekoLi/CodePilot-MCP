import { runCoordinatorNativeValidation, type NativeValidatorConfig } from "./muse-native-validator.js";
import { ADMIN, MAINTENANCE_PROTOCOL, maintenanceStatus, scanStaleMaintenance } from "./maintenance.js";
import { maintenanceRoute, maintenanceHttpStatus } from "./maintenance-api.js";
import { youtubeDiscoveryPolicy } from "./bbc-retention.js";
import { createOriginalJob, originalCreateSchema } from "./original-ingest.js";
import {readDiscoveryRegistry,updateDiscoveryRegistry,previewDiscovery,discoveryUpdateSchema,discoveryPreviewSchema} from "./discovery-registry.js";
import {youtubeAdmissionSchema,updateYoutubeAdmission,listYoutubeAdmission,productionYoutubeChannels,youtubeJobAdmissionAllowed} from "./youtube-admission.js";
import { validateAgentSlot } from "./worker-pool.js";
import { JOB_KEY_PATTERN, bbcVideoId, isOriginalJob, originalMaterialId } from "./job-key.js";
import { isContentWorkflow, contentWorkflowDefinition, contentIdentity } from "./content-core.js";
import { authenticRegistry, validateAuthenticCandidate, authenticJobInput, authenticSourceView, assertAuthenticRights, candidateSchema, DEFAULT_AUTHENTIC_SOURCES } from "./content-source.js";
import { generationRequestSchema,generationResultSchema,generationCaptureSchema,topicSchema,verifyScript,ttsPayload,canonicalHash,TTS_MODEL } from "./original-content-contract.js";
import { originalBudgetStatus,updateOriginalBudget,originalBudgetEntries,reconcileOriginalBudget,budgetUpdateSchema,budgetReconcileSchema } from "./original-budget.js";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { applyTranscriptCorrections } from "../workflows/bbc-transcript-correction.js";
import { readFileSync, closeSync, createReadStream, createWriteStream, existsSync, lstatSync, linkSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { z } from "zod";
import {
  assertWorkerLease, assertBbcAgentSlot, getBbcWorkerPool, getBbcBatchState, beginBbcDiscoverySweep, renewBbcDiscoverySweep, finishBbcDiscoverySweep, listWorkflowJobPage, authenticateWorker, claimNextJob, claimFailureReason, createJobs, exportProgressCsv, getJob, hashCanonical,
  idempotent, issueWorker, listAutonomousJobs, listEvents, listJobs, openCoordinatorDatabase,
  registerArtifact, registerWorkflow, releaseLease, renewLease, reportCheckpoint,
  canUpdateWorkerCapabilities, getBbcWorkerToolCapabilities, hasBbcWorkflowAccess, listJobArtifacts, listJobQualityReceipts, revokeWorker, stats, submitQualityReceipt, updateBbcWorkerToolCapabilities, updateWorkerCapabilities,
  assertPublicationQualityPayload, deriveV3PublicationQualityReceipt, claimPublication, preparePublication, finishPublication, failPublication, renewPublicationOwnership, isScheduledPublication, executeSchedulerControl, getCoordinatorMaintenance, setCoordinatorMaintenance, workerCanAccessWorkflow,
  admitAutonomousRun, claimDueAutonomousRun, controlDynamicSchedule, createDynamicSchedule, editDynamicSchedule, listDynamicSchedules, tickDynamicSchedules,
  planOriginalCanary, activateOriginalCanary, originalCanaryAssignment, requestOriginalProduction, originalProductionAssignment, originalProductionPublication, originalRequestStatus, startOriginalText, startOriginalGeneration, finishOriginalGeneration, captureOriginalGeneration, originalGenerationStatus, readContentPublicationClaim, inspectPrivateContentPublication, preparePrivateContentCanary, revalidatePrivateContentCanary, type CoordinatorStatus, type StageDefinition, type PublicationRow,
} from "./store.js";
import { publisherCredentialMatches, type BbcFirebaseTarget } from "../publisher/contract.js";
import { BBC_PUBLICATION_MAX_MEDIA, BBC_PUBLICATION_MAX_SMALL, BBC_PUBLICATION_MAX_TITLE_LENGTH } from "../workflows/bbc-publication-limits.js";
import { PHYSICAL_DAY_CAP } from "./schedule-policy.js";
import type { SchedulerActor, SchedulerRoot } from "./scheduler-store.js";
import { openIsolatedScheduledPublication, type IsolatedScheduledPublicationOptions } from "./scheduled-publication.js";

export type CoordinatorServerOptions = { authenticSources?:unknown; contentPublicationEnabled?:boolean; originalGenerationEnabled?:boolean; unifiedContentCanaryMaterialId?:string; publisherProjectionRequired?:boolean; publisherProjectionCanaryMaterialId?:string; museNativeValidator?:NativeValidatorConfig; databasePath: string; artifactDirectory: string; adminToken: string; migrationToken?:string; dashboardToken?: string; maxArtifactBytes?: number; maxArtifactStorageBytes?: number; maxConcurrentUploads?: number; publisherTarget?:BbcFirebaseTarget; publisherToken?:string; publisherBaseUrl?:string;
  originalProductionWorkerId?:string;
  originalTextReserveCents?:number;
  schedulerRoot?: SchedulerRoot;
  autonomousAutoPublishEnabled?: boolean;
  autonomousTimerIntervalMs?: number;
  isolatedScheduledPublication?:IsolatedScheduledPublicationOptions;
  /** @deprecated Accepted for legacy fixture compatibility only; no embedded Publisher is started. */
  firebasePublisher?:{target:BbcFirebaseTarget;credentialProvider:()=>Promise<string>|string;publisherId:string;catalogProtocol?:2|3}; publisherTestHooks?:unknown };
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
const jobKeySchema = z.string().regex(JOB_KEY_PATTERN);
const jobSchema = z.object({job_key:jobKeySchema,title:z.string().trim().min(1).max(500),stage:idSchema.optional(),priority:z.number().int().min(-1000).max(1000).optional(),max_attempts:z.number().int().min(1).max(20).optional(),checkpoint:z.record(z.string(),z.unknown()).optional()});
const jobsSchema = z.object({jobs:z.array(jobSchema).min(1).max(500),discovery_sweep_id:z.string().uuid().optional(),discovery_date_range:z.object({start_date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),end_date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).optional()});
const checkpointSchema = z.object({fencing_token:z.number().int().positive(),stage:idSchema,status:statusSchema,patch:z.record(z.string(),z.unknown()).optional(),checkpoint:z.record(z.string(),z.unknown()).optional()});
const artifactSchema = z.object({fencing_token:z.number().int().positive(),sha256:z.string().regex(HASH),size_bytes:z.number().int().min(0),artifact_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),schema_version:z.string().max(100).optional(),validator_version:z.string().max(100).optional(),dependency_hash:z.string().regex(HASH).optional()});
const receiptSchema = z.object({fencing_token:z.number().int().positive(),receipt_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),receipt_sha256:z.string().regex(HASH),dependency_hash:z.string().regex(HASH),validator_version:z.string().min(1).max(100),payload:z.record(z.string(),z.unknown())});
const originalCanaryInput=z.object({workerId:idSchema,topicId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),title:z.string().trim().min(1).max(80),revision:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)}).strict();
const publicationSchema=z.object({fencing_token:z.number().int().positive(),idempotency_key:idSchema,manifest_hash:z.string().regex(HASH),require_server_native:z.literal(true).optional()});

function completedPublisherRevision(state:unknown,receiptJson:unknown):string|null{
  if(state!=="COMPLETED"||typeof receiptJson!=="string")return null;
  try{const receipt=JSON.parse(receiptJson);return receipt?.source==="coordinator-external-publisher"&&typeof receipt.publisher_revision==="string"&&/^[a-f0-9]{40}$/.test(receipt.publisher_revision)?receipt.publisher_revision:null;}catch{return null;}
}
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
function migrationAllowed(req:IncomingMessage,expected:string|undefined):boolean {
  const value=req.headers["x-coordinator-migration-token"];
  if(!expected||typeof value!=="string"||value.length<32)return false;
  const a=Buffer.from(createHash("sha256").update(value).digest("hex"),"hex"),b=Buffer.from(createHash("sha256").update(expected).digest("hex"),"hex");
  return timingSafeEqual(a,b);
}
function dashboardAllowed(req:IncomingMessage,expected:string|undefined):boolean {
  const value=req.headers["x-coordinator-dashboard-token"];
  if(!expected||typeof value!=="string"||value.length<32)return false;
  const a=Buffer.from(createHash("sha256").update(value).digest("hex"),"hex"),b=Buffer.from(createHash("sha256").update(expected).digest("hex"),"hex");
  return timingSafeEqual(a,b);
}
function publisherAllowed(req:IncomingMessage,expected:string|undefined):boolean{
 return publisherCredentialMatches(req.headers["x-coordinator-publisher-token"],expected);
}
const DASHBOARD_HTML=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Workflow Coordinator</title><style>body{font:15px system-ui;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#18212f}input,button{font:inherit;padding:.5rem}table{border-collapse:collapse;width:100%;margin-top:1rem}td,th{border-bottom:1px solid #ccd3dc;padding:.45rem;text-align:left}pre{white-space:pre-wrap;color:#536170}.grid{display:flex;gap:1rem;flex-wrap:wrap}.card{background:#f3f6f9;border-radius:.5rem;padding:1rem;min-width:140px}</style><h1>Workflow Coordinator</h1><p>Read-only status. Access value is kept in this page's memory only.</p><form id="form"><input id="access" type="password" autocomplete="off" placeholder="Dashboard access value" required><button>Connect</button></form><p id="status">Not connected</p><div id="summary" class="grid"></div><table><thead><tr><th>Job</th><th>Stage</th><th>Status</th><th>Attempt</th><th>Worker</th><th>Lease until</th></tr></thead><tbody id="jobs"></tbody></table><script>let accessValue='';const status=document.querySelector('#status');function cell(row,value){const td=document.createElement('td');td.textContent=String(value??'');row.append(td)}async function refresh(){if(!accessValue)return;try{const r=await fetch('/api/v1/dashboard',{headers:{'x-coordinator-dashboard-token':accessValue}});if(!r.ok)throw Error('HTTP '+r.status);const d=await r.json();status.textContent='Updated '+new Date().toLocaleTimeString();const s=document.querySelector('#summary');s.replaceChildren();const cards=[['Jobs',d.job_count],['Running',d.running_count],['Workers',d.workers.length],['Artifact storage',d.artifact_disk_bytes+' / '+d.artifact_quota_bytes+' bytes']];for(const [k,v] of cards){const c=document.createElement('div');c.className='card';const b=document.createElement('b');b.textContent=k;c.append(b,document.createElement('br'),document.createTextNode(v));s.append(c)}const body=document.querySelector('#jobs');body.replaceChildren();for(const j of d.jobs){const tr=document.createElement('tr');cell(tr,j.job_key);cell(tr,j.stage);cell(tr,j.status);cell(tr,j.attempt);cell(tr,j.lease_owner);cell(tr,j.lease_until_ms?new Date(j.lease_until_ms).toLocaleString():'');body.append(tr)}}catch(e){status.textContent='Unavailable: '+e.message}}document.querySelector('#form').addEventListener('submit',e=>{e.preventDefault();accessValue=document.querySelector('#access').value;refresh()});setInterval(refresh,30000);</script>`;
class InputValidationError extends Error {
  constructor(readonly fields: Array<{path:string;code:string}>) { super("COORDINATOR_INPUT_INVALID"); }
}
function parsed<T>(schema:z.ZodType<T>,value:unknown):T {
  const result=schema.safeParse(value);if(!result.success)throw new InputValidationError(result.error.issues.slice(0,30).map(issue=>({path:issue.path.map(part=>typeof part==="number"?String(part):String(part).replace(/[^A-Za-z0-9_-]/g,"?").slice(0,80)).join("."),code:issue.code})));return result.data;
}
function artifactPath(root:string,sha256:string) {
  if(!HASH.test(sha256))throw new Error("COORDINATOR_ARTIFACT_HASH_INVALID");
  const base=resolve(root),folder=join(base,sha256.slice(0,2)),path=join(folder,sha256);
  const rel=relative(base,path);
  if(!rel||rel===".."||rel.startsWith(`..${sep}`)||resolve(base,rel)!==path)throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
  return {base,folder,path,key:`${sha256.slice(0,2)}/${sha256}`};
}
function artifactDiskBytes(root:string,activeTemps:ReadonlySet<string>=new Set()):number {
  let bytes=0;
  for(const entry of readdirSync(root,{withFileTypes:true})){
    const path=join(root,entry.name),stat=lstatSync(path);
    if(stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
    if(stat.isDirectory())bytes+=artifactDiskBytes(path,activeTemps);else if(stat.isFile()){if(!activeTemps.has(path))bytes+=stat.size;}else throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
  }
  return bytes;
}
function cleanupAbandonedArtifactTemps(root:string,now=Date.now(),maxAgeMs=60*60_000){
  if(!existsSync(root))return 0;let removed=0;
  for(const folder of readdirSync(root,{withFileTypes:true})){
    if(!folder.isDirectory())continue;const dir=join(root,folder.name),dirStat=lstatSync(dir);
    if(dirStat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
    for(const file of readdirSync(dir,{withFileTypes:true})){
      if(!file.isFile()||!/^\.[a-f0-9]{64}\.[0-9a-f-]+\.tmp$/.test(file.name))continue;
      const path=join(dir,file.name),stat=lstatSync(path);
      if(stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
      if(now-stat.mtimeMs>=maxAgeMs){unlinkSync(path);removed++;}
    }
  }
  return removed;
}
async function acquireArtifactUploadLock(sha256:string,locks:Map<string,Promise<void>>){
  const previous=locks.get(sha256)??Promise.resolve();let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});const tail=previous.then(()=>held);locks.set(sha256,tail);await previous;
  return ()=>{release();if(locks.get(sha256)===tail)locks.delete(sha256);};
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
function collectArtifactOrphans(db:ReturnType<typeof openCoordinatorDatabase>,root:string,graceMs:number,now:number,inFlight:ReadonlySet<string>){
  const preview=previewArtifactGc(db,root,graceMs,now),removed:Array<{sha256:string;size_bytes:number}>=[];
  for(const item of preview.artifacts){
    if(inFlight.has(item.sha256)||db.prepare("SELECT 1 FROM coordinator_artifacts WHERE sha256=?").get(item.sha256))continue;
    const path=artifactPath(root,item.sha256).path;
    try{const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==item.size_bytes||now-stat.mtimeMs<graceMs)continue;unlinkSync(path);removed.push({sha256:item.sha256,size_bytes:stat.size});}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  }
  return {mode:"deleted_unreferenced_orphans",removed_count:removed.length,removed_bytes:removed.reduce((n,item)=>n+item.size_bytes,0),grace_ms:graceMs,artifacts:removed};
}
async function verifyStoredArtifact(path:string,sha256:string,max:number) {
  const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>max)throw new Error("COORDINATOR_ARTIFACT_PATH_UNSAFE");
  const digest=createHash("sha256");for await(const chunk of createReadStream(path))digest.update(chunk as Buffer);
  if(digest.digest("hex")!==sha256)throw new Error("COORDINATOR_ARTIFACT_STORE_HASH_MISMATCH");
  return stat.size;
}
async function putArtifactStream(root:string,sha256:string,req:Readable,declared:number,max:number,activeTemps:Set<string>,beforeCommit:()=>void) {
  const target=artifactPath(root,sha256);mkdirSync(target.base,{recursive:true,mode:0o700});mkdirSync(target.folder,{recursive:true,mode:0o700});
  for(const path of [target.base,target.folder]){const stat=lstatSync(path);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error("COORDINATOR_ARTIFACT_DIRECTORY_UNSAFE");}
  if(!Number.isSafeInteger(declared)||declared<0||declared>max)throw new Error("COORDINATOR_ARTIFACT_TOO_LARGE");
  if(existsSync(target.path)){const size=await verifyStoredArtifact(target.path,sha256,max);if(size!==declared)throw new Error("COORDINATOR_ARTIFACT_STORE_CONFLICT");const hash=createHash("sha256");let received=0;for await(const chunk of req){received+=chunk.length;if(received>declared)throw new Error("COORDINATOR_REQUEST_TOO_LARGE");hash.update(chunk);}if(received!==declared||hash.digest("hex")!==sha256)throw new Error("COORDINATOR_ARTIFACT_HASH_MISMATCH");beforeCommit();return {storage_key:target.key,size_bytes:size,created:false};}
  const temp=join(target.folder,`.${sha256}.${randomUUID()}.tmp`),fd=openSync(temp,"wx",0o600),hash=createHash("sha256");let size=0;
  activeTemps.add(temp);
  const meter=new Transform({transform(chunk:Buffer,_encoding,callback){size+=chunk.length;if(size>max||size>declared){callback(new Error("COORDINATOR_REQUEST_TOO_LARGE"));return;}hash.update(chunk);callback(null,chunk);}});
  try{
    await pipeline(req,meter,createWriteStream(temp,{fd,autoClose:true}));
    if(size!==declared)throw new Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");
    if(hash.digest("hex")!==sha256)throw new Error("COORDINATOR_ARTIFACT_HASH_MISMATCH");
    beforeCommit();
    try{linkSync(temp,target.path);unlinkSync(temp);return {storage_key:target.key,size_bytes:size,created:true};}
    catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;unlinkSync(temp);const stored=await verifyStoredArtifact(target.path,sha256,max);if(stored!==size)throw new Error("COORDINATOR_ARTIFACT_STORE_CONFLICT");return {storage_key:target.key,size_bytes:stored,created:false};}
  }catch(error){try{closeSync(fd);}catch{}try{unlinkSync(temp);}catch{}throw error;}finally{activeTemps.delete(temp);}
}
/** The synthetic worker uses the existing immutable blob layout and hash checks. */
export async function putCoordinatorFixtureArtifact(root:string,bytes:Buffer) {
  const sha256=createHash("sha256").update(bytes).digest("hex");
  const stored=await putArtifactStream(root,sha256,Readable.from([bytes]),bytes.length,8*1024*1024,new Set(),()=>{});
  return {sha256,...stored};
}
export async function verifyCoordinatorFixtureArtifact(root:string,sha256:string) {
  const target=artifactPath(root,sha256);
  const info=await verifyStoredArtifact(target.path,sha256,8*1024*1024);
  return {path:target.path,size_bytes:info};
}
export function coordinatorPublicationManifestHash(job:{job_id:string;job_key:string;title:string;checkpoint:Record<string,unknown>},artifacts:Array<Record<string,any>>,legacyOrder=false){
  const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
  return hashCanonical({job_id:job.job_id,job_key:job.job_key,title:job.title,category:typeof job.checkpoint.category==="string"?job.checkpoint.category:null,
    ...(job.checkpoint.category_resolution!==undefined?{category_resolution:job.checkpoint.category_resolution}:{}),
    artifacts:artifacts.map(a=>({artifact_type:a.artifact_type,sha256:a.sha256,size_bytes:a.size_bytes,stage:a.stage,dependency_hash:a.dependency_hash??null})).sort((a,b)=>legacyOrder?(a.artifact_type.localeCompare(b.artifact_type)||a.sha256.localeCompare(b.sha256)):(compare(a.artifact_type,b.artifact_type)||compare(a.sha256,b.sha256)||compare(String(a.stage),String(b.stage))||compare(String(a.dependency_hash??""),String(b.dependency_hash??""))||Number(a.size_bytes)-Number(b.size_bytes)))});
}
export function selectPublicationArtifactByRole(rows:Array<Record<string,any>>,role:"media"|"subtitle"|"learning_content",expectedSha?:unknown){
  const aliases=role==="media"?["media","bbc_media","media_audio","original_media"]:role==="subtitle"?["subtitle","bilingual_srt","bbc_bilingual_srt"]:["learning_content","bbc_learning_content"];
  const candidates=rows.filter(row=>aliases.includes(String(row.artifact_type)));
  const found=typeof expectedSha==="string"?candidates.filter(row=>row.sha256===expectedSha):candidates;
  if(typeof expectedSha==="string"&&!found.length)throw new Error("COORDINATOR_PUBLICATION_CHECKPOINT_ARTIFACT_MISSING");
  const unique=new Map(found.map(row=>[String(row.sha256),row]));
  if(unique.size!==1)throw new Error(unique.size?"COORDINATOR_PUBLICATION_ARTIFACT_AMBIGUOUS":"COORDINATOR_PUBLICATION_ARTIFACT_MISSING");
  return [...unique.values()][0]!;
}
function publisherWorkPackage(db:ReturnType<typeof openCoordinatorDatabase>,row:PublicationRow,options?:CoordinatorServerOptions){
  const job=getJob(db,row.job_id);if(!job)throw new Error("COORDINATOR_JOB_NOT_FOUND");
  if(job.workflow_id==="bbc-pipeline-v1"&&!youtubeJobAdmissionAllowed(db,job.job_id,bbcVideoId(job.job_key)??job.job_key,job.checkpoint.source_channel_id,Date.now()))throw Error("YOUTUBE_ADMISSION_REQUIRED");
  const refs=db.prepare(`SELECT r.sha256,a.size_bytes,r.stage,r.artifact_type,r.dependency_hash,a.storage_key FROM coordinator_artifact_refs r JOIN coordinator_artifacts a USING(sha256) WHERE r.job_id=?`).all(row.job_id) as Array<Record<string,any>>;
  const hashes=job.checkpoint.hashes&&typeof job.checkpoint.hashes==="object"&&!Array.isArray(job.checkpoint.hashes)?job.checkpoint.hashes as Record<string,unknown>:{};
  const media=selectPublicationArtifactByRole(refs,"media",hashes.media),subtitle=selectPublicationArtifactByRole(refs,"subtitle",hashes.subtitle),learning=selectPublicationArtifactByRole(refs,"learning_content",hashes.learning_content);
  if(isContentWorkflow(job.workflow_id)){
    const target=JSON.parse(row.target_json) as BbcFirebaseTarget&{material_id:string};
    const cfg=options?.publisherTarget;
    const production=options?.publisherProjectionRequired===true&&originalProductionPublication(db,row.job_id,target.material_id,options.originalProductionWorkerId);
    if(!options?.museNativeValidator||(!production&&options.contentPublicationEnabled!==true&&options.unifiedContentCanaryMaterialId!==target.material_id)||!cfg||target.project!==cfg.project||target.bucket!==cfg.bucket||target.uid!==cfg.uid)throw Error("CONTENT_PUBLICATION_CANARY_DISABLED");
    const plan=inspectPrivateContentPublication(db,row.job_id,target,options.museNativeValidator.manifestSha256);
    if(plan.manifestSha256!==row.manifest_hash||plan.native.receipt_id!==row.quality_receipt_id||job.stage!=="PUBLICATION"||job.status!=="BLOCKED")throw Error("CONTENT_PUBLICATION_APPROVAL_MISMATCH");
    return {publication:{publication_id:row.publication_id,job_id:row.job_id,manifest_hash:row.manifest_hash,publication_generation:row.publication_generation,execution_attempt:row.execution_attempt,state:row.state,reconciliation_required:row.state==="RECONCILE_REQUIRED"},job:{job_id:job.job_id,job_key:job.job_key,...(production?{original_production:true}:{}),content_identity:plan.identity,title:job.title,category:typeof job.checkpoint.category==="string"?job.checkpoint.category:null,checkpoint:{...job.checkpoint,quality_gate:plan.qualityGate}},target,quality_receipt:{receipt_id:plan.native.receipt_id,receipt_sha256:plan.native.receipt_sha256,payload:plan.native.payload},artifacts:{media:{sha256:media.sha256,size_bytes:Number(media.size_bytes)},subtitle:{sha256:subtitle.sha256,size_bytes:Number(subtitle.size_bytes)},learning_content:{sha256:learning.sha256,size_bytes:Number(learning.size_bytes)}}};
  }
  const computed=coordinatorPublicationManifestHash(job,refs)===row.manifest_hash?row.manifest_hash:coordinatorPublicationManifestHash(job,refs,true);
  if(computed!==row.manifest_hash)throw new Error("COORDINATOR_PUBLICATION_MANIFEST_MISMATCH");
  const quality=db.prepare("SELECT receipt_id,receipt_sha256,dependency_hash,payload_json FROM coordinator_quality_receipts WHERE receipt_id=? AND job_id=? AND receipt_type='firebase_publication_quality'").get(row.quality_receipt_id,row.job_id) as {receipt_id:string;receipt_sha256:string;dependency_hash:string;payload_json:string}|undefined;
  if(!quality||quality.dependency_hash!==computed)throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_REQUIRED");
  const qualityPayload=JSON.parse(quality.payload_json) as Record<string,any>;
  if(hashCanonical(qualityPayload)!==quality.receipt_sha256)throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID");
  assertPublicationQualityPayload(qualityPayload);
  const original=isOriginalJob(job.job_key,job.checkpoint);
  const videoId=original?undefined:(bbcVideoId(job.job_key)??job.job_key);
  if(!original&&!/^[A-Za-z0-9_-]{6,20}$/.test(videoId!))throw new Error("COORDINATOR_VIDEO_ID_INVALID");
  if(job.title.trim().length>BBC_PUBLICATION_MAX_TITLE_LENGTH)throw new Error("COORDINATOR_PUBLICATION_TITLE_TOO_LONG_FOR_ELP_LIBRARY_INDEX");
  const target=JSON.parse(row.target_json) as BbcFirebaseTarget&{material_id:string};
  const expectedMaterial=original?originalMaterialId(job.job_key):`bbc_${videoId}`;
  if(target.material_id!==expectedMaterial)throw new Error("COORDINATOR_PUBLICATION_TARGET_IDENTITY_MISMATCH");
  return {publication:{publication_id:row.publication_id,job_id:row.job_id,manifest_hash:row.manifest_hash,publication_generation:row.publication_generation,execution_attempt:row.execution_attempt,state:row.state,reconciliation_required:row.state==="RECONCILE_REQUIRED"},job:{job_id:job.job_id,job_key:job.job_key,...(original?{source_type:"original",material_id:expectedMaterial}:{video_id:videoId}),title:job.title,category:typeof job.checkpoint.category==="string"?job.checkpoint.category:null,checkpoint:{...job.checkpoint,quality_gate:qualityPayload.quality_gate}},target,quality_receipt:{receipt_id:quality.receipt_id,receipt_sha256:quality.receipt_sha256,payload:qualityPayload},artifacts:{media:{sha256:media.sha256,size_bytes:Number(media.size_bytes)},subtitle:{sha256:subtitle.sha256,size_bytes:Number(subtitle.size_bytes)},learning_content:{sha256:learning.sha256,size_bytes:Number(learning.size_bytes)}}};
}
export function createCoordinatorServer(options:CoordinatorServerOptions):Server {
  const contentSources=authenticRegistry(options.authenticSources??DEFAULT_AUTHENTIC_SOURCES);
  const contentPublicationEnabled=options.contentPublicationEnabled===true||options.unifiedContentCanaryMaterialId!==undefined;
  if(options.unifiedContentCanaryMaterialId!==undefined&&(!/^content_[a-f0-9]{64}$/.test(options.unifiedContentCanaryMaterialId)||options.publisherProjectionCanaryMaterialId!==undefined||!options.publisherTarget||!options.publisherToken||!options.publisherBaseUrl||!options.museNativeValidator))throw Error("CONTENT_PUBLICATION_CANARY_CONFIG_INVALID");
  if(options.publisherProjectionCanaryMaterialId!==undefined&&(!options.publisherProjectionRequired||!/^[A-Za-z0-9_-]{1,128}$/.test(options.publisherProjectionCanaryMaterialId)))throw Error("COORDINATOR_PROJECTION_CANARY_INVALID");
  if(options.adminToken.length<32)throw new Error("COORDINATOR_ADMIN_TOKEN_TOO_SHORT");
  if(options.migrationToken!==undefined&&options.migrationToken.length<32)throw new Error("COORDINATOR_MIGRATION_TOKEN_TOO_SHORT");
  if (options.schedulerRoot && (options.publisherTarget || options.publisherToken || options.publisherBaseUrl ||
      options.firebasePublisher || options.migrationToken || options.museNativeValidator))
    throw Error("COORDINATOR_SCHEDULER_SYNTHETIC_ONLY");
  if(options.isolatedScheduledPublication&&(!options.schedulerRoot||options.schedulerRoot.scope.environment!=="staging-local"))
    throw Error("COORDINATOR_SCHEDULER_SYNTHETIC_ONLY");
  const db=openCoordinatorDatabase(options.databasePath, options.schedulerRoot),artifactRoot=resolve(options.artifactDirectory),maxArtifactBytes=options.maxArtifactBytes??20*1024*1024,maxArtifactStorageBytes=options.maxArtifactStorageBytes??1024*1024*1024;
  let scheduled:ReturnType<typeof openIsolatedScheduledPublication>|undefined;
  if(options.isolatedScheduledPublication){
    try{scheduled=openIsolatedScheduledPublication(db,options.isolatedScheduledPublication,options.schedulerRoot!.epoch,options.adminToken);}
    catch(error){db.close();throw error;}
  }
  if(!Number.isSafeInteger(maxArtifactStorageBytes)||maxArtifactStorageBytes<maxArtifactBytes)throw new Error("COORDINATOR_ARTIFACT_QUOTA_INVALID");
  const maxConcurrentUploads=options.maxConcurrentUploads??4;if(!Number.isSafeInteger(maxConcurrentUploads)||maxConcurrentUploads<1||maxConcurrentUploads>16)throw new Error("COORDINATOR_UPLOAD_CONCURRENCY_INVALID");
  let reservedArtifactBytes=0,activeUploads=0;const activeTemps=new Set<string>();const inFlightArtifacts=new Map<string,number>(),artifactUploadLocks=new Map<string,Promise<void>>();
  let migrationCredentialActive=Boolean(options.migrationToken);
  // Ephemeral execution state only. The existing Coordinator receipt remains the
  // durable authority; a restarted request can revalidate the same exact inputs.
  type NativeRun={workerId:string;jobId:string;fence:number;slot:number;dependency:string;state:"RUNNING"|"PASSED"|"FAILED";receipt_id?:string;error_code?:string;finishedAt?:number};
  const nativeRuns=new Map<string,NativeRun>();
  let nativeBusy=false,nativeStopping=false;
  function nativeInputs(jobId:string){
    const job=getJob(db,jobId);
    if(!job||!(job.workflow_id==="bbc-pipeline-v1"&&job.stage==="NATIVE_VALIDATION"||isContentWorkflow(job.workflow_id)&&job.stage==="CONTENT_VALIDATION"))throw Error("COORDINATOR_NATIVE_STAGE_INVALID");
    const hashes=job.checkpoint.hashes as Record<string,unknown>|undefined;
    if(!hashes||![hashes.media,hashes.subtitle,hashes.learning_content].every(v=>typeof v==="string"&&HASH.test(v)))throw Error("COORDINATOR_NATIVE_HASHES_REQUIRED");
    const refs=listJobArtifacts(db,jobId) as Array<Record<string,any>>;
    const media=selectPublicationArtifactByRole(refs,"media",hashes.media),subtitle=selectPublicationArtifactByRole(refs,"subtitle",hashes.subtitle),learning=selectPublicationArtifactByRole(refs,"learning_content",hashes.learning_content);
    if(Number(subtitle.size_bytes)>8*1024*1024||Number(learning.size_bytes)>2*1024*1024)throw Error("COORDINATOR_NATIVE_INPUT_LIMIT");
    const dependency=hashCanonical({media:hashes.media,subtitle:hashes.subtitle,learning_content:hashes.learning_content});
    const common=isContentWorkflow(job.workflow_id);
    if(common&&!refs.some(r=>r.stage==="CONTENT_VALIDATION"&&r.artifact_type==="content_manifest"&&r.sha256===job.checkpoint.content_publication_manifest_sha256&&r.dependency_hash===dependency))throw Error("CONTENT_PUBLICATION_CANDIDATE_REQUIRED");
    return {media,subtitle,learning,dependency,stage:job.stage,capability:common?"content.validate":"bbc.pipeline"};
  }
  function requireTrustedNative(jobId:string,dependency:string,manifestSha:string,stage="NATIVE_VALIDATION"){
    const receipts=db.prepare("SELECT receipt_id,receipt_sha256,payload_json FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type='native_validation' AND dependency_hash=? AND validator_version='coordinator-native-dart-v1'").all(jobId,stage,dependency) as Array<{receipt_id:string;receipt_sha256:string;payload_json:string}>;
    for(const receipt of receipts){
      const payload=JSON.parse(receipt.payload_json);
      if(payload.status==="PASSED"&&payload.source==="coordinator-native-dart-v1"&&payload.native_manifest_sha256===manifestSha&&hashCanonical(payload)===receipt.receipt_sha256)return receipt.receipt_id;
    }
    throw Error("COORDINATOR_NATIVE_TRUSTED_RECEIPT_REQUIRED");
  }
  const nativeView=(run:NativeRun)=>({state:run.state,dependency_hash:run.dependency,...(run.receipt_id?{receipt_id:run.receipt_id}:{}),...(run.error_code?{error_code:run.error_code}:{})});

  registerWorkflow(db,contentWorkflowDefinition("authentic-content-v1"));registerWorkflow(db,contentWorkflowDefinition("original-content-v1"));
  mkdirSync(artifactRoot,{recursive:true,mode:0o700});
  cleanupAbandonedArtifactTemps(artifactRoot);
  async function prepareReviewedContent(input:{job_id:string;material_id:string;release_id:string;manifest_sha256:string;category:string;review_evidence:string}){
    const cfg=options.publisherTarget,native=options.museNativeValidator,materialId=input.material_id;
    if(!cfg||!native)throw Error("CONTENT_PUBLICATION_CANARY_DISABLED");
    const target={project:cfg.project,bucket:cfg.bucket,uid:cfg.uid,material_id:materialId};
    const plan=inspectPrivateContentPublication(db,input.job_id,target,native.manifestSha256);
    if(plan.ref.releaseId!==input.release_id||plan.manifestSha256!==input.manifest_sha256)throw Error("CONTENT_PUBLICATION_APPROVAL_MISMATCH");
    for(const hash of [plan.hashes.media,plan.hashes.subtitle,plan.hashes.learning_content,plan.manifestSha256,plan.job.checkpoint.content_occurrence_index_sha256])await verifyStoredArtifact(artifactPath(artifactRoot,String(hash)).path,String(hash),maxArtifactBytes);
    const readEvidence=async(sha:unknown)=>{
      if(typeof sha!=="string"||!HASH.test(sha))throw Error("CONTENT_PUBLICATION_EVIDENCE_HASH_INVALID");
      const path=artifactPath(artifactRoot,sha).path;
      await verifyStoredArtifact(path,sha,256*1024);
      return JSON.parse(readFileSync(path,"utf8"));
    };
    const cp=plan.job.checkpoint;
    if(plan.identity.productionType==="authentic"){
      const source=contentSources.get(plan.identity.sourceId);
      if(!source)throw Error("CONTENT_SOURCE_NOT_ADMITTED");
      const candidate=validateAuthenticCandidate({...source,discovery:"evergreen"},plan.identity,cp.source_candidate);
      const meta=plan.refs.find(r=>r.stage==="DISCOVERY"&&r.artifact_type==="source_metadata");
      const metadata=await readEvidence(meta?.sha256);
      if(hashCanonical(metadata.candidate)!==hashCanonical(candidate)||metadata.termsUrl!==source.termsUrl||metadata.attribution!==source.attribution)throw Error("CONTENT_PUBLICATION_SOURCE_METADATA_INVALID");
    }else{
      const topic=topicSchema.parse(await readEvidence(cp.topic_sha256)),facts=topicSchema.parse(await readEvidence(cp.fact_sha256));
      if(topic.topicId!==plan.identity.topicId||facts.topicId!==plan.identity.topicId)throw Error("ORIGINAL_TOPIC_MISMATCH");
      const script=verifyScript(facts,await readEvidence(cp.script_sha256),String(cp.fact_sha256),plan.identity.languageLevel);
      const row=db.prepare("SELECT request_sha256 FROM coordinator_original_generation WHERE job_id=?").get(input.job_id) as {request_sha256:string}|undefined;
      if(row?.request_sha256!==canonicalHash({model:TTS_MODEL,payload:ttsPayload(script)}))throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
    }
    const manifest=JSON.parse(readFileSync(artifactPath(artifactRoot,plan.manifestSha256).path,"utf8"));
    if(manifest.scope!=="private"||manifest.ownerId!==target.uid||manifest.materialId!==materialId||manifest.releaseId!==input.release_id||manifest.title!==plan.job.title)throw Error("CONTENT_PUBLICATION_MANIFEST_IDENTITY_MISMATCH");
    return preparePrivateContentCanary(db,input.job_id,target,native.manifestSha256,{releaseId:input.release_id,manifestSha256:input.manifest_sha256,category:input.category,reviewEvidence:input.review_evidence});
  }
  const server=createServer(async(req,res)=>{
    const requestId=randomUUID(),method=req.method??"GET",url=new URL(req.url??"/","http://coordinator.local"),path=url.pathname;
    try{
      if(method==="GET"&&path==="/healthz")return send(res,200,{status:"ok"});
      if(method==="GET"&&path==="/readyz"){db.prepare("SELECT 1").get();return send(res,200,{status:"ready",schema_version:4,database_schema_version:Number(db.pragma("user_version",{simple:true})),maintenance_protocol:MAINTENANCE_PROTOCOL,private_projection_mode:"off",projection_config_recovery_contract:1,publisher_projection_required:options.publisherProjectionRequired===true,publisher_projection_canary:options.publisherProjectionCanaryMaterialId!==undefined,...(contentPublicationEnabled?{unified_content_canary_protocol:1}:{})});}
      if(path===`${API}/admin/schedules`||path.startsWith(`${API}/admin/schedules/`)){
        if(!adminAllowed(req,options.adminToken))return fail(res,401,"COORDINATOR_ADMIN_AUTH_REQUIRED",requestId);
        const publishAuthorized=options.autonomousAutoPublishEnabled===true&&!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl;
        const scheduleScope=options.schedulerRoot?.scope??{environment:"unified",project:options.publisherTarget?.project??"local"};
        if(method==="GET"&&path===`${API}/admin/schedules`){
          return send(res,200,{scope:scheduleScope,autonomous_publish_enabled:publishAuthorized,maintenance:getCoordinatorMaintenance(db),...listDynamicSchedules(db),autonomous_jobs:listAutonomousJobs(db,{limit:100})});
        }
        if(method==="POST"&&path===`${API}/admin/schedules/tick`){
          const tick=tickDynamicSchedules(db);
          return send(res,200,{scope:scheduleScope,autonomous_publish_enabled:publishAuthorized,tick,...listDynamicSchedules(db),autonomous_jobs:listAutonomousJobs(db,{limit:100})});
        }
        const key=req.headers["idempotency-key"];
        if(typeof key!=="string"||!idSchema.safeParse(key).success)throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");
        if(method==="POST"&&path===`${API}/admin/schedules`){
          const input=parsed(z.object({
            schedule_id:idSchema,
            mode:z.enum(["interval","daily"]).optional(),
            interval_minutes:z.number().int().min(1).max(1440).optional(),
            start_minute:z.number().int().min(0).max(1439).optional(),
            per_run_count:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            target_count:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            daily_cap:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            total_target_count:z.number().int().min(1).max(1000).optional(),
            stop_at_ms:z.number().int().positive().optional(),
            allowed_channel_ids:z.array(idSchema).min(1).max(100).optional(),
            auto_publish:z.boolean().optional(),
            activate:z.boolean().optional(),
            run_immediately:z.boolean().optional(),
          }).strict(),await jsonBody(req));
          const created=createDynamicSchedule(db,key,input);
          return send(res,200,{...created,autonomous_publish_enabled:publishAuthorized});
        }
        const editMatch=path.match(new RegExp(`^${API}/admin/schedules/([^/]+)$`));
        if(method==="PUT"&&editMatch){
          const scheduleId=decodeURIComponent(editMatch[1]!);
          if(!idSchema.safeParse(scheduleId).success)throw new InputValidationError([{path:"schedule_id",code:"invalid_string"}]);
          const input=parsed(z.object({
            expected_revision:z.number().int().positive(),
            mode:z.enum(["interval","daily"]).optional(),
            interval_minutes:z.number().int().min(1).max(1440).optional(),
            start_minute:z.number().int().min(0).max(1439).optional(),
            per_run_count:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            target_count:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            daily_cap:z.number().int().min(1).max(PHYSICAL_DAY_CAP).optional(),
            total_target_count:z.number().int().min(1).max(1000).optional(),
            clear_total_target:z.boolean().optional(),
            stop_at_ms:z.number().int().positive().optional(),
            clear_stop_at:z.boolean().optional(),
            allowed_channel_ids:z.array(idSchema).min(1).max(100).optional(),
            auto_publish:z.boolean().optional(),
            run_immediately:z.boolean().optional(),
          }).strict(),await jsonBody(req));
          const edited=editDynamicSchedule(db,key,scheduleId,input);
          return send(res,200,{...edited,autonomous_publish_enabled:publishAuthorized});
        }
        const controlMatch=path.match(new RegExp(`^${API}/admin/schedules/([^/]+)/control$`));
        if(method==="POST"&&controlMatch){
          const scheduleId=decodeURIComponent(controlMatch[1]!);
          if(!idSchema.safeParse(scheduleId).success)throw new InputValidationError([{path:"schedule_id",code:"invalid_string"}]);
          const input=parsed(z.object({
            expected_revision:z.number().int().positive(),
            action:z.enum(["ACTIVATE","START","PAUSE","RESUME","CANCEL","STOP"]),
          }).strict(),await jsonBody(req));
          return send(res,200,controlDynamicSchedule(db,key,scheduleId,input.expected_revision,input.action));
        }
      }
      if(scheduled&&method==="POST"){
        const command=path===`${API}/admin/scheduled-publication/commands`;
        const action=new RegExp(`^${API}/publisher/publications/([A-Za-z0-9_:-]{1,128})/(dispatch|observe-catalog|accept-catalog|closeout)$`).exec(path);
        if(command||action){
          if(req.socket.localAddress!=="127.0.0.1"||req.socket.remoteAddress!=="127.0.0.1")
            return fail(res,403,"COORDINATOR_ISOLATED_PUBLICATION_FORBIDDEN",requestId);
          const operation=action?.[2];
          const allowed=command||operation==="closeout"?adminAllowed(req,options.adminToken):
            publisherAllowed(req,operation==="dispatch"?scheduled.publisherToken:scheduled.readerToken);
          if(!allowed)return fail(res,401,"COORDINATOR_PUBLICATION_AUTH_REQUIRED",requestId);
          const body=await jsonBody(req),key=req.headers["idempotency-key"];
          if(command)return send(res,200,await scheduled.command(key,body));
          const publication=action![1]!;
          switch(operation){
            case "dispatch":return send(res,200,await scheduled.dispatch(publication,body));
            case "observe-catalog":return send(res,200,await scheduled.observe(publication,key,body));
            case "accept-catalog":return send(res,200,await scheduled.accept(publication,body));
            case "closeout":return send(res,200,await scheduled.closeout(publication,body));
          }
        }
      }
      if(path.startsWith(`${API}/publisher/`)){
        if(!publisherAllowed(req,options.publisherToken))return fail(res,401,"COORDINATOR_PUBLISHER_AUTH_REQUIRED",requestId);
        if(method==="GET"&&path===`${API}/publisher/readiness`){
          const target=options.publisherTarget;
          if(!target||!options.publisherBaseUrl)return fail(res,503,"COORDINATOR_PUBLISHER_NOT_CONFIGURED",requestId);
          return send(res,200,{status:"ready",schema_version:4,maintenance_protocol:MAINTENANCE_PROTOCOL,content_projection_protocol:1,content_projection_required:options.publisherProjectionRequired===true,...(contentPublicationEnabled?{unified_content_canary_protocol:1}:{}),...(options.originalProductionWorkerId&&options.originalGenerationEnabled&&options.publisherProjectionRequired?{original_production_protocol:1}:{}),target:{project:target.project,bucket:target.bucket,uid:target.uid}});
        }
        if(method==="POST"&&path===`${API}/publisher/claim`){
          const input=parsed(z.object({owner:idSchema,content_projection_protocol:z.literal(1).optional(),unified_content_canary_protocol:z.literal(1).optional(),original_production_protocol:z.literal(1).optional()}).strict(),await jsonBody(req));
          if((input.original_production_protocol===1)!==Boolean(options.originalProductionWorkerId&&options.originalGenerationEnabled&&options.publisherProjectionRequired))return fail(res,409,"ORIGINAL_PRODUCTION_PROTOCOL_MISMATCH",requestId);
          if((input.content_projection_protocol===1)!==(options.publisherProjectionRequired===true))return fail(res,409,"COORDINATOR_PUBLISHER_PROJECTION_PROTOCOL_MISMATCH",requestId);
          if((input.unified_content_canary_protocol===1)!==contentPublicationEnabled)return fail(res,409,"CONTENT_PUBLICATION_CANARY_PROTOCOL_MISMATCH",requestId);
          const row=claimPublication(db,input.owner,Date.now(),120_000,options.publisherProjectionCanaryMaterialId,options.unifiedContentCanaryMaterialId,options.publisherProjectionRequired&&options.originalGenerationEnabled?options.originalProductionWorkerId:undefined,contentPublicationEnabled)
            ??(options.publisherProjectionRequired&&options.unifiedContentCanaryMaterialId
              ?claimPublication(db,input.owner,Date.now(),120_000,options.publisherProjectionCanaryMaterialId)
              :null);
          if(!row)return send(res,200,{publication:null});
          try{return send(res,200,{publication:publisherWorkPackage(db,row,options)});}
          catch(error){const code=error instanceof Error?error.message:"COORDINATOR_PUBLICATION_INVALID";try{failPublication(db,row,input.owner,code);}catch{}return fail(res,409,code,requestId);}
        }
        const publicationAction=path.match(new RegExp(`^${API}/publisher/publications/([^/]+)/(renew|complete|fail|projection-claim)$`));
        const publicationArtifact=path.match(new RegExp(`^${API}/publisher/publications/([^/]+)/artifacts/([a-f0-9]{64})$`));
        if(method==="GET"&&publicationArtifact){
          const publicationId=decodeURIComponent(publicationArtifact[1]!),owner=req.headers["x-publisher-owner"],sha=publicationArtifact[2]!;
          if(typeof owner!=="string"||!idSchema.safeParse(owner).success)return fail(res,400,"COORDINATOR_PUBLISHER_OWNER_REQUIRED",requestId);
          if(isScheduledPublication(db,publicationId))return fail(res,409,"COORDINATOR_PUBLICATION_LANE_CONFLICT",requestId);
          const row=db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=? AND publisher_owner=? AND state='PUBLISHING' AND publisher_lease_until_ms>?").get(publicationId,owner,Date.now()) as PublicationRow|undefined;
          if(!row)return fail(res,409,"COORDINATOR_PUBLISHER_OWNERSHIP_LOST",requestId,true);
          const job=getJob(db,row.job_id);
          if(job?.workflow_id==="bbc-pipeline-v1"&&!youtubeJobAdmissionAllowed(db,job.job_id,bbcVideoId(job.job_key)??job.job_key,job.checkpoint.source_channel_id,Date.now()))throw Error("YOUTUBE_ADMISSION_REQUIRED");
          if(isContentWorkflow(job?.workflow_id??"")){
            const work=publisherWorkPackage(db,row,options);
            if(!Object.values(work.artifacts).some(a=>a.sha256===sha))return fail(res,404,"COORDINATOR_PUBLICATION_ARTIFACT_NOT_FOUND",requestId);
          }
          if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=? AND artifact_type IN ('media','bbc_media','media_audio','original_media','subtitle','bilingual_srt','bbc_bilingual_srt','learning_content','bbc_learning_content')").get(row.job_id,sha))return fail(res,404,"COORDINATOR_PUBLICATION_ARTIFACT_NOT_FOUND",requestId);
          const target=artifactPath(artifactRoot,sha).path,size=await verifyStoredArtifact(target,sha,maxArtifactBytes);
          res.writeHead(200,{"content-type":"application/octet-stream","content-length":String(size),"cache-control":"no-store","x-content-type-options":"nosniff"});
          createReadStream(target).on("error",()=>res.destroy()).pipe(res);return;
        }
        if(publicationAction&&method==="POST"){
          const publicationId=decodeURIComponent(publicationAction[1]!),action=publicationAction[2]!,input=parsed(z.object({owner:idSchema,receipt:z.record(z.string(),z.unknown()).optional(),error_code:z.string().regex(/^[A-Z0-9_]{1,100}$/).optional()}).strict(),await jsonBody(req));
          if(isScheduledPublication(db,publicationId))return fail(res,409,"COORDINATOR_PUBLICATION_LANE_CONFLICT",requestId);
          const row=db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=? AND publisher_owner=? AND state='PUBLISHING' AND publisher_lease_until_ms>?").get(publicationId,input.owner,Date.now()) as PublicationRow|undefined;
          if(!row)return fail(res,409,"COORDINATOR_PUBLISHER_OWNERSHIP_LOST",requestId,true);
          if(action==="projection-claim"){
            if(!options.publisherProjectionRequired||input.receipt||input.error_code)return fail(res,409,"COORDINATOR_CONTENT_PROJECTION_DISABLED",requestId);
            const expected=publisherWorkPackage(db,row,options);
            return send(res,200,{claim:readContentPublicationClaim(db,publicationId,input.owner,expected.target)});
          }
          if(action==="renew"){const job=getJob(db,row.job_id);if(job?.workflow_id==="bbc-pipeline-v1"&&!youtubeJobAdmissionAllowed(db,job.job_id,bbcVideoId(job.job_key)??job.job_key,job.checkpoint.source_channel_id,Date.now()))throw Error("YOUTUBE_ADMISSION_REQUIRED");if(isContentWorkflow(job?.workflow_id??""))publisherWorkPackage(db,row,options);renewPublicationOwnership(db,publicationId,input.owner);return send(res,200,{renewed:true,publication_id:publicationId});}
          if(action==="fail"){if(!input.error_code)throw Error("COORDINATOR_PUBLISHER_ERROR_CODE_REQUIRED");failPublication(db,row,input.owner,input.error_code);return send(res,200,{failed:true,publication_id:publicationId,state:"RECONCILE_REQUIRED"});}
          const receipt=input.receipt as Record<string,any>|undefined,result=receipt?.result,readback=result?.readback;
          const expected=publisherWorkPackage(db,row,options);
          if(!receipt||receipt.schema_version!==1||receipt.source!=="coordinator-external-publisher"||receipt.publication_id!==row.publication_id||receipt.publication_generation!==row.publication_generation||receipt.manifest_hash!==row.manifest_hash||receipt.quality_receipt_id!==row.quality_receipt_id||typeof receipt.verified_at!=="string"||!Number.isFinite(Date.parse(receipt.verified_at))||result?.firebase_sync_status!=="VERIFIED"||!readback||readback.media!==expected.artifacts.media.sha256||readback.subtitle!==expected.artifacts.subtitle.sha256||readback.reviewed_learning_content!==expected.artifacts.learning_content.sha256)throw Error("COORDINATOR_PUBLISHER_READBACK_RECEIPT_INVALID");
          const isPlatformCatalog=receipt.catalog_scope==="platform"&&result.catalog_scope==="platform";
          const expectedOwnerUid=isPlatformCatalog?"platform":expected.target.uid;
          if("content_identity" in expected.job){
            const ref=contentIdentity(expected.job.content_identity).ref;
            const manifestPath=artifactPath(artifactRoot,row.manifest_hash).path;
            await verifyStoredArtifact(manifestPath,row.manifest_hash,256*1024);
            const manifest=JSON.parse(readFileSync(manifestPath,"utf8"));
            const canonicalLearning=Array.isArray(manifest.artifacts)?manifest.artifacts.find((a:any)=>a.kind==="learning")?.sha256:undefined;
            if(receipt.execution_attempt!==row.execution_attempt||canonicalLearning!==readback.learning_content)throw Error("CONTENT_PUBLICATION_READBACK_INVALID");
            if(result.owner_uid!==expectedOwnerUid||result.material_id!==expected.target.material_id||hashCanonical(result.content_ref)!==hashCanonical(ref)||!HASH.test(readback.catalog_projection??"")||!HASH.test(readback.category??"")||!HASH.test(readback.learning_content??""))throw Error("CONTENT_PUBLICATION_READBACK_INVALID");
          }
          const unifiedPrivateCanary="content_identity" in expected.job&&
            (options.unifiedContentCanaryMaterialId===expected.target.material_id||options.contentPublicationEnabled===true)&&!("original_production" in expected.job);
          if(options.publisherProjectionRequired&&!unifiedPrivateCanary&&!isPlatformCatalog){
            const live=readContentPublicationClaim(db,publicationId,input.owner,expected.target),projected=receipt.content_projection;
            if(result.owner_uid!==expectedOwnerUid||result.material_id!==expected.target.material_id||!HASH.test(readback.learning_content??"")||!projected||
              projected.schema_version!==1||projected.scope!=="private"||projected.materialId!==expected.target.material_id||projected.publicationId!==publicationId||
              projected.publicationGeneration!==live.publicationGeneration||projected.executionAttempt!==live.executionAttempt||
              typeof projected.releaseId!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(projected.releaseId)||!HASH.test(projected.manifestSha256??"")||
              !Number.isSafeInteger(projected.generation)||projected.generation<1||!Number.isSafeInteger(projected.pageCount)||projected.pageCount<1)throw Error("COORDINATOR_CONTENT_PROJECTION_RECEIPT_INVALID");
          }else if(receipt.content_projection!==undefined)throw Error("COORDINATOR_CONTENT_PROJECTION_DISABLED");
          finishPublication(db,row,input.owner,receipt);return send(res,200,{completed:true,publication_id:publicationId,state:"COMPLETED"});
        }
        return fail(res,404,"COORDINATOR_PUBLISHER_ROUTE_NOT_FOUND",requestId);
      }
      if(method==="POST"&&path===`${API}/migration/credential/revoke`){if(!migrationCredentialActive||!migrationAllowed(req,options.migrationToken))return fail(res,401,"COORDINATOR_MIGRATION_AUTH_REQUIRED",requestId);migrationCredentialActive=false;db.prepare("UPDATE coordinator_workers SET revoked_at_ms=?,token_hash=? WHERE worker_id='coordinator-historical-migration'").run(Date.now(),createHash("sha256").update(randomUUID()).digest("hex"));return send(res,200,{revoked:true});}
      if(method==="GET"&&path==="/dashboard"){res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'","x-content-type-options":"nosniff"});res.end(DASHBOARD_HTML);return;}
      if(method==="GET"&&path===`${API}/dashboard`){if(!dashboardAllowed(req,options.dashboardToken))return fail(res,401,"COORDINATOR_DASHBOARD_AUTH_REQUIRED",requestId);const summary=stats(db),jobs=listJobs(db,{workflow_id:"bbc-pipeline-v1",limit:200}).map(({checkpoint:_checkpoint,...job})=>job),now=Date.now(),workerRows=summary.workers.map(worker=>({...worker,active:Number(worker.last_seen_ms)>now-90_000}));return send(res,200,{job_count:summary.jobs.filter((row:any)=>row.workflow_id==="bbc-pipeline-v1").reduce((count:number,row:any)=>count+Number(row.count),0),running_count:summary.jobs.filter((row:any)=>row.workflow_id==="bbc-pipeline-v1"&&row.status==="RUNNING").reduce((count:number,row:any)=>count+Number(row.count),0),jobs,workers:workerRows,artifact_disk_bytes:artifactDiskBytes(artifactRoot),artifact_quota_bytes:maxArtifactStorageBytes});}
      if(path.startsWith("/api/v2/maintenance/")&&adminAllowed(req,options.adminToken)){
        const result=maintenanceRoute(db,ADMIN,method,path,method==="POST"?await jsonBody(req):undefined,req.headers["idempotency-key"]);
        return send(res,result.status,{...result.body as object,request_id:requestId});
      }
      if(path.startsWith(`${API}/admin/`)){
        if(!adminAllowed(req,options.adminToken))return fail(res,401,"COORDINATOR_ADMIN_AUTH_REQUIRED",requestId);
        if(method==="POST"&&path===`${API}/admin/unified-content-canary/revalidate`){
          const cfg=options.publisherTarget,materialId=options.unifiedContentCanaryMaterialId;
          if(!cfg||!materialId||!options.museNativeValidator)return fail(res,409,"CONTENT_PUBLICATION_CANARY_DISABLED",requestId);
          const input=parsed(z.object({job_id:idSchema,material_id:z.literal(materialId),release_id:z.string().regex(/^release_[a-f0-9]{64}$/),manifest_sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),await jsonBody(req));
          return send(res,200,revalidatePrivateContentCanary(db,input.job_id,{project:cfg.project,bucket:cfg.bucket,uid:cfg.uid,material_id:materialId},input.release_id,input.manifest_sha256));
        }
        if(method==="POST"&&path===`${API}/admin/unified-content-canary/prepare`){
          const cfg=options.publisherTarget,materialId=options.unifiedContentCanaryMaterialId,native=options.museNativeValidator;
          if(!cfg||!materialId||!native)return fail(res,409,"CONTENT_PUBLICATION_CANARY_DISABLED",requestId);
          const input=parsed(z.object({job_id:idSchema,material_id:z.literal(materialId),release_id:z.string().regex(/^release_[a-f0-9]{64}$/),manifest_sha256:z.string().regex(/^[a-f0-9]{64}$/),category:z.string().trim().min(1).max(80),review_evidence:z.string().trim().min(12).max(2000)}).strict(),await jsonBody(req));
          return send(res,202,await prepareReviewedContent(input));
        }
        if(method==="GET"&&path===`${API}/admin/youtube-admission`)return send(res,200,{entries:listYoutubeAdmission(db)});
        if(method==="PUT"&&path===`${API}/admin/youtube-admission`)return send(res,200,updateYoutubeAdmission(db,parsed(youtubeAdmissionSchema,await jsonBody(req))));
        if(method==="GET"&&path===`${API}/admin/discovery-registry`)return send(res,200,readDiscoveryRegistry(db));
        if(method==="PUT"&&path===`${API}/admin/discovery-registry`)return send(res,200,updateDiscoveryRegistry(db,parsed(discoveryUpdateSchema,await jsonBody(req))));
        if(method==="POST"&&path===`${API}/admin/original-canary/plan`){
          const input=parsed(originalCanaryInput,await jsonBody(req));
          const policy={...(options.publisherTarget?{target:options.publisherTarget}:{}),...(options.unifiedContentCanaryMaterialId?{materialId:options.unifiedContentCanaryMaterialId}:{}),generationEnabled:options.originalGenerationEnabled===true,publisherConfigured:!!options.publisherToken&&!!options.publisherBaseUrl,nativeReady:!!options.museNativeValidator,projectionConflict:!!options.publisherProjectionCanaryMaterialId};
          const plan=planOriginalCanary(db,input,policy);
          return send(res,200,{ref:plan.identity.ref,jobKey:plan.identity.jobKey,requestHash:plan.requestHash,budget:plan.budget,blockers:plan.blockers,jobId:plan.prior?.job_id??null,activationReady:plan.blockers.length===0});
        }
        if(method==="POST"&&path===`${API}/admin/original-canary/activate`){
          const {expectedRequestHash,...input}=parsed(originalCanaryInput.extend({expectedRequestHash:z.string().regex(HASH)}),await jsonBody(req));
          const policy={...(options.publisherTarget?{target:options.publisherTarget}:{}),...(options.unifiedContentCanaryMaterialId?{materialId:options.unifiedContentCanaryMaterialId}:{}),generationEnabled:options.originalGenerationEnabled===true,publisherConfigured:!!options.publisherToken&&!!options.publisherBaseUrl,nativeReady:!!options.museNativeValidator,projectionConflict:!!options.publisherProjectionCanaryMaterialId};
          return send(res,201,activateOriginalCanary(db,input,policy,expectedRequestHash));
        }
        if(method==="GET"&&path===`${API}/admin/original-budget`)return send(res,200,originalBudgetStatus(db));
        if(method==="PUT"&&path===`${API}/admin/original-budget`)return send(res,200,updateOriginalBudget(db,parsed(budgetUpdateSchema,await jsonBody(req))));
        if(method==="GET"&&path===`${API}/admin/original-budget/entries`)return send(res,200,{entries:originalBudgetEntries(db)});
        const budgetReconcile=path.match(new RegExp(`^${API}/admin/original-budget/entries/([^/]+)/reconcile$`));
        if(method==="POST"&&budgetReconcile)return send(res,200,reconcileOriginalBudget(db,decodeURIComponent(budgetReconcile[1]!),parsed(budgetReconcileSchema,await jsonBody(req))));
        if(method==="GET"&&path===`${API}/admin/maintenance`)return send(res,200,getCoordinatorMaintenance(db));
        if(method==="POST"&&path===`${API}/admin/maintenance`)return fail(res,426,"UPDATE_REQUIRED",requestId);
        if(method==="POST"&&path===`${API}/admin/workflows`){const input=parsed(workflowSchema,await jsonBody(req));return send(res,201,registerWorkflow(db,input as {workflow_id:string;version:string;stages:StageDefinition[]}));}
        if(method==="POST"&&path===`${API}/admin/workers`){const input=parsed(workerSchema,await jsonBody(req));const key=req.headers["idempotency-key"];if(typeof key!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(key))throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");const requestHash=hashCanonical(input);const token=createHmac("sha256",options.adminToken).update(`worker:${key}:${requestHash}`).digest("base64url");return send(res,201,issueWorker(db,input,Date.now(),token));}
        const revoke=path.match(new RegExp(`^${API}/admin/workers/([^/]+)$`));
        if(method==="DELETE"&&revoke)return send(res,200,revokeWorker(db,decodeURIComponent(revoke[1]!)));
        if(method==="GET"&&path===`${API}/admin/jobs`){const rawStatus=url.searchParams.get("status"),status=rawStatus as CoordinatorStatus|null,workflowId=url.searchParams.get("workflow_id");return send(res,200,{jobs:listJobs(db,{...(workflowId?{workflow_id:workflowId}:{}),...(status?{status}:{}),limit:Number(url.searchParams.get("limit")??50),offset:Number(url.searchParams.get("offset")??0)})});}
      if(method==="GET"&&path===`${API}/admin/stats`)return send(res,200,{...stats(db),artifact_disk_bytes:artifactDiskBytes(artifactRoot),artifact_quota_bytes:maxArtifactStorageBytes});
      const publicationAdmin=path.match(new RegExp(`^${API}/admin/publications/([^/]+)$`));
      if(method==="GET"&&publicationAdmin){const publicationId=decodeURIComponent(publicationAdmin[1]!);const row=db.prepare("SELECT publication_id,job_id,idempotency_key,manifest_hash,state,publication_generation,execution_attempt,last_error_code,receipt_json,created_at_ms,updated_at_ms FROM coordinator_publications WHERE publication_id=?").get(publicationId) as Record<string,unknown>|undefined;return row?send(res,200,{publication:{...row,receipt:row.receipt_json?JSON.parse(String(row.receipt_json)):null,receipt_json:undefined}}):fail(res,404,"COORDINATOR_PUBLICATION_NOT_FOUND",requestId);}
        if(method==="GET"&&path===`${API}/admin/artifacts/gc-preview`){const hours=Number(url.searchParams.get("older_than_hours")??72);if(!Number.isFinite(hours)||hours<1||hours>24*365)throw new Error("COORDINATOR_GC_GRACE_INVALID");return send(res,200,previewArtifactGc(db,artifactRoot,hours*60*60_000,Date.now()));}
        if(method==="POST"&&path===`${API}/admin/artifacts/gc`){const input=parsed(z.object({older_than_hours:z.number().min(1).max(24*365)}),await jsonBody(req));return send(res,200,collectArtifactOrphans(db,artifactRoot,input.older_than_hours*60*60_000,Date.now(),new Set(inFlightArtifacts.keys())));}
        if(method==="GET"&&path===`${API}/admin/jobs/export.csv`){const workflowId=url.searchParams.get("workflow_id");if(!workflowId)throw new Error("COORDINATOR_WORKFLOW_REQUIRED");const csv=exportProgressCsv(db,workflowId);res.writeHead(200,{"content-type":"text/csv; charset=utf-8","content-disposition":`attachment; filename=${workflowId}-progress.csv`,"cache-control":"no-store"});res.end(csv);return;}
        const events=path.match(new RegExp(`^${API}/admin/jobs/([^/]+)/events$`));
        if(method==="GET"&&events)return send(res,200,{events:listEvents(db,decodeURIComponent(events[1]!),Number(url.searchParams.get("limit")??100))});
        return fail(res,404,"COORDINATOR_ROUTE_NOT_FOUND",requestId);
      }
      const migrationUpload=path.match(new RegExp(`^${API}/migration/historical-jobs/([^/]+)/artifacts/([a-f0-9]{64})/content$`));
      if(migrationUpload){
        if(!migrationCredentialActive||!migrationAllowed(req,options.migrationToken))return fail(res,401,"COORDINATOR_MIGRATION_AUTH_REQUIRED",requestId);
        if(method!=="PUT")return fail(res,405,"COORDINATOR_METHOD_NOT_ALLOWED",requestId);
        const jobId=decodeURIComponent(migrationUpload[1]!),sha=migrationUpload[2]!,artifactType=url.searchParams.get("artifact_type")??"historical_artifact",stage=url.searchParams.get("stage")??"DISCOVERY";
        if(!idSchema.safeParse(jobId).success||!capabilitiesSchema.element.safeParse(artifactType).success||!idSchema.safeParse(stage).success)throw new Error("COORDINATOR_INPUT_INVALID");
        const job=db.prepare("SELECT job_id,workflow_id,stage,checkpoint_json FROM coordinator_jobs WHERE job_id=? AND workflow_id='bbc-pipeline-v1'").get(jobId) as {job_id:string;workflow_id:string;stage:string;checkpoint_json:string}|undefined;
        if(!job) return fail(res,404,"COORDINATOR_HISTORICAL_JOB_NOT_FOUND",requestId);
        const checkpoint=JSON.parse(job.checkpoint_json) as Record<string,any>,provenance=checkpoint.migration_provenance;
        if(!(provenance&&typeof provenance==="object"&&(provenance.reconciliation_required===true||provenance.legacy_video_id)))return fail(res,409,"COORDINATOR_JOB_NOT_ELIGIBLE_FOR_MIGRATION",requestId);
          if(activeUploads>=maxConcurrentUploads){req.resume();return fail(res,503,"COORDINATOR_UPLOAD_BUSY",requestId,true);}activeUploads++;
          const release=await acquireArtifactUploadLock(sha,artifactUploadLocks);inFlightArtifacts.set(sha,(inFlightArtifacts.get(sha)??0)+1);let reserve=0;
        try{
          const declared=Number(req.headers["content-length"]??-1),target=artifactPath(artifactRoot,sha),candidateReserve=existsSync(target.path)?0:declared;
          if(!Number.isSafeInteger(declared)||declared<0||declared>maxArtifactBytes)throw new Error("COORDINATOR_ARTIFACT_TOO_LARGE");
          if(artifactDiskBytes(artifactRoot,activeTemps)+reservedArtifactBytes+candidateReserve>maxArtifactStorageBytes)throw new Error("COORDINATOR_ARTIFACT_QUOTA_EXCEEDED");
          reserve=candidateReserve;reservedArtifactBytes+=reserve;
          const stored=await putArtifactStream(artifactRoot,sha,req,declared,maxArtifactBytes,activeTemps,()=>{if(!migrationCredentialActive)throw new Error("COORDINATOR_MIGRATION_AUTH_REQUIRED");});
          const migrationWorker="coordinator-historical-migration";
          db.prepare(`INSERT INTO coordinator_workers(worker_id,device_id,runtime_id,session_id,instance_id,platform,capabilities_json,token_hash,last_seen_ms,revoked_at_ms) VALUES(?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(worker_id) DO NOTHING`).run(migrationWorker,migrationWorker,"migration-api","migration-api","migration-api","linux","[]",createHash("sha256").update(randomUUID()).digest("hex"),Date.now());
          const tx=db.transaction(()=>{
            db.prepare("INSERT INTO coordinator_artifacts VALUES(?,?,?,?) ON CONFLICT(sha256) DO NOTHING").run(sha,stored.size_bytes,stored.storage_key,Date.now());
            const saved=db.prepare("SELECT size_bytes,storage_key FROM coordinator_artifacts WHERE sha256=?").get(sha) as {size_bytes:number;storage_key:string};
            if(saved.size_bytes!==stored.size_bytes||saved.storage_key!==stored.storage_key)throw new Error("COORDINATOR_ARTIFACT_IDENTITY_CONFLICT");
            const result=db.prepare(`INSERT INTO coordinator_artifact_refs(sha256,workflow_id,job_id,stage,artifact_type,producer_worker_id,created_at_ms,schema_version,validator_version,dependency_hash) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,artifact_type,sha256) DO NOTHING`).run(sha,job.workflow_id,jobId,stage,artifactType,migrationWorker,Date.now(),"legacy-import-v1",null,null);
            if(result.changes)db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,fencing_token,payload_json,occurred_at_ms) VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(),job.workflow_id,jobId,migrationWorker,"HISTORICAL_ARTIFACT_IMPORTED",null,JSON.stringify({sha256:sha,size_bytes:stored.size_bytes,artifact_type:artifactType,source:"migration-api"}),Date.now());
          });tx();
          await verifyStoredArtifact(target.path,sha,maxArtifactBytes);
          return send(res,201,{...stored,sha256:sha,artifact_type:artifactType,stage,job_id:jobId,readback_sha256:sha});
        }finally{reservedArtifactBytes-=reserve;activeUploads--;release();const remaining=(inFlightArtifacts.get(sha)??1)-1;if(remaining===0)inFlightArtifacts.delete(sha);else inFlightArtifacts.set(sha,remaining);}
      }
      const migrationCheckpoint=path.match(new RegExp(`^${API}/migration/historical-jobs/([^/]+)/checkpoint$`));
      if(migrationCheckpoint){
        if(!migrationCredentialActive||!migrationAllowed(req,options.migrationToken))return fail(res,401,"COORDINATOR_MIGRATION_AUTH_REQUIRED",requestId);
        if(method!=="POST")return fail(res,405,"COORDINATOR_METHOD_NOT_ALLOWED",requestId);
        const jobId=decodeURIComponent(migrationCheckpoint[1]!);
        const input=parsed(z.object({checkpoint:z.record(z.string(),z.unknown()),artifact_refs:z.array(z.object({sha256:z.string().regex(HASH),artifact_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/),stage:idSchema,source_path:z.string().max(2000).optional()})).max(500)}),await jsonBody(req));
        const row=db.prepare("SELECT workflow_id,checkpoint_json FROM coordinator_jobs WHERE job_id=? AND workflow_id='bbc-pipeline-v1'").get(jobId) as {workflow_id:string;checkpoint_json:string}|undefined;
        if(!row)return fail(res,404,"COORDINATOR_HISTORICAL_JOB_NOT_FOUND",requestId);
        const current=JSON.parse(row.checkpoint_json) as Record<string,unknown>,migrationWorker="coordinator-historical-migration";
        const missing=input.artifact_refs.filter(ref=>!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=? AND artifact_type=? AND stage=?").get(jobId,ref.sha256,ref.artifact_type,ref.stage));
        if(missing.length)throw new Error("COORDINATOR_MIGRATION_ARTIFACT_REFERENCE_MISSING");
        const normalized=input.artifact_refs.map(ref=>({artifact_type:ref.artifact_type,sha256:ref.sha256,stage:ref.stage,reference:`coordinator://artifacts/sha256/${ref.sha256}`,...(ref.source_path?{legacy_source_path_sha256:createHash("sha256").update(ref.source_path).digest("hex")}:{})}));
        const checkpoint={...current,historical_backfill:{schema_version:"1",checkpoint:input.checkpoint,artifacts:normalized,imported_at_ms:Date.now()}};
        db.prepare("UPDATE coordinator_jobs SET checkpoint_json=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(checkpoint),Date.now(),jobId);
        db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,fencing_token,payload_json,occurred_at_ms) VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(),row.workflow_id,jobId,migrationWorker,"HISTORICAL_CHECKPOINT_IMPORTED",null,JSON.stringify({artifact_count:normalized.length,source_evidence_preserved:true}),Date.now());
        return send(res,200,{job_id:jobId,artifact_count:normalized.length,checkpoint_imported:true,state_unchanged:true,reconciliation_required:current.reconciliation_required===true||((current.migration_provenance as any)?.reconciliation_required===true)});
      }
      const migrationReconcile=path.match(new RegExp(`^${API}/migration/historical-jobs/([^/]+)/reconcile$`));
      if(migrationReconcile){
        if(!migrationCredentialActive||!migrationAllowed(req,options.migrationToken))return fail(res,401,"COORDINATOR_MIGRATION_AUTH_REQUIRED",requestId);
        if(method!=="POST")return fail(res,405,"COORDINATOR_METHOD_NOT_ALLOWED",requestId);
        const jobId=decodeURIComponent(migrationReconcile[1]!),input=parsed(z.object({resume_stage:idSchema,required_artifacts:z.array(z.object({sha256:z.string().regex(HASH),artifact_type:z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/)})).min(1).max(100),evidence_note:z.string().min(8).max(500)}),await jsonBody(req));
        const row=db.prepare("SELECT j.workflow_id,j.stage,j.status,j.lease_owner,j.checkpoint_json,w.stages_json FROM coordinator_jobs j JOIN coordinator_workflows w USING(workflow_id) WHERE j.job_id=? AND j.workflow_id='bbc-pipeline-v1'").get(jobId) as {workflow_id:string;stage:string;status:string;lease_owner:string|null;checkpoint_json:string;stages_json:string}|undefined;
        if(!row)return fail(res,404,"COORDINATOR_HISTORICAL_JOB_NOT_FOUND",requestId);
        if(row.lease_owner)throw new Error("COORDINATOR_JOB_LEASE_ACTIVE");
        const current=JSON.parse(row.checkpoint_json) as Record<string,any>,provenance=current.migration_provenance;
        if(!(provenance&&typeof provenance==="object"&&(provenance.reconciliation_required===true||current.reconciliation_required===true||(current.historical_backfill as any)?.backfill_complete===true)))throw new Error("COORDINATOR_JOB_NOT_ELIGIBLE_FOR_MIGRATION");
        const stageDefinitions=JSON.parse(row.stages_json) as Array<{id:string;required_capabilities?:string[]}>,stage=stageDefinitions.find(item=>item.id===input.resume_stage);
        if(!stage)throw new Error("COORDINATOR_STAGE_INVALID");
        for(const ref of input.required_artifacts){const registered=db.prepare("SELECT r.sha256,a.storage_key,a.size_bytes FROM coordinator_artifact_refs r JOIN coordinator_artifacts a USING(sha256) WHERE r.job_id=? AND r.sha256=? AND r.artifact_type=?").get(jobId,ref.sha256,ref.artifact_type) as {sha256:string;storage_key:string;size_bytes:number}|undefined;if(!registered)throw new Error("COORDINATOR_MIGRATION_ARTIFACT_REFERENCE_MISSING");await verifyStoredArtifact(artifactPath(artifactRoot,registered.sha256).path,registered.sha256,maxArtifactBytes);}
        const updated={...current,reconciliation_required:false,migration_provenance:{...provenance,reconciliation_required:false,backfill_reconciled_at_ms:Date.now(),backfill_evidence_note:input.evidence_note},historical_backfill:{...(current.historical_backfill??{}),required_artifacts:input.required_artifacts,backfill_complete:true}};
        const tx=db.transaction(()=>{db.prepare("UPDATE coordinator_jobs SET stage=?,status='RETRYABLE',required_capabilities_json=?,checkpoint_json=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND lease_owner IS NULL").run(input.resume_stage,JSON.stringify(stage.required_capabilities??[]),JSON.stringify(updated),Date.now(),Date.now(),jobId);db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,fencing_token,payload_json,occurred_at_ms) VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(),row.workflow_id,jobId,null,"HISTORICAL_JOB_RECONCILED",null,JSON.stringify({resume_stage:input.resume_stage,verified_artifact_count:input.required_artifacts.length,evidence_note:input.evidence_note}),Date.now());});tx();
        return send(res,200,{job_id:jobId,status:"RETRYABLE",stage:input.resume_stage,verified_artifact_count:input.required_artifacts.length,completed:false});
      }
      const token=bearer(req);if(!token)return fail(res,401,"COORDINATOR_AUTH_REQUIRED",requestId);
      const worker=authenticateWorker(db,token);
      if(method!=="GET"&&req.headers["x-maintenance-protocol"]!==String(MAINTENANCE_PROTOCOL))return fail(res,426,"UPDATE_REQUIRED",requestId);
      if(path.startsWith("/api/v2/maintenance/")){
        const result=maintenanceRoute(db,{type:"WORKER",id:worker.worker_id},method,path,method==="POST"?await jsonBody(req):undefined,req.headers["idempotency-key"]);
        return send(res,result.status,{...result.body as object,request_id:requestId});
      }
      const scopedOriginal=Boolean(options.publisherTarget);
      const assignment=scopedOriginal?originalCanaryAssignment(db,options.unifiedContentCanaryMaterialId,worker.worker_id):null;
      if(method==="POST"&&path===`${API}/workflows/original-content-v1/requests`){
        const input=parsed(z.object({request_id:idSchema,title:z.string().trim().min(1).max(80),level:z.enum(["A1","A2"]).default("A1")}).strict(),await jsonBody(req));
        const result=requestOriginalProduction(db,worker.worker_id,input.request_id,{title:input.title,level:input.level},{
          enabled:Number.isSafeInteger(options.originalTextReserveCents)&&Number(options.originalTextReserveCents)>0&&options.originalGenerationEnabled===true&&options.publisherProjectionRequired===true&&!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl&&!!options.museNativeValidator&&!!options.unifiedContentCanaryMaterialId,
          ...(options.originalProductionWorkerId?{workerId:options.originalProductionWorkerId}:{}),
          ...(options.publisherTarget?{ownerId:options.publisherTarget.uid}:{})});
        return send(res,200,{request_id:input.request_id,created:result.created,job_id:result.job.job_id,stage:result.job.stage,status:result.job.status});
      }
      const originalStatus=path.match(new RegExp(`^${API}/workflows/original-content-v1/requests/([^/]+)$`));
      if(method==="GET"&&originalStatus)
        return send(res,200,originalRequestStatus(db,worker.worker_id,decodeURIComponent(originalStatus[1]!)));
      if(method==="GET"&&path===`${API}/workflows/authentic-content-v1/sources`){
        const topic=url.searchParams.get("topic")?.trim().toLowerCase()||undefined;
        const level=url.searchParams.get("level")?.trim()||undefined;
        const sources=[...contentSources.values()]
          .filter(s=>(!topic||(s.topics??[]).some(x=>x.toLowerCase()===topic))&&(!level||s.targetLevels.includes(level as never)))
          .map(authenticSourceView);
        return send(res,200,{sources,content_publication_enabled:contentPublicationEnabled});
      }
      if(method==="POST"&&path===`${API}/workflows/authentic-content-v1/requests`){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"authentic-content-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        if(!options.publisherTarget)return fail(res,503,"CONTENT_PUBLICATION_TARGET_UNAVAILABLE",requestId,true);
        const input=parsed(z.object({request_id:idSchema,source_id:idSchema,level:z.enum(["A1","A2","B1","B2","C1","C2"]),agent_slot:z.number().int().min(1).max(5).default(1),lease_ms:z.number().int().min(30000).max(3600000).default(3600000),candidate:candidateSchema}).strict(),await jsonBody(req));
        const source=contentSources.get(input.source_id);
        if(!source)return fail(res,404,"CONTENT_SOURCE_NOT_FOUND",requestId);
        assertAuthenticRights(source);
        const identity={schemaVersion:1,sourceId:source.sourceId,productionType:"authentic",acquisitionType:source.adapter,
          externalId:input.candidate.externalId,languageLevel:input.level,
          access:{scope:"private",ownerId:options.publisherTarget.uid},revision:"1"};
        const parsedIdentity=contentIdentity(identity);
        const jobInput=authenticJobInput(source,identity,input.candidate);
        const result=idempotent(db,`authentic-request-${hashCanonical([worker.worker_id]).slice(0,40)}`,input.request_id,input,Date.now(),()=>{
          const created=createJobs(db,"authentic-content-v1",[jobInput],Date.now(),undefined,false,undefined,worker.worker_id,contentSources);
          const job=created.jobs[0]!;
          const claimed=claimNextJob(db,worker.worker_id,"authentic-content-v1",input.lease_ms,Date.now(),job.job_key,input.agent_slot);
          return {created:created.newly_created_job_keys.length>0,material_id:parsedIdentity.ref.materialId,
            job:claimed?{...getJob(db,claimed.job_id),agent_slot:claimed.agent_slot}:getJob(db,job.job_id)};
        });
        return send(res,result.created?201:200,result);
      }
      const authenticPrepare=path.match(new RegExp(`^${API}/jobs/([^/]+)/authentic-publication/prepare$`));
      if(method==="POST"&&authenticPrepare){
        if(!contentPublicationEnabled||!options.publisherTarget||!options.museNativeValidator)
          return fail(res,409,"CONTENT_PUBLICATION_NOT_ENABLED",requestId);
        const jobId=decodeURIComponent(authenticPrepare[1]!);
        const input=parsed(z.object({fencing_token:z.number().int().positive(),category:z.string().trim().min(1).max(80),review_evidence:z.string().trim().min(12).max(2000)}).strict(),await jsonBody(req));
        assertWorkerLease(db,jobId,worker.worker_id,input.fencing_token);
        const job=getJob(db,jobId);
        if(!job||job.workflow_id!=="authentic-content-v1")throw Error("CONTENT_PUBLICATION_JOB_INVALID");
        const identity=contentIdentity(job.checkpoint.content_identity);
        const source=contentSources.get(identity.identity.sourceId);
        if(!source)throw Error("CONTENT_SOURCE_NOT_ADMITTED");
        assertAuthenticRights(source);
        if(job.stage!=="PUBLICATION"||typeof job.checkpoint.content_publication_manifest_sha256!=="string")
          throw Error("CONTENT_PUBLICATION_STAGE_INVALID");
        // Release the agent lease so the Publisher can own the publication row.
        releaseLease(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token});
        return send(res,202,await prepareReviewedContent({job_id:jobId,material_id:identity.ref.materialId,
          release_id:identity.ref.releaseId,manifest_sha256:job.checkpoint.content_publication_manifest_sha256,
          category:input.category,review_evidence:input.review_evidence}));
      }
      if(method==="GET"&&path===`${API}/workflows/original-content-v1/assigned`){
        if(worker.worker_id!==options.originalProductionWorkerId)return fail(res,403,"ORIGINAL_PRODUCTION_WORKER_REQUIRED",requestId);
        const jobs=db.prepare(`SELECT j.job_id,j.job_key,j.title,j.stage,j.status FROM coordinator_original_production p
          JOIN coordinator_jobs j USING(job_id) WHERE p.worker_id=? AND j.status IN ('PENDING','RETRYABLE')
          ORDER BY p.created_at_ms LIMIT 20`).all(worker.worker_id);
        return send(res,200,{jobs});
      }
      const productionPrepare=path.match(new RegExp(`^${API}/jobs/([^/]+)/original-production/prepare$`));
      if(method==="POST"&&productionPrepare){
        const jobId=decodeURIComponent(productionPrepare[1]!);
        const row=db.prepare("SELECT material_id,release_id FROM coordinator_original_production WHERE job_id=? AND worker_id=?")
          .get(jobId,worker.worker_id) as {material_id:string;release_id:string}|undefined;
        if(!row||worker.worker_id!==options.originalProductionWorkerId||!options.originalGenerationEnabled||
          !options.publisherProjectionRequired||!originalProductionPublication(db,jobId,row.material_id,options.originalProductionWorkerId))
          return fail(res,403,"ORIGINAL_PRODUCTION_PUBLICATION_FORBIDDEN",requestId);
        const input=parsed(z.object({category:z.string().trim().min(1).max(80),review_evidence:z.string().trim().min(12).max(2000)}).strict(),await jsonBody(req));
        const job=getJob(db,jobId);
        if(!job||typeof job.checkpoint.content_publication_manifest_sha256!=="string")throw Error("CONTENT_PUBLICATION_APPROVAL_MISMATCH");
        return send(res,202,await prepareReviewedContent({job_id:jobId,material_id:row.material_id,release_id:row.release_id,
          manifest_sha256:job.checkpoint.content_publication_manifest_sha256,...input}));
      }
      const originalJobRoute=path.match(new RegExp(`^${API}/jobs/([^/]+)(?:/.*)?$`));
      if(scopedOriginal&&originalJobRoute){
        const job=getJob(db,decodeURIComponent(originalJobRoute[1]!));
        if(job?.workflow_id==="original-content-v1"&&assignment?.job_id!==job.job_id&&
          originalProductionAssignment(db,worker.worker_id,job.job_key)?.job_id!==job.job_id)
          return fail(res,403,"ORIGINAL_CANARY_ASSIGNMENT_REQUIRED",requestId);
      }
      const rawSlot=req.headers["x-bbc-agent-slot"];
      if(rawSlot!==undefined&&(typeof rawSlot!=="string"||!/^\d+$/.test(rawSlot)))throw new Error("COORDINATOR_AGENT_SLOT_INVALID");
      const agentSlot=validateAgentSlot(rawSlot===undefined?1:Number(rawSlot));
      const assertRequestSlot=(jobId:string,fencingToken:number)=>assertBbcAgentSlot(db,jobId,worker.worker_id,fencingToken,agentSlot);
      const assertRequestLease=(jobId:string,fencingToken:number)=>{
        if (options.schedulerRoot && db.prepare("SELECT 1 FROM coordinator_jobs WHERE job_id=? AND lane='SCHEDULED'").get(jobId))
          throw Error("COORDINATOR_JOB_LANE_CONFLICT");
        assertWorkerLease(db,jobId,worker.worker_id,fencingToken);
        assertRequestSlot(jobId,fencingToken);
        const job=getJob(db,jobId);
        if(job?.workflow_id==="bbc-pipeline-v1"&&!youtubeJobAdmissionAllowed(db,jobId,bbcVideoId(job.job_key)??job.job_key,job.checkpoint.source_channel_id,Date.now()))throw Error("YOUTUBE_ADMISSION_REQUIRED");
      };
      if(path===API+"/workflows/bbc-pipeline-v1/source-discovery"){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"bbc-pipeline-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        if(method==="GET")return send(res,200,readDiscoveryRegistry(db));
        if(method==="POST")return send(res,200,previewDiscovery(readDiscoveryRegistry(db),parsed(discoveryPreviewSchema,await jsonBody(req))));
      }
      if(method==="GET"&&path===API+"/workflows/bbc-pipeline-v1/categories"){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"bbc-pipeline-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        if(options.publisherBaseUrl&&options.publisherToken){
          try{const response=await fetch(new URL("/api/v1/categories",options.publisherBaseUrl),{headers:{"x-coordinator-publisher-token":options.publisherToken},signal:AbortSignal.timeout(10_000),redirect:"error"});
            if(!response.ok)return fail(res,503,"COORDINATOR_PUBLISHER_UNAVAILABLE",requestId,true);
            return send(res,200,await response.json());
          }catch{return fail(res,503,"COORDINATOR_PUBLISHER_UNAVAILABLE",requestId,true);}
        }
        return fail(res,503,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE",requestId,true);
      }
      const cap=path.match(new RegExp(`^${API}/workers/([^/]+)/capabilities$`));
      if(method==="PUT"&&cap){const workerId=decodeURIComponent(cap[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);const input=parsed(z.object({capabilities:capabilitiesSchema}),await jsonBody(req));if(hasBbcWorkflowAccess(worker.capabilities)){const requested=input.capabilities.filter(capability=>capability!=="bbc.pipeline");try{return send(res,200,updateBbcWorkerToolCapabilities(db,workerId,requested));}catch(error){if(error instanceof Error&&error.message==="COORDINATOR_BBC_TOOL_CAPABILITY_INVALID")return fail(res,403,error.message,requestId);throw error;}}if(!canUpdateWorkerCapabilities(worker.capabilities,input.capabilities))return fail(res,403,"COORDINATOR_CAPABILITY_ESCALATION_FORBIDDEN",requestId);return send(res,200,updateWorkerCapabilities(db,workerId,input.capabilities));}
      const workerStatus=path.match(new RegExp(`^${API}/workers/([^/]+)$`));
      if(method==="GET"&&workerStatus){const workerId=decodeURIComponent(workerStatus[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);return send(res,200,{worker_id:worker.worker_id,coordinator_revision:/^[a-f0-9]{40}$/.test(process.env.CODEPILOT_IMAGE_REVISION??"")?process.env.CODEPILOT_IMAGE_REVISION:null,muse_today_claim_policy:2,muse_semantic_claim_policy:1,muse_durable_recovery_policy:1,muse_publisher_routing:1,muse_native_validation:!!options.museNativeValidator,muse_publication_policy:1,capabilities:worker.capabilities,...(hasBbcWorkflowAccess(worker.capabilities)?{tool_capabilities:getBbcWorkerToolCapabilities(db,workerId)}:{})});}
      const heartbeat=path.match(new RegExp(`^${API}/workers/([^/]+)/heartbeat$`));
      if(method==="POST"&&heartbeat){const workerId=decodeURIComponent(heartbeat[1]!);if(workerId!==worker.worker_id)return fail(res,403,"COORDINATOR_WORKER_FORBIDDEN",requestId);return send(res,200,{worker_id:worker.worker_id,capabilities:worker.capabilities,...(hasBbcWorkflowAccess(worker.capabilities)?{tool_capabilities:getBbcWorkerToolCapabilities(db,workerId)}:{}),server_time_ms:Date.now()});}
      const discoverySweep=path.match(new RegExp(`^${API}/workflows/([^/]+)/discovery-sweeps(?:/([0-9a-f-]+)(?:/(renew|finish))?)?$`));
      if(discoverySweep){
        const workflowId=decodeURIComponent(discoverySweep[1]!);
        if(workflowId!=="bbc-pipeline-v1"||!workerCanAccessWorkflow(db,worker.capabilities,workflowId))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        if(method==="POST"&&!discoverySweep[2])return send(res,200,beginBbcDiscoverySweep(db,worker.worker_id,agentSlot));
        const sweepId=discoverySweep[2],operation=discoverySweep[3];
        if(method==="POST"&&sweepId&&operation==="renew")return send(res,200,renewBbcDiscoverySweep(db,worker.worker_id,agentSlot,sweepId));
        if(method==="POST"&&sweepId&&operation==="finish"){
          const input=parsed(z.object({scan_complete:z.boolean(),policy_version:z.literal(1).optional()}),await jsonBody(req));
          return send(res,200,finishBbcDiscoverySweep(db,worker.worker_id,agentSlot,sweepId,input.scan_complete&&input.policy_version===1));
        }
        return fail(res,404,"COORDINATOR_DISCOVERY_SWEEP_ROUTE_NOT_FOUND",requestId);
      }
      if(method==="POST"&&path===`${API}/workflows/bbc-pipeline-v1/autonomous-runs/claim-due`){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"bbc-pipeline-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        const input=parsed(z.object({lease_ms:z.number().int().min(30_000).max(600_000).optional()}).strict(),await jsonBody(req));
        const claimed=claimDueAutonomousRun(db,worker.worker_id,input.lease_ms);
        return send(res,200,{
          ...claimed,
          autonomous_publish_authorized:options.autonomousAutoPublishEnabled===true&&!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl,
          maintenance_control:maintenanceStatus(db,{type:"WORKER",id:worker.worker_id}),
        });
      }
      const autonomousAdmitMatch=path.match(new RegExp(`^${API}/workflows/bbc-pipeline-v1/autonomous-runs/([^/]+)/admit$`));
      if(method==="POST"&&autonomousAdmitMatch){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"bbc-pipeline-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        const runId=decodeURIComponent(autonomousAdmitMatch[1]!);
        const input=parsed(z.object({
          candidates:z.array(z.object({
            video_id:z.string().regex(/^[A-Za-z0-9_-]{11}$|^bbc-[A-Za-z0-9_-]{11}$/),
            title:z.string().trim().min(1).max(500),
            source_channel_id:z.string().regex(/^UC[A-Za-z0-9_-]{22}$/),
            source_channel_name:z.string().trim().min(1).max(200).optional(),
            source_url:z.url().max(2048).optional(),
            published_at:z.string().min(4).max(100),
            live_status:z.string().max(40).optional(),
          }).strict()).max(100),
        }).strict(),await jsonBody(req));
        const key=req.headers["idempotency-key"];
        if(typeof key!=="string"||!idSchema.safeParse(key).success)throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");
        const result=idempotent(db,`auto-admit-${hashCanonical([worker.worker_id,runId]).slice(0,32)}`,key,input,Date.now(),()=>admitAutonomousRun(db,runId,worker.worker_id,input.candidates));
        return send(res,200,result);
      }
      if(method==="GET"&&path===`${API}/workflows/bbc-pipeline-v1/autonomous-jobs`){
        if(!workerCanAccessWorkflow(db,worker.capabilities,"bbc-pipeline-v1"))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);
        const scheduleId=url.searchParams.get("schedule_id")?.trim()||undefined;
        const rawStatus=url.searchParams.get("status")?.trim()||undefined;
        const rawLimit=url.searchParams.get("limit");
        const limit=rawLimit!==null?Number(rawLimit):50;
        if(scheduleId&&!idSchema.safeParse(scheduleId).success)throw new Error("COORDINATOR_QUERY_FILTER_INVALID");
        if(rawStatus&&!statusSchema.safeParse(rawStatus).success)throw new Error("COORDINATOR_QUERY_FILTER_INVALID");
        if(!Number.isInteger(limit)||limit<1||limit>200)throw new Error("COORDINATOR_QUERY_FILTER_INVALID");
        const autonomousPublishAuthorized=options.autonomousAutoPublishEnabled===true&&!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl;
        return send(res,200,{jobs:listAutonomousJobs(db,{...(scheduleId?{scheduleId}:{}),...(rawStatus?{status:rawStatus}:{}),limit}),autonomous_publish_authorized:autonomousPublishAuthorized});
      }
      const workflowJobs=path.match(new RegExp(`^${API}/workflows/([^/]+)/jobs$`));
      if(method==="GET"&&workflowJobs){const workflowId=decodeURIComponent(workflowJobs[1]!);if(scopedOriginal&&workflowId==="original-content-v1")return fail(res,403,"ORIGINAL_CANARY_EXACT_JOB_REQUIRED",requestId);if(!workerCanAccessWorkflow(db,worker.capabilities,workflowId))return fail(res,403,"COORDINATOR_WORKFLOW_FORBIDDEN",requestId);const rawStatus=url.searchParams.get("status"),status=rawStatus as CoordinatorStatus|null,rawToday=url.searchParams.get("today_only");if(rawToday!==null&&!['true','false'].includes(rawToday))throw Error("COORDINATOR_QUERY_FILTER_INVALID");const todayOnly=rawToday==="true";const page=listWorkflowJobPage(db,{workflow_id:workflowId,...(status?{status}:{}),limit:Number(url.searchParams.get("limit")??50),offset:Number(url.searchParams.get("offset")??0),...(todayOnly?{today_only:true}:{})});const maintenance=getCoordinatorMaintenance(db);return send(res,200,{...page,jobs:page.jobs.map(({checkpoint,...job})=>({...job,source_channel_id:checkpoint.source_channel_id??null,published_at:checkpoint.published_at??null,quality_pipeline_version:checkpoint.quality_pipeline_version??null,live_status:checkpoint.live_status??null,caption_source_state:(checkpoint.v3_source_caption as Record<string,unknown>|undefined)?.source_state??(checkpoint.v3_caption_hint as Record<string,unknown>|undefined)?.source_state??"UNKNOWN",transcript_path:checkpoint.v3_transcript_path??null,source_type:checkpoint.source_type??null,original_business_date:(checkpoint.original as Record<string,unknown>|undefined)?.business_date??null,material_id:(checkpoint.original as Record<string,unknown>|undefined)?.material_id??null})),applied_filters:{today_only:todayOnly},coordinator_maintenance:{enabled:maintenance.enabled,generation:maintenance.generation},maintenance_control:maintenanceStatus(db,{type:"WORKER",id:worker.worker_id}),...(workflowId==="bbc-pipeline-v1"?{worker_pool:getBbcWorkerPool(db,worker.worker_id),bbc_batch:getBbcBatchState(db),discovery_policy:youtubeDiscoveryPolicy(),production_channels:productionYoutubeChannels(db),youtube_pipeline_version:1}:{})});}
      if(method==="POST"&&workflowJobs){
        const workflowId=decodeURIComponent(workflowJobs[1]!);const input=parsed(jobsSchema,await jsonBody(req));
        if(scopedOriginal&&workflowId==="original-content-v1")return fail(res,403,"ORIGINAL_CANARY_ADMIN_ADMISSION_REQUIRED",requestId);
        if(!workerCanAccessWorkflow(db,worker.capabilities,workflowId))return fail(res,403,"COORDINATOR_JOB_CREATION_FORBIDDEN",requestId);
        const initialStage=isContentWorkflow(workflowId)?contentWorkflowDefinition(workflowId).stages[0]!.id:"DISCOVERY";
        if(input.jobs.some(item=>item.stage!==undefined&&item.stage!==initialStage))return fail(res,403,"COORDINATOR_INITIAL_STAGE_FORBIDDEN",requestId);
        const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");authenticateWorker(db,token);
        const batch=workflowId==="bbc-pipeline-v1"?getBbcBatchState(db):undefined;
        if(batch?.discovery_in_progress&&!input.discovery_sweep_id)throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_REQUIRED");
        const jobs=input.jobs.map(item=>({job_key:item.job_key,title:item.title,stage:initialStage,...(item.priority!==undefined?{priority:item.priority}:{}),...(item.max_attempts!==undefined?{max_attempts:item.max_attempts}:{}),...(item.checkpoint?{checkpoint:item.checkpoint}:{})}));
        const sweep=workflowId==="bbc-pipeline-v1"&&input.discovery_sweep_id?{sweep_id:input.discovery_sweep_id,worker_id:worker.worker_id,agent_slot:agentSlot}:undefined;
        const recordJobs=()=>idempotent(db,`jobs-${hashCanonical([worker.worker_id,workflowId]).slice(0,40)}`,key,input,Date.now(),
          ()=>createJobs(db,workflowId,jobs,Date.now(),sweep,true,input.discovery_date_range,worker.worker_id,contentSources));
        const result=scheduled&&workflowId==="bbc-pipeline-v1"?
          await scheduled.admitManual(worker.worker_id,key,input,recordJobs):recordJobs();
        return send(res,200,result);
      }
      if(method==="GET"&&path===`${API}/workflows/bbc-pipeline-v1/sources`){
        const registry=readDiscoveryRegistry(db),production=productionYoutubeChannels(db);
        const admitted=new Set(production.filter(c=>c.enabled).map(c=>c.id));
        return send(res,200,{revision:registry.revision,sources:registry.sources.map(s=>({...s,agent_usable:s.adapter==="youtube"?admitted.has(s.channelId):s.adapter==="tts",...(s.adapter==="youtube"?{admitted:admitted.has(s.channelId)}:{}),...(s.adapter==="rss"?{agent_usable:[...contentSources.values()].some(a=>a.adapter==="rss"&&a.enabled&&(a.rightsStatus==="confirmed"||a.rightsStatus==="review_required")),authentic_sources:[...contentSources.values()].map(authenticSourceView)}:{})})),production_channels:production});
      }
      if(method==="GET"&&path===`${API}/workflows/bbc-pipeline-v1/schedules`){
        return send(res,200,{autonomous_publish_enabled:options.autonomousAutoPublishEnabled===true&&!!options.publisherTarget,...listDynamicSchedules(db),autonomous_jobs:listAutonomousJobs(db,{limit:50})});
      }
      if(method==="POST"&&path===`${API}/workflows/bbc-pipeline-v1/original-jobs`){
        const input=parsed(originalCreateSchema,await jsonBody(req));
        if(rawSlot!==undefined&&input.agent_slot!==agentSlot)throw new Error("COORDINATOR_AGENT_SLOT_CONFLICT");
        const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");authenticateWorker(db,token);
        const result=idempotent(db,`original-create-${hashCanonical([worker.worker_id]).slice(0,40)}`,key,input,Date.now(),
          ()=>createOriginalJob(db,worker,input,Date.now()));
        if(result.job.lease_owner===worker.worker_id){assertWorkerLease(db,result.job.job_id,worker.worker_id,result.job.fencing_token);assertBbcAgentSlot(db,result.job.job_id,worker.worker_id,result.job.fencing_token,input.agent_slot);}
        return send(res,result.created?201:200,result);
      }
      const claim=path.match(new RegExp(`^${API}/workflows/([^/]+)/jobs/claim$`));
      if(method==="POST"&&claim){const workflowId=decodeURIComponent(claim[1]!);const input=parsed(z.object({lease_ms:z.number().int().min(30_000).max(3_600_000).optional(),job_key:jobKeySchema.optional(),source_channel_id:z.string().regex(/^UC[A-Za-z0-9_-]{22}$/).optional(),agent_slot:z.number().int().min(1).max(5).optional(),today_only:z.literal(true).optional(),allowed_stages:z.array(idSchema).min(1).max(12).optional(),publisher_only:z.literal(true).optional(),v3_only:z.literal(true).optional(),semantic_only:z.literal(true).optional(),source_admission_protocol:z.literal(1).optional(),autonomous_only:z.literal(true).optional(),schedule_id:idSchema.optional()}),await jsonBody(req));if(input.schedule_id&&!input.autonomous_only)throw new Error("COORDINATOR_QUERY_FILTER_INVALID");if(scopedOriginal&&workflowId==="original-content-v1"&&(!input.job_key||(input.job_key!==assignment?.job_key&&!originalProductionAssignment(db,worker.worker_id,input.job_key))))return fail(res,403,"ORIGINAL_CANARY_EXACT_JOB_REQUIRED",requestId);if(rawSlot!==undefined&&input.agent_slot!==undefined&&input.agent_slot!==agentSlot)throw new Error("COORDINATOR_AGENT_SLOT_CONFLICT");const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");const autonomousFilter=input.autonomous_only?{only:true as const,...(input.schedule_id?{scheduleId:input.schedule_id}:{})}:undefined;const result=idempotent(db,`claim-${hashCanonical([worker.worker_id,workflowId]).slice(0,40)}`,key,input,Date.now(),()=>{const job=claimNextJob(db,worker.worker_id,workflowId,input.lease_ms,Date.now(),input.job_key,input.agent_slot??agentSlot,undefined,input.source_channel_id,input.today_only===true,input.allowed_stages,input.publisher_only===true,input.v3_only===true,input.semantic_only===true,input.source_admission_protocol===1,undefined,autonomousFilter);return {job,...(job?{}:{reason:claimFailureReason(db,worker.worker_id,workflowId,input.job_key,input.allowed_stages,input.agent_slot??agentSlot)})};});if(result.job){assertWorkerLease(db,result.job.job_id,worker.worker_id,result.job.fencing_token);assertBbcAgentSlot(db,result.job.job_id,worker.worker_id,result.job.fencing_token,input.agent_slot??agentSlot);}return send(res,200,{job:result.job?{...getJob(db,result.job.job_id),agent_slot:result.job.agent_slot}:null,...(result.job?{}:{reason:(result as {reason?:string}).reason??"COORDINATOR_NO_CLAIMABLE_JOB"})});}
      const recoveryClaim=path.match(new RegExp(`^${API}/jobs/([^/]+)/recovery-claim$`));
      if(method==="POST"&&recoveryClaim){
        const jobId=decodeURIComponent(recoveryClaim[1]!);
        const input=parsed(z.object({expected_status:z.enum(["REVIEW_REQUIRED","FAILED","BLOCKED"]),lease_ms:z.number().int().min(30_000).max(3_600_000).optional(),agent_slot:z.number().int().min(1).max(5).optional(),today_only:z.literal(true).optional(),allowed_stages:z.array(idSchema).min(1).max(12).optional(),publisher_only:z.literal(true).optional(),v3_only:z.literal(true).optional(),semantic_only:z.literal(true).optional(),source_admission_protocol:z.literal(1).optional()}),await jsonBody(req));
        if(rawSlot!==undefined&&input.agent_slot!==undefined&&input.agent_slot!==agentSlot)throw new Error("COORDINATOR_AGENT_SLOT_CONFLICT");
        const key=req.headers["idempotency-key"];if(typeof key!=="string")throw new Error("COORDINATOR_IDEMPOTENCY_KEY_REQUIRED");
        const recoveryJob=getJob(db,jobId);
        const recoveryWorkflow=recoveryJob&&isContentWorkflow(recoveryJob.workflow_id)?recoveryJob.workflow_id:"bbc-pipeline-v1";
        const result=idempotent(db,`recovery-${hashCanonical([worker.worker_id,jobId]).slice(0,40)}`,key,input,Date.now(),()=>({job:claimNextJob(db,worker.worker_id,recoveryWorkflow,input.lease_ms,Date.now(),undefined,input.agent_slot??agentSlot,{jobId,expectedStatus:input.expected_status},undefined,input.today_only===true,input.allowed_stages,input.publisher_only===true,input.v3_only===true,input.semantic_only===true,input.source_admission_protocol===1)}));if(result.job){assertWorkerLease(db,result.job.job_id,worker.worker_id,result.job.fencing_token);assertBbcAgentSlot(db,result.job.job_id,worker.worker_id,result.job.fencing_token,input.agent_slot??agentSlot);}return send(res,200,{job:result.job?{...getJob(db,result.job.job_id),agent_slot:result.job.agent_slot}:null});
      }
      const artifactPut=path.match(new RegExp(`^${API}/jobs/([^/]+)/artifacts/([a-f0-9]{64})/content$`));
      if(method==="PUT"&&artifactPut){
        const jobId=decodeURIComponent(artifactPut[1]!),fencingToken=Number(req.headers["x-fencing-token"]);
        if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");
        assertRequestLease(jobId,fencingToken);
        const sha=artifactPut[2]!;
        if(activeUploads>=maxConcurrentUploads){req.resume();return fail(res,503,"COORDINATOR_UPLOAD_BUSY",requestId,true);}activeUploads++;
        inFlightArtifacts.set(sha,(inFlightArtifacts.get(sha)??0)+1);
        const release=await acquireArtifactUploadLock(sha,artifactUploadLocks);let reserve=0;
        try{
          assertRequestLease(jobId,fencingToken);
          const declared=Number(req.headers["content-length"]??-1),target=artifactPath(artifactRoot,sha),alreadyStored=existsSync(target.path),candidateReserve=alreadyStored?0:declared;
          if(!Number.isSafeInteger(declared)||declared<0||declared>maxArtifactBytes)throw new Error("COORDINATOR_ARTIFACT_TOO_LARGE");
          if(artifactDiskBytes(artifactRoot,activeTemps)+reservedArtifactBytes+candidateReserve>maxArtifactStorageBytes)throw new Error("COORDINATOR_ARTIFACT_QUOTA_EXCEEDED");
          reserve=candidateReserve;
          reservedArtifactBytes+=reserve;
          const stored=await putArtifactStream(artifactRoot,sha,req,declared,maxArtifactBytes,activeTemps,()=>{assertRequestLease(jobId,fencingToken);});
          return send(res,201,{sha256:sha,...stored});
        }finally{
          reservedArtifactBytes-=reserve;activeUploads--;release();const remaining=(inFlightArtifacts.get(sha)??1)-1;
          if(remaining===0)inFlightArtifacts.delete(sha);else inFlightArtifacts.set(sha,remaining);
        }
      }
      const artifactGet=path.match(new RegExp(`^${API}/jobs/([^/]+)/artifacts/([a-f0-9]{64})/content$`));
      if(method==="GET"&&artifactGet){const jobId=decodeURIComponent(artifactGet[1]!),sha=artifactGet[2]!,fencingToken=Number(req.headers["x-fencing-token"]);if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");assertRequestLease(jobId,fencingToken);if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=? LIMIT 1").get(jobId,sha))return fail(res,404,"COORDINATOR_ARTIFACT_NOT_FOUND",requestId);const target=artifactPath(artifactRoot,sha);if(!existsSync(target.path))return fail(res,404,"COORDINATOR_ARTIFACT_NOT_FOUND",requestId);const size=await verifyStoredArtifact(target.path,sha,maxArtifactBytes);res.writeHead(200,{"content-type":"application/octet-stream","content-length":String(size),"cache-control":"private, no-store","x-content-sha256":sha});await pipeline(createReadStream(target.path),res);return;}
      const jobMatch=path.match(new RegExp(`^${API}/jobs/([^/]+)(?:/(.*))?$`));
      if(jobMatch){const jobId=decodeURIComponent(jobMatch[1]!),action=jobMatch[2]??"";if(method==="GET"&&!action){const fencingToken=Number(req.headers["x-fencing-token"]);if(!Number.isSafeInteger(fencingToken)||fencingToken<1)throw new Error("COORDINATOR_FENCING_TOKEN_REQUIRED");assertRequestLease(jobId,fencingToken);const job=getJob(db,jobId);if(!job)return fail(res,404,"COORDINATOR_JOB_NOT_FOUND",requestId);const recovery=db.prepare("SELECT original_status FROM coordinator_bbc_recovery_leases WHERE job_id=? AND fencing_token=?").get(jobId,fencingToken) as {original_status:string}|undefined;return send(res,200,{job:{...job,recovery_status:recovery?.original_status??null},publication_limits:{artifact_bytes:maxArtifactBytes,media_bytes:BBC_PUBLICATION_MAX_MEDIA,small_bytes:BBC_PUBLICATION_MAX_SMALL,title_chars:BBC_PUBLICATION_MAX_TITLE_LENGTH,publisher_configured:!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl,autonomous_publish_authorized:options.autonomousAutoPublishEnabled===true&&!!options.publisherTarget&&!!options.publisherToken&&!!options.publisherBaseUrl}});}
        if(method==="GET"&&action==="artifacts"){const fencingToken=Number(req.headers["x-fencing-token"]);assertRequestLease(jobId,fencingToken);const artifacts=listJobArtifacts(db,jobId) as Array<Record<string,any>>;const job=getJob(db,jobId)!;return send(res,200,{artifacts,manifest_hash:coordinatorPublicationManifestHash(job,artifacts)});}
        if(method==="GET"&&action==="quality-receipts"){const fencingToken=Number(req.headers["x-fencing-token"]);assertRequestLease(jobId,fencingToken);return send(res,200,{receipts:listJobQualityReceipts(db,jobId)});}
        if(method==="POST"&&action==="original-text/start"){
          if(!options.originalGenerationEnabled||worker.worker_id!==options.originalProductionWorkerId||!worker.capabilities.includes("content.discover"))
            return fail(res,403,"ORIGINAL_TEXT_FORBIDDEN",requestId);
          const input=parsed(leaseSchema.strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          return send(res,201,startOriginalText(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},options.originalTextReserveCents??0));
        }
        if(method==="POST"&&action==="original-generation/start"){
          if(!options.originalGenerationEnabled)return fail(res,503,"ORIGINAL_GENERATION_DISABLED",requestId);
          if(!worker.capabilities.includes("content.audio.generate"))return fail(res,403,"ORIGINAL_GENERATION_FORBIDDEN",requestId);
          const input=parsed(leaseSchema.extend({request:generationRequestSchema}).strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          return send(res,201,startOriginalGeneration(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input.request));
        }
        if(method==="GET"&&action==="original-generation/status"){
          if(!worker.capabilities.includes("content.audio.generate"))return fail(res,403,"ORIGINAL_GENERATION_FORBIDDEN",requestId);
          const fence=Number(req.headers["x-fencing-token"]);
          assertRequestLease(jobId,fence);
          return send(res,200,originalGenerationStatus(db,jobId,{worker_id:worker.worker_id,fencing_token:fence}));
        }
        if(method==="POST"&&action==="original-generation/capture"){
          if(!worker.capabilities.includes("content.audio.generate"))return fail(res,403,"ORIGINAL_GENERATION_FORBIDDEN",requestId);
          const input=parsed(leaseSchema.extend({capture:generationCaptureSchema}).strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          return send(res,200,captureOriginalGeneration(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input.capture));
        }
        if(method==="POST"&&action==="original-generation/finish"){
          if(!worker.capabilities.includes("content.audio.generate"))return fail(res,403,"ORIGINAL_GENERATION_FORBIDDEN",requestId);
          const input=parsed(leaseSchema.extend({result:generationResultSchema}).strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          return send(res,200,finishOriginalGeneration(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input.result));
        }
        if(method==="POST"&&action==="native-validation/start"){
          if(!options.museNativeValidator)return fail(res,503,"COORDINATOR_NATIVE_VALIDATOR_UNAVAILABLE",requestId,true);
          const input=parsed(leaseSchema.extend({request_id:idSchema}).strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          const selected=nativeInputs(jobId);
          if(!worker.capabilities.includes(selected.capability)&&!(selected.capability==="content.validate"&&workerCanAccessWorkflow(db,worker.capabilities,"authentic-content-v1")))return fail(res,403,"COORDINATOR_NATIVE_FORBIDDEN",requestId);
          const runKey=hashCanonical([worker.worker_id,jobId,input.request_id]);
          const prior=nativeRuns.get(runKey);
          if(prior){if(prior.fence!==input.fencing_token||prior.slot!==agentSlot||prior.dependency!==selected.dependency)throw Error("COORDINATOR_NATIVE_REQUEST_CONFLICT");return send(res,202,nativeView(prior));}
          for(const [key,item] of nativeRuns)if(item.finishedAt!==undefined&&Date.now()-item.finishedAt>15*60_000)nativeRuns.delete(key);
          if(nativeBusy||nativeRuns.size>=64)return fail(res,503,"COORDINATOR_NATIVE_BUSY",requestId,true);
          const run:NativeRun={workerId:worker.worker_id,jobId,fence:input.fencing_token,slot:agentSlot,dependency:selected.dependency,state:"RUNNING"};
          nativeRuns.set(runKey,run);nativeBusy=true;
          const config=options.museNativeValidator;
          void (async()=>{
            try{
              for(const ref of [selected.media,selected.subtitle,selected.learning]){
                const size=await verifyStoredArtifact(artifactPath(artifactRoot,String(ref.sha256)).path,String(ref.sha256),maxArtifactBytes);
                if(size!==Number(ref.size_bytes))throw Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");
              }
              const evidence=await runCoordinatorNativeValidation(config,{subtitlePath:artifactPath(artifactRoot,String(selected.subtitle.sha256)).path,learningPath:artifactPath(artifactRoot,String(selected.learning.sha256)).path,subtitleSha256:String(selected.subtitle.sha256),learningSha256:String(selected.learning.sha256)});
              if(nativeStopping)throw Error("COORDINATOR_NATIVE_STOPPING");
              const currentWorker=authenticateWorker(db,token);
              if(currentWorker.worker_id!==run.workerId||(!currentWorker.capabilities.includes(selected.capability)&&!(selected.capability==="content.validate"&&workerCanAccessWorkflow(db,currentWorker.capabilities,"authentic-content-v1"))))throw Error("COORDINATOR_NATIVE_FORBIDDEN");
              assertRequestLease(jobId,input.fencing_token);
              if(nativeInputs(jobId).dependency!==selected.dependency)throw Error("COORDINATOR_NATIVE_DEPENDENCY_CHANGED");
              const payload={...evidence,source:"coordinator-native-dart-v1",media_sha256:selected.media.sha256};
              const receipt=submitQualityReceipt(db,jobId,{worker_id:run.workerId,fencing_token:run.fence},{receipt_type:"native_validation",receipt_sha256:hashCanonical(payload),dependency_hash:run.dependency,validator_version:"coordinator-native-dart-v1",payload});
              run.receipt_id=receipt.receipt_id;run.state="PASSED";
            }catch(error){run.state="FAILED";const code=error instanceof Error?error.message:"";run.error_code=/^COORDINATOR_[A-Z0-9_]{1,100}$/.test(code)?code:"COORDINATOR_NATIVE_VALIDATION_FAILED";}
            finally{run.finishedAt=Date.now();nativeBusy=false;}
          })();
          return send(res,202,nativeView(run));
        }
        if(method==="POST"&&action==="native-validation/advance"){
          if(!options.museNativeValidator)return fail(res,503,"COORDINATOR_NATIVE_VALIDATOR_UNAVAILABLE",requestId,true);
          const input=parsed(leaseSchema.strict(),await jsonBody(req));
          assertRequestLease(jobId,input.fencing_token);
          const selected=nativeInputs(jobId);
          if(!worker.capabilities.includes(selected.capability)&&!(selected.capability==="content.validate"&&workerCanAccessWorkflow(db,worker.capabilities,"authentic-content-v1")))return fail(res,403,"COORDINATOR_NATIVE_FORBIDDEN",requestId);
          requireTrustedNative(jobId,selected.dependency,options.museNativeValidator.manifestSha256,selected.stage);
          return send(res,200,{job:reportCheckpoint(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{stage:selected.stage,status:"PENDING"})});
        }
        if(method==="GET"&&action.startsWith("native-validation/status/")){
          const requestKey=decodeURIComponent(action.slice("native-validation/status/".length));
          if(!idSchema.safeParse(requestKey).success)throw Error("COORDINATOR_NATIVE_REQUEST_INVALID");
          const fence=Number(req.headers["x-fencing-token"]);
          if(!Number.isSafeInteger(fence)||fence<1)throw Error("COORDINATOR_FENCING_TOKEN_REQUIRED");
          assertRequestLease(jobId,fence);
          const run=nativeRuns.get(hashCanonical([worker.worker_id,jobId,requestKey]));
          if(!run||run.fence!==fence||run.slot!==agentSlot)return fail(res,404,"COORDINATOR_NATIVE_REQUEST_NOT_FOUND",requestId);
          if(nativeInputs(jobId).dependency!==run.dependency)throw Error("COORDINATOR_NATIVE_DEPENDENCY_CHANGED");
          return send(res,200,nativeView(run));
        }
        if(method==="GET"&&action.startsWith("publication-request/")){
          const key=decodeURIComponent(action.slice("publication-request/".length));
          if(!idSchema.safeParse(key).success)throw Error("COORDINATOR_PUBLICATION_REQUEST_INVALID");
          const row=db.prepare("SELECT publication_id,state,publication_generation,manifest_hash,last_error_code,receipt_json FROM coordinator_publications WHERE job_id=? AND idempotency_key=? AND request_worker_id=?").get(jobId,key,worker.worker_id) as Record<string,unknown>|undefined;
          if(!row)return fail(res,404,"COORDINATOR_PUBLICATION_NOT_FOUND",requestId);
          return send(res,200,{publication_id:row.publication_id,state:row.state,publication_generation:row.publication_generation,manifest_hash:row.manifest_hash,completed:row.state==="COMPLETED",publisher_revision:completedPublisherRevision(row.state,row.receipt_json)});
        }
        const publicationStatus=action.match(/^publications\/([^/]+)$/);
        if(method==="GET"&&publicationStatus){const row=db.prepare("SELECT publication_id,state,publication_generation,request_worker_id,last_error_code,receipt_json FROM coordinator_publications WHERE publication_id=? AND job_id=?").get(decodeURIComponent(publicationStatus[1]!),jobId) as {publication_id:string;state:string;publication_generation:number;request_worker_id:string|null;last_error_code:string|null;receipt_json:string|null}|undefined;if(!row||row.request_worker_id!==worker.worker_id)return fail(res,404,"COORDINATOR_PUBLICATION_NOT_FOUND",requestId);return send(res,200,{publication_id:row.publication_id,state:row.state,publication_generation:row.publication_generation,completed:row.state==="COMPLETED",publisher_revision:completedPublisherRevision(row.state,row.receipt_json),...(row.last_error_code?{last_error_code:/^(COORDINATOR|BBC)_[A-Z0-9_]{1,100}$/.test(row.last_error_code)?row.last_error_code:"COORDINATOR_PUBLICATION_FAILED"}:{})});}
        if(method==="POST"&&action==="lease/renew"){const input=parsed(leaseSchema.extend({lease_ms:z.number().int().min(30_000).max(3_600_000).optional()}),await jsonBody(req));assertRequestSlot(jobId,input.fencing_token);return send(res,200,renewLease(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input.lease_ms));}
        if(method==="POST"&&action==="lease/release"){const input=parsed(leaseSchema,await jsonBody(req));assertRequestSlot(jobId,input.fencing_token);return send(res,200,releaseLease(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token}));}
        if(method==="PUT"&&action==="checkpoint"){const input=parsed(checkpointSchema,await jsonBody(req));assertRequestSlot(jobId,input.fencing_token);return send(res,200,{job:reportCheckpoint(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{stage:input.stage,status:input.status,...(input.patch?{patch:input.patch}:{}),...(input.checkpoint?{checkpoint:input.checkpoint}:{})})});}
        if(method==="POST"&&action==="artifacts"){const input=parsed(artifactSchema,await jsonBody(req));assertRequestSlot(jobId,input.fencing_token);const target=artifactPath(artifactRoot,input.sha256);if(!existsSync(target.path))throw new Error("COORDINATOR_ARTIFACT_NOT_UPLOADED");const size=await verifyStoredArtifact(target.path,input.sha256,maxArtifactBytes);if(size!==input.size_bytes)throw new Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");
          let correctionRegistration:{dependency_hash?:string;schema_version?:string;verifiedCorrectionReplay?:boolean}={};
          if(input.artifact_type==="transcript_correction"){
            const job=getJob(db,jobId),cp=job?.checkpoint as Record<string,any>|undefined;
            if(job?.stage!=="TRANSCRIPTION"||cp?.v3_transcript_path!=="ASR"||size>16*1024*1024)throw Error("COORDINATOR_CORRECTION_REGISTRATION_INVALID");
            const correction=JSON.parse(readFileSync(target.path,"utf8").replace(/^\uFEFF/,""));
            const saved=cp.v3_transcript_correction,current=cp.v3_full_asr,media=cp.hashes?.media;
            const replay=saved?.sha256===input.sha256;
            const original=replay?saved.original_sha256:current?.sha256;
            if(typeof original!=="string"||!HASH.test(original)||correction.original_artifact_sha256!==original||correction.media_sha256!==media||(input.dependency_hash!==undefined&&input.dependency_hash!==original)||!(listJobArtifacts(db,jobId) as Record<string,unknown>[]).some(r=>r.artifact_type==="asr_candidate"&&r.sha256===original&&r.dependency_hash===media))throw Error("COORDINATOR_CORRECTION_DEPENDENCY_MISMATCH");
            const originalPath=artifactPath(artifactRoot,original).path;
            await verifyStoredArtifact(originalPath,original,16*1024*1024);
            const candidate=JSON.parse(readFileSync(originalPath,"utf8").replace(/^\uFEFF/,""));
            const revised=applyTranscriptCorrections(candidate,correction,original);
            if(replay){
              if(saved.revised_sha256!==current?.sha256||createHash("sha256").update(JSON.stringify(revised)).digest("hex")!==current.sha256)throw Error("COORDINATOR_CORRECTION_REPLAY_INVALID");
              await verifyStoredArtifact(artifactPath(artifactRoot,current.sha256).path,current.sha256,16*1024*1024);
            }
            correctionRegistration={dependency_hash:original,schema_version:"bbc-transcript-corrections-v1",...(replay?{verifiedCorrectionReplay:true}:{})};
          }
          return send(res,201,registerArtifact(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,storage_key:target.key,...(input.schema_version?{schema_version:input.schema_version}:{}),...(input.validator_version?{validator_version:input.validator_version}:{}),...(input.dependency_hash?{dependency_hash:input.dependency_hash}:{}),...correctionRegistration}));}
        if(method==="POST"&&action==="quality-receipts"){const input=parsed(receiptSchema,await jsonBody(req));if(input.validator_version==="coordinator-native-dart-v1"||input.payload.source==="coordinator-native-dart-v1")return fail(res,403,"COORDINATOR_NATIVE_RECEIPT_FORBIDDEN",requestId);assertRequestSlot(jobId,input.fencing_token);return send(res,201,submitQualityReceipt(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},input));}
        if(method==="POST"&&action==="publications/prepare"){
          const publicationTarget=options.publisherTarget;
          if(!publicationTarget)return fail(res,503,"COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE",requestId,true);
          const input=parsed(publicationSchema,await jsonBody(req));assertRequestSlot(jobId,input.fencing_token);
          const savedJob=getJob(db,jobId);if(!savedJob)return fail(res,404,"COORDINATOR_JOB_NOT_FOUND",requestId);
          if(savedJob.checkpoint?.admitted_by==="dynamic_scheduler"&&options.autonomousAutoPublishEnabled!==true)return fail(res,403,"COORDINATOR_AUTONOMOUS_PUBLISH_HOLD",requestId);
          if(isContentWorkflow(savedJob.workflow_id))return fail(res,409,"CONTENT_PUBLICATION_NOT_ENABLED",requestId);
          if(input.require_server_native){
            if(!options.museNativeValidator||savedJob.checkpoint.quality_pipeline_version!==3)throw Error("COORDINATOR_NATIVE_PUBLICATION_POLICY_REQUIRED");
            const h=savedJob.checkpoint.hashes as Record<string,unknown>|undefined;
            if(!h||![h.media,h.subtitle,h.learning_content].every(v=>typeof v==="string"&&HASH.test(v)))throw Error("COORDINATOR_NATIVE_HASHES_REQUIRED");
            requireTrustedNative(jobId,hashCanonical({media:h.media,subtitle:h.subtitle,learning_content:h.learning_content}),options.museNativeValidator.manifestSha256);
          }
          const refs=db.prepare(`SELECT r.sha256,a.size_bytes,r.stage,r.artifact_type,r.dependency_hash FROM coordinator_artifact_refs r JOIN coordinator_artifacts a USING(sha256) WHERE r.job_id=?`).all(jobId) as Array<Record<string,any>>;
          const manifestHash=coordinatorPublicationManifestHash({job_id:savedJob.job_id,job_key:savedJob.job_key,title:savedJob.title,checkpoint:savedJob.checkpoint},refs);
          if(manifestHash!==input.manifest_hash)throw new Error("COORDINATOR_PUBLICATION_MANIFEST_MISMATCH");
          let quality=db.prepare("SELECT receipt_id FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND producer_worker_id=? AND fencing_token=? AND receipt_type='firebase_publication_quality' AND dependency_hash=? ORDER BY created_at_ms DESC LIMIT 1").get(jobId,savedJob.stage,worker.worker_id,input.fencing_token,manifestHash) as {receipt_id:string}|undefined;
          if(!quality)quality=deriveV3PublicationQualityReceipt(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},manifestHash);
          const target={...publicationTarget,material_id:originalMaterialId(savedJob.job_key)??`bbc_${bbcVideoId(savedJob.job_key)??savedJob.job_key}`};
          const result=preparePublication(db,jobId,{worker_id:worker.worker_id,fencing_token:input.fencing_token},{idempotency_key:input.idempotency_key,manifest_hash:manifestHash,target,quality_receipt_id:quality.receipt_id});
          return send(res,202,{...result,server_owned:true});
        }
      }
      return fail(res,404,"COORDINATOR_ROUTE_NOT_FOUND",requestId);
    }catch(error){
      const code=error instanceof Error?error.message:"COORDINATOR_INTERNAL_ERROR";
      const status=maintenanceHttpStatus(code)??(code.includes("NOT_FOUND")?404:code==="ORIGINAL_BUDGET_EXHAUSTED"||code.startsWith("SCHEDULER_")?409:code.includes("MAINTENANCE_DRAINING")?503:code.includes("AUTH")?401:code.includes("FORBIDDEN")?403:code.includes("CONFLICT")||code.includes("LEASE_LOST")||code.includes("ALREADY")||code.includes("EXISTS")||code.includes("IMMUTABLE")||code.includes("GATES_INCOMPLETE")||code.includes("STATE_INVALID")||code.includes("MAINTENANCE_NOT_DRAINED")||code.includes("MAINTENANCE_GENERATION_MISMATCH")?409:code.includes("TOO_LARGE")||code.includes("QUOTA_EXCEEDED")?413:code.includes("INVALID")||code.includes("REQUIRED")||code.includes("RANGE")||code.includes("LIMIT")||code.includes("MISMATCH")||code.includes("EXCEEDS")||code.includes("MUST_BE_FUTURE")?400:500);
      if(status===500)console.error(JSON.stringify({event:"coordinator_request_failed",request_id:requestId,error_code:code}));
      if(!res.headersSent && error instanceof InputValidationError)send(res,400,{error:{code,message:"coordinator input invalid",retryable:false,request_id:requestId,fields:error.fields}});
      else if(!res.headersSent)fail(res,status,code,requestId);
      else res.destroy();
    }
  });
  let databaseClosed=false;
  const recoveryScan=()=>{try{scanStaleMaintenance(db);}catch{console.error(JSON.stringify({event:"maintenance_recovery_scan_failed"}));}};
  recoveryScan();
  const maintenanceTimer=setInterval(recoveryScan,15_000);maintenanceTimer.unref();
  const autonomousTimerMs=options.autonomousTimerIntervalMs??15_000;
  const autonomousTimer=autonomousTimerMs>0?setInterval(()=>{try{tickDynamicSchedules(db);}catch{console.error(JSON.stringify({event:"autonomous_schedule_tick_failed"}));}},Math.max(50,autonomousTimerMs)):null;
  autonomousTimer?.unref();
  server.on("close",()=>{clearInterval(maintenanceTimer);if(autonomousTimer)clearInterval(autonomousTimer);nativeStopping=true;if(!databaseClosed){databaseClosed=true;db.close();}});
  return server;
}
