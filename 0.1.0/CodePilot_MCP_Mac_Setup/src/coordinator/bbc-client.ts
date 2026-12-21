import { isYoutubeDiscoveryInRange, youtubeDateBounds, type YoutubeDateRange, YOUTUBE_CHANNELS, isRecentBbcDiscovery, youtubeDiscoveryDays, type YoutubeChannel } from "./bbc-retention.js";
import { bbcVideoId } from "./job-key.js";
import type {DiscoveryRegistry,DiscoveryCandidate,previewDiscovery} from "./discovery-registry.js";
import {youtubeCandidateAllowed,type ProductionYoutubeChannel} from "./youtube-admission.js";
import { validateAgentSlot, type WorkerPoolSnapshot } from "./worker-pool.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, realpathSync, lstatSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const WORKFLOW_ID = "bbc-pipeline-v1";
const WORKFLOW_VERSION = "1.0.0";
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
const STAGES = [
  "DISCOVERY", "DOWNLOAD", "CLASSIFICATION", "TRANSCRIPTION", "SUBTITLE_GENERATION", "SUBTITLE_REVIEW",
  "LEARNING_CONTENT_GENERATION", "CONTENT_VALIDATION", "NATIVE_VALIDATION", "LOCAL_PUBLICATION", "FIREBASE_SYNCHRONIZATION", "FINAL_VERIFICATION",
];
const DEFAULT_CAPABILITIES = ["bbc.pipeline"];
export function resolveBbcArtifactRoot(env:NodeJS.ProcessEnv=process.env,cwd=process.cwd()):string{
  return resolve(env.BBC_WORKFLOW_ARTIFACT_DIRECTORY??join(cwd,".bbc-workflow-artifacts"));
}
function normalize(value:unknown):unknown{return Array.isArray(value)?value.map(normalize):value&&typeof value==="object"?Object.fromEntries(Object.keys(value as object).sort().map(key=>[key,normalize((value as Record<string,unknown>)[key])])):value;}
export function hashCanonical(value:unknown):string{return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");}
export function videoJobKeyCandidates(videoId:string):string[]{
  const id=bbcVideoId(videoId);
  return id?(videoId===id?[id,`bbc-${id}`]:[videoId,id]):[videoId];
}
export function coordinatorJobMatchesVideo(jobKey:string,videoId:string):boolean{return videoJobKeyCandidates(videoId).includes(jobKey);}

export type RemoteConfig = { baseUrl: string; workerId: string; token: string; timeoutMs: number; agentSlot?:number };
export function remoteConfig(env: NodeJS.ProcessEnv = process.env): RemoteConfig | null {
  const base = env.BBC_WORKFLOW_COORDINATOR_URL?.trim();
  if (!base) {
    if (env.BBC_WORKFLOW_MODE === "legacy" && env.BBC_WORKFLOW_REQUIRE_COORDINATOR !== "1") return null;
    throw new Error("BBC_COORDINATOR_CONFIGURATION_REQUIRED");
  }
  const workerId = env.BBC_WORKFLOW_WORKER_ID?.trim(), token = env.BBC_WORKFLOW_WORKER_TOKEN?.trim();
  if (!workerId || !token) throw new Error("BBC_COORDINATOR_WORKER_CREDENTIALS_REQUIRED");
  const url = new URL(base);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("BBC_COORDINATOR_HTTPS_REQUIRED");
  if (url.username || url.password || url.search || url.hash) throw new Error("BBC_COORDINATOR_URL_INVALID");
  return { baseUrl: url.toString().replace(/\/$/, ""), workerId, token, timeoutMs: 20_000 };
}

export async function coordinatorRequest<T>(config: RemoteConfig, path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}/api/v1${path}`, {
      ...init, redirect: "error", signal: controller.signal,
      headers: { "x-maintenance-protocol":"2", authorization: `Bearer ${config.token}`, ...(config.agentSlot!==undefined?{"x-bbc-agent-slot":String(config.agentSlot)}:{}), accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers as Record<string,string> | undefined) },
    });
    const body = await response.text();
    if (!response.ok) {
      let code = `HTTP_${response.status}`; let fields = "";
      try { const error = (JSON.parse(body) as {error?:{code?:string;fields?:Array<{path:string;code:string}>}}).error; code = error?.code ?? code; if(Array.isArray(error?.fields)) fields = error.fields.slice(0,30).map(x=>x.path+":"+x.code).filter(x=>/^[A-Za-z0-9_.?:-]{1,200}$/.test(x)).join(","); } catch {}
      throw new Error(`BBC_COORDINATOR_${code}${fields?" ["+fields+"]":""}`);
    }
    return (body ? JSON.parse(body) : {}) as T;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("BBC_COORDINATOR_")) throw error;
    throw new Error("BBC_COORDINATOR_UNAVAILABLE");
  } finally { clearTimeout(timer); }
}

type MetadataEntry={id:string;title:string;source_url:string;published_at?:string;source_channel_id:string;live_status?:string};
type MetadataPage={entries:MetadataEntry[];raw_count:number};
export async function fetchYoutubeChannelMetadata(channel:YoutubeChannel,limit=20,start=1){
  return metadata(channel,limit,start);
}

async function metadata(channel:YoutubeChannel,limit: number,start=1): Promise<MetadataPage> {
  let payload: {channel_id?:string;entries?:Array<{id?:string;title?:string;timestamp?:number|null;live_status?:string;channel_id?:string}>};
  try {
    const env={...process.env};for(const k of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(k))delete env[k];
    const {stdout:output} = await promisify(execFile)(process.env.YT_DLP_PATH ?? "yt-dlp", ["--flat-playlist","--extractor-args","youtubetab:approximate_date","--dump-single-json","--playlist-start",String(start),"--playlist-end",String(start+limit-1),"--no-warnings",`https://www.youtube.com/channel/${channel.id}/videos`],
      {env,encoding:"utf8",timeout:120_000,maxBuffer:32*1024*1024,windowsHide:true});
    payload = JSON.parse(output);
  } catch { throw new Error("BBC_DISCOVERY_SOURCE_UNAVAILABLE"); }
  if(payload.channel_id!==channel.id)throw new Error("BBC_DISCOVERY_CHANNEL_MISMATCH");
  const rawEntries=payload.entries??[];
  const entries=rawEntries.filter((x):x is typeof x&{id:string}=>/^[A-Za-z0-9_-]{11}$/.test(x.id??"")&&(!x.channel_id||x.channel_id===channel.id)).map(x=>({
    id:x.id,title:(x.title?.trim()||`${channel.name} ${x.id}`).slice(0,500),source_url:`https://www.youtube.com/watch?v=${x.id}`,
    source_channel_id:channel.id,...(x.live_status?{live_status:x.live_status}:{}),...(x.timestamp?{published_at:new Date(x.timestamp*1000).toISOString()}:{}),
  }));
  return {entries,raw_count:rawEntries.length};
}

/** Explicit metadata-only exploration. No discovery sweep, enqueue, media download or paid call. */
export async function previewYoutubeSourcesRemote(config:RemoteConfig,options:{limit?:number;perChannel?:number;sourceIds?:string[];todayOnly?:boolean;sourceOffset?:number}={},readMetadata:(channel:YoutubeChannel,limit:number,start?:number)=>MetadataPage|Promise<MetadataPage>=metadata){
 const route="/workflows/bbc-pipeline-v1/source-discovery";
 const registry=await coordinatorRequest<DiscoveryRegistry>(config,route);
 const limit=options.limit??10,perChannel=options.perChannel??5;
 if(!Number.isInteger(limit)||limit<1||limit>50||!Number.isInteger(perChannel)||perChannel<1||perChannel>5)throw Error("DISCOVERY_PREVIEW_LIMIT_INVALID");
 const requested=options.sourceIds;
 if(requested&&(!requested.length||requested.length>12||new Set(requested).size!==requested.length||requested.some(id=>!registry.sources.some(s=>s.sourceId===id&&s.adapter==="youtube"&&s.enabled))))throw Error("DISCOVERY_SOURCE_INVALID");
 const all=registry.sources.filter(s=>s.adapter==="youtube"&&s.enabled&&(!requested||requested.includes(s.sourceId)));
 const offset=options.sourceOffset??0;
 if(!Number.isInteger(offset)||offset<0||offset>all.length||requested&&offset!==0)throw Error("DISCOVERY_PREVIEW_OFFSET_INVALID");
 const sources=all.slice(offset,offset+12);
 const candidates:DiscoveryCandidate[]=[],sourceResults:Array<{sourceId:string;listed:number;status:string}>=[];
 for(const s of sources){
  if(s.adapter!=="youtube")continue;
  if(candidates.length>=500)break;
  try{
   const page=await readMetadata({id:s.channelId,name:s.name,handle:s.handle,enabled:true},perChannel,1);
   const entries=page.entries.filter(x=>x.source_channel_id===s.channelId).slice(0,Math.min(perChannel,500-candidates.length));
   for(const x of entries)candidates.push({sourceId:s.sourceId,externalId:x.id,title:x.title,publishedAt:x.published_at??null,liveStatus:x.live_status==="is_live"||x.live_status==="is_upcoming"||x.live_status==="post_live"||x.live_status==="was_live"?x.live_status:"none",captionHint:"unknown"});
   sourceResults.push({sourceId:s.sourceId,listed:entries.length,status:"OK"});
  }catch{sourceResults.push({sourceId:s.sourceId,listed:0,status:"UNAVAILABLE"});}
 }
 const result=await coordinatorRequest<ReturnType<typeof previewDiscovery>>(config,route,{method:"POST",body:JSON.stringify({revision:registry.revision,limit,candidates,todayOnly:options.todayOnly??false})});
 return {...result,sourceResults,unscannedSourceCount:all.length-sourceResults.length,nextSourceOffset:offset+sources.length<all.length?offset+sources.length:null};
}
export async function beginDiscoverySweep(config:RemoteConfig){
  return coordinatorRequest<{acquired:boolean;reason?:string;phase:string;sweep_id?:string;lease_until_ms?:number;active_pending_or_retryable?:number;active_running?:number;discovery_policy?:{version:number;retention_days:number;date_range_version?:number};production_channels?:ProductionYoutubeChannel[]}>(config,"/workflows/bbc-pipeline-v1/discovery-sweeps",{
    method:"POST",headers:{"idempotency-key":`bbc-discovery-begin-${randomUUID()}`},body:JSON.stringify({}),
  });
}
export async function renewDiscoverySweep(config:RemoteConfig,sweepId:string){
  return coordinatorRequest<{sweep_id:string;lease_until_ms:number}>(config,`/workflows/bbc-pipeline-v1/discovery-sweeps/${encodeURIComponent(sweepId)}/renew`,{
    method:"POST",headers:{"idempotency-key":`bbc-discovery-renew-${randomUUID()}`},body:JSON.stringify({}),
  });
}
export async function finishDiscoverySweep(config:RemoteConfig,sweepId:string,scanComplete:boolean){
  return coordinatorRequest<{phase:string;active_pending_or_retryable:number;active_running:number;created_count:number;scan_complete:boolean}>(config,`/workflows/bbc-pipeline-v1/discovery-sweeps/${encodeURIComponent(sweepId)}/finish`,{
    method:"POST",headers:{"idempotency-key":`bbc-discovery-finish-${randomUUID()}`},body:JSON.stringify({scan_complete:scanComplete,policy_version:1}),
  });
}

export type RemoteDiscoveryResult={listed:number;raw_count:number;ignored_entry_count:number;created_or_known:number;newly_created_count:number;new_video_ids:string[];scanned_video_ids:string[];scan_complete:boolean;source:string;authority:string;phase:string;reason?:string;date_range?:YoutubeDateRange;target_scan_complete?:boolean;channels?:Array<{channel_id:string;raw_count:number;scan_complete:boolean;error?:string}>};
export async function discoverRemote(config:RemoteConfig,limit:number,readMetadata:(channel:YoutubeChannel,limit:number,start?:number)=>MetadataPage|Promise<MetadataPage>=metadata,sourceChannelId?:string,dateRange?:YoutubeDateRange):Promise<RemoteDiscoveryResult> {
  if(!Number.isInteger(limit)||limit<1||limit>200)throw new Error("BBC_DISCOVERY_LIMIT_INVALID");
  if(sourceChannelId&&!/^UC[A-Za-z0-9_-]{22}$/.test(sourceChannelId))throw Error("BBC_SOURCE_CHANNEL_INVALID");
  if(dateRange)youtubeDateBounds(dateRange,Date.now());
  const sweep=await beginDiscoverySweep(config);
  if(!sweep.acquired||!sweep.sweep_id)return {listed:0,raw_count:0,ignored_entry_count:0,created_or_known:0,newly_created_count:0,new_video_ids:[],scanned_video_ids:[],scan_complete:false,source:"discovery sweep not acquired",authority:"vps-coordinator",phase:sweep.phase,reason:sweep.reason??"DISCOVERY_SWEEP_UNAVAILABLE"};
  const sweepId=sweep.sweep_id,videoIds:string[]=[],newVideoIds:string[]=[];
  let listedCount=0,rawCount=0,knownCount=0,ignoredCount=0,scanComplete=false,phase=sweep.phase;
  let channels:NonNullable<RemoteDiscoveryResult["channels"]>=[];
  try{
    if(sweep.discovery_policy?.version!==1)throw Error("YOUTUBE_COORDINATOR_POLICY_UPDATE_REQUIRED");
    if(dateRange&&sweep.discovery_policy.date_range_version!==1)throw Error("YOUTUBE_COORDINATOR_DATE_RANGE_UPDATE_REQUIRED");
    const days=youtubeDiscoveryDays(sweep.discovery_policy.retention_days);
    const now=Date.now();
    // Round-robin pages prevent a prolific source from delaying the other sources.
    const productionChannels=sweep.production_channels??YOUTUBE_CHANNELS;
    if(sourceChannelId&&!productionChannels.some(c=>c.enabled&&c.id===sourceChannelId))throw Error("BBC_SOURCE_CHANNEL_INVALID");
    const states=productionChannels.filter(x=>x.enabled&&(!sourceChannelId||x.id===sourceChannelId)).map(channel=>({channel,start:1,raw:0,done:false,complete:false,error:undefined as string|undefined}));
    while(states.some(x=>!x.done)){
      for(const state of states){
        if(state.done)continue;
        await renewDiscoverySweep(config,sweepId);
        let page:MetadataPage;
        try{page=await readMetadata(state.channel,limit,state.start);}
        catch{state.done=true;state.error="BBC_DISCOVERY_SOURCE_UNAVAILABLE";continue;}
        const listed=page.entries.filter(x=>youtubeCandidateAllowed(state.channel,x,x.id,now,days,dateRange));
        const cutoff=dateRange?youtubeDateBounds(dateRange,now).from:now-days*86400000;
        const oldBoundary=page.entries.length===page.raw_count&&page.raw_count>0&&page.entries.every(x=>x.published_at&&Date.parse(x.published_at)<cutoff-86400000);
        state.raw+=page.raw_count;rawCount+=page.raw_count;ignoredCount+=page.raw_count-listed.length;
        if(listed.length){
          const requestId=`bbc-discover-${sweepId}-${state.channel.id}-${state.start}-${createHash("sha256").update(JSON.stringify(listed)).digest("hex").slice(0,24)}`;
          const result=await coordinatorRequest<{jobs:Array<Record<string,unknown>>;newly_created_job_keys:string[]}>(config,`/workflows/${WORKFLOW_ID}/jobs`,{
            method:"POST",headers:{"idempotency-key":requestId},body:JSON.stringify({discovery_sweep_id:sweepId,...(dateRange?{discovery_date_range:dateRange}:{}),jobs:listed.map(x=>({job_key:x.id,title:x.title,stage:"DISCOVERY",max_attempts:4,...(dateRange?{priority:10}:{}),checkpoint:{source_url:x.source_url,source_channel_id:x.source_channel_id,source_channel_name:state.channel.name,published_at:x.published_at,published_at_precision:"estimated",...(x.live_status?{live_status:x.live_status}:{})}}))}),
          });
          listedCount+=listed.length;knownCount+=result.jobs.length;videoIds.push(...listed.map(x=>x.id));
          newVideoIds.push(...(result.newly_created_job_keys??[]));
        }
        if(page.raw_count===0||(!("policy" in state.channel)&&oldBoundary&&state.raw>=100)){state.done=true;state.complete=true;}
        else if(page.raw_count<limit||state.raw>=500){state.done=true;}
        else state.start+=page.raw_count;
      }
    }
    scanComplete=!dateRange&&!sourceChannelId&&states.length>0&&states.every(x=>x.complete);
    channels=states.map(x=>({channel_id:x.channel.id,raw_count:x.raw,scan_complete:x.complete,...(x.error?{error:x.error}:{})}));
  }finally{
    const finished=await finishDiscoverySweep(config,sweepId,scanComplete);phase=finished.phase;
  }
  return {listed:listedCount,raw_count:rawCount,ignored_entry_count:ignoredCount,created_or_known:knownCount,newly_created_count:newVideoIds.length,new_video_ids:newVideoIds,scanned_video_ids:videoIds,
    scan_complete:scanComplete,source:"yt-dlp multi-channel newest-first metadata; Coordinator rolling date policy; no media downloaded",authority:"vps-coordinator",phase,channels,...(dateRange?{date_range:dateRange,target_scan_complete:channels.length>0&&channels.every(x=>x.scan_complete)}:{})};
}

async function requireRemotePool(config:RemoteConfig) {
  if(config.agentSlot===undefined)return;
  validateAgentSlot(config.agentSlot);
  const page=await listRemote(config,1);
  if(page.worker_pool?.version!==1||config.agentSlot>page.worker_pool.max_concurrent_jobs)
    throw Error("BBC_COORDINATOR_WORKER_POOL_UPDATE_REQUIRED");
}
function verifyClaimSlot(config:RemoteConfig,job:Record<string,unknown>|null) {
  if(config.agentSlot!==undefined&&job&&job.agent_slot!==config.agentSlot)throw Error("BBC_COORDINATOR_AGENT_SLOT_MISMATCH");
}

export async function runRemote(config:RemoteConfig,limit:number,requestedJobKey?:string,discover=discoverRemote,allowDiscovery=true,sourceChannelId?:string,requestId?:string) {
  await requireRemotePool(config);
  if(sourceChannelId){
    if(!/^UC[A-Za-z0-9_-]{22}$/.test(sourceChannelId))throw Error("BBC_SOURCE_CHANNEL_INVALID");
    if((await listRemote(config,1)).youtube_pipeline_version!==1)throw Error("YOUTUBE_COORDINATOR_UPDATE_REQUIRED");
  }
  const request=requestId??`claim-${crypto.randomUUID()}`;
  const claim=async(jobKey:string|undefined,phase:"initial"|"after-discovery")=>coordinatorRequest<{job:Record<string,unknown>|null}>(config,`/workflows/${WORKFLOW_ID}/jobs/claim`,{
    method:"POST",headers:{"idempotency-key":`claim-${config.workerId}-${request}-${jobKey??"any"}-${phase}`},body:JSON.stringify({lease_ms:300_000,source_admission_protocol:1,...(config.agentSlot!==undefined?{agent_slot:config.agentSlot}:{}),...(jobKey?{job_key:jobKey}:{}),...(sourceChannelId?{source_channel_id:sourceChannelId}:{})}),
  });
  let result:{job:Record<string,unknown>|null}={job:null};
  let discovery:RemoteDiscoveryResult={listed:0,raw_count:0,ignored_entry_count:0,created_or_known:0,newly_created_count:0,new_video_ids:[],scanned_video_ids:[],scan_complete:false,source:"existing Coordinator jobs first; discovery skipped",authority:"vps-coordinator",phase:"unknown"};
  if(requestedJobKey){
    for(const key of videoJobKeyCandidates(requestedJobKey)){result=await claim(key,"initial");if(result.job)break;}
  }else{
    result=await claim(undefined,"initial");
    if(!result.job&&allowDiscovery){
      const page=await listRemote(config,1);
      if(!page.worker_pool||page.worker_pool.active_count===0){
        discovery=await discover(config,limit,undefined,sourceChannelId);
        result=await claim(undefined,"after-discovery");
      }
    }
  }
  verifyClaimSlot(config,result.job);
  if(sourceChannelId&&result.job&&(result.job.checkpoint as Record<string,unknown>|undefined)?.source_channel_id!==sourceChannelId)throw Error("BBC_SOURCE_CHANNEL_MISMATCH");
  return {discovery,worker_id:config.workerId,agent_slot:config.agentSlot??1,claimed:result.job,lease_ms:300_000,central_authority:true,capability_detection_required:true};
}

export async function listCategoriesRemote(config:RemoteConfig){
  return coordinatorRequest<{root:string;categories:string[];taxonomy_hash:string;aliases:Record<string,string>}>(config,"/workflows/bbc-pipeline-v1/categories");
}
export async function listRemote(config:RemoteConfig,limit:number,offset=0) {
  const pageSize=Math.max(1,Math.min(limit,500));
  if(!Number.isSafeInteger(offset)||offset<0)throw Error("BBC_COORDINATOR_OFFSET_INVALID");
  const result=await coordinatorRequest<{jobs:Array<Record<string,unknown>>;next_offset?:number|null;
    summary?:{total_count:number;matching_count:number;status_counts:Record<string,number>;pending_or_retryable:number;not_completed_or_cancelled_count:number};
    worker_pool?:WorkerPoolSnapshot;maintenance_control?:{maintenance_protocol:number;global:{admission:string};workers:Array<{device_id:string;effective_admission:string}>};coordinator_maintenance?:{enabled:boolean;generation:string};bbc_batch?:Record<string,unknown>;discovery_policy?:{version:number;retention_days:number;date_range_version?:number};production_channels?:ProductionYoutubeChannel[];youtube_pipeline_version?:number;source_counts?:Array<{channel_id:string|null;status:string;count:number}>}>(config,`/workflows/${WORKFLOW_ID}/jobs?limit=${pageSize}&offset=${offset}`);
  return {jobs:result.jobs,offset,limit:pageSize,next_offset:result.next_offset!==undefined?result.next_offset:result.jobs.length===pageSize?offset+pageSize:null,
    summary:result.summary??null,summary_authority:result.summary?"coordinator-snapshot":"unavailable",
    worker_pool:result.worker_pool??null,maintenance_control:result.maintenance_control??null,coordinator_maintenance:result.coordinator_maintenance??null,bbc_batch:result.bbc_batch??null,discovery_policy:result.discovery_policy??null,youtube_pipeline_version:result.youtube_pipeline_version??null,source_counts:result.source_counts??null,channels:result.production_channels??YOUTUBE_CHANNELS,authority:"vps-coordinator"};
}
export async function getRemoteJob(config:RemoteConfig,jobId:string,fencingToken:number) {
  return coordinatorRequest<{job:Record<string,unknown>;publication_limits?:{artifact_bytes:number;media_bytes:number;small_bytes:number;title_chars:number;publisher_configured:boolean}}>(config,`/jobs/${encodeURIComponent(jobId)}`,{headers:{"x-fencing-token":String(fencingToken)}});
}
export async function listQualityReceiptsRemote(config:RemoteConfig,jobId:string,fencingToken:number) {
  return coordinatorRequest<{receipts:Array<Record<string,unknown>>}>(config,`/jobs/${encodeURIComponent(jobId)}/quality-receipts`,{headers:{"x-fencing-token":String(fencingToken)}});
}
export async function claimRemote(config:RemoteConfig,jobKey:string,requestId?:string) {
  await requireRemotePool(config);
  const result=await coordinatorRequest<{job:Record<string,unknown>|null}>(config,`/workflows/bbc-pipeline-v1/jobs/claim`,{method:"POST",headers:{"idempotency-key":`resume-${config.workerId}-${requestId??crypto.randomUUID()}-${jobKey}`},body:JSON.stringify({lease_ms:300_000,source_admission_protocol:1,job_key:jobKey,...(config.agentSlot!==undefined?{agent_slot:config.agentSlot}:{})})});
  verifyClaimSlot(config,result.job);return result;
}

export async function claimRecoveryRemote(config:RemoteConfig,jobId:string,expectedStatus:"REVIEW_REQUIRED"|"FAILED"|"BLOCKED",requestId?:string) {
  await requireRemotePool(config);
  const result=await coordinatorRequest<{job:Record<string,unknown>|null}>(config,`/jobs/${encodeURIComponent(jobId)}/recovery-claim`,{method:"POST",headers:{"idempotency-key":`recovery-${config.workerId}-${requestId??randomUUID()}`},body:JSON.stringify({expected_status:expectedStatus,lease_ms:300_000,source_admission_protocol:1,...(config.agentSlot!==undefined?{agent_slot:config.agentSlot}:{})})});
  verifyClaimSlot(config,result.job);return {...result,claimed:result.job,agent_slot:config.agentSlot??1};
}
export async function recoverRemote(config:RemoteConfig) {
  const result=await coordinatorRequest<{jobs:Array<Record<string,unknown>>}>(config,`/workflows/${WORKFLOW_ID}/jobs?status=RUNNING&limit=500`);
  return {server_managed_expiration:true,currently_leased:result.jobs.length,note:"Expired leases are recovered atomically during claim using coordinator server time."};
}

export async function renewRemote(config:RemoteConfig,jobId:string,fencingToken:number,leaseMs?:number) {
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/lease/renew`,{method:"POST",body:JSON.stringify({fencing_token:fencingToken,...(leaseMs===undefined?{}:{lease_ms:leaseMs})})});
}

const retryableLeaseError=(error:unknown)=>error instanceof Error&&/^BBC_COORDINATOR_(UNAVAILABLE|HTTP_(408|429|5\d\d))/.test(error.message);
async function renewRemoteWithRetry(config:RemoteConfig,jobId:string,fencingToken:number,leaseMs?:number){
  for(let attempt=0;;attempt++){
    try{return await renewRemote(config,jobId,fencingToken,leaseMs);}
    catch(error){if(!retryableLeaseError(error)||attempt>=3)throw error;await new Promise(resolve=>setTimeout(resolve,250*2**attempt));}
  }
}
export function startLeaseHeartbeat(config:RemoteConfig,jobId:string,fencingToken:number,intervalMs=45_000){
  const controller=new AbortController();let renewal:Promise<unknown>|undefined,heartbeatError:unknown,stopped=false;
  const check=async()=>{
    if(renewal)await renewal;
    if(heartbeatError)throw new Error("BBC_COORDINATOR_LEASE_MAINTENANCE_FAILED",{cause:heartbeatError});
    await renewRemoteWithRetry(config,jobId,fencingToken);
  };
  const beat=()=>{
    if(stopped||renewal||heartbeatError)return;
    renewal=renewRemoteWithRetry(config,jobId,fencingToken).catch(error=>{heartbeatError=error;controller.abort(error);}).finally(()=>{renewal=undefined;});
  };
  const timer=setInterval(beat,intervalMs);
  return {signal:controller.signal,check,async stop(){stopped=true;clearInterval(timer);if(renewal)await renewal;}};
}
export async function releaseRemote(config:RemoteConfig,jobId:string,fencingToken:number) {
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/lease/release`,{method:"POST",body:JSON.stringify({fencing_token:fencingToken})});
}
export async function checkpointRemote(config:RemoteConfig,jobId:string,fencingToken:number,input:{stage:string;status:string;patch?:Record<string,unknown>;checkpoint?:Record<string,unknown>}) {
  // Partial translation progress must be portable before the lease can be released.
  // Historical checkpoints without this new field remain readable.
  const partial=input.checkpoint?.subtitle_generation_partial;
  if(partial!==undefined){
    if(!partial||typeof partial!=="object"||Array.isArray(partial)||input.stage!=="SUBTITLE_GENERATION")throw Error("BBC_COORDINATOR_PARTIAL_SUBTITLE_INVALID");
    const draft=partial as Record<string,unknown>,sha=draft.sha256,dependency=draft.asr_candidate_sha256;
    if(draft.status!=="INCOMPLETE"||typeof sha!=="string"||!/^[a-f0-9]{64}$/.test(sha)||typeof dependency!=="string"||!/^[a-f0-9]{64}$/.test(dependency))throw Error("BBC_COORDINATOR_PARTIAL_SUBTITLE_INVALID");
    const registered=async()=> (await listArtifactsRemote(config,jobId,fencingToken)).artifacts.some(a=>a.sha256===sha&&a.artifact_type==="bilingual_srt_partial"&&a.stage==="SUBTITLE_GENERATION"&&a.dependency_hash===dependency);
    if(!await registered()){
      if(typeof draft.local_cache_path!=="string"||!draft.local_cache_path)throw Error("BBC_COORDINATOR_PARTIAL_SUBTITLE_ARTIFACT_REQUIRED");
      await uploadArtifactRemote(config,{jobId,fencingToken,filePath:draft.local_cache_path,artifactType:"bilingual_srt_partial",schemaVersion:"bbc-bilingual-srt-draft-v1",dependencyHash:dependency,expectedSha256:sha});
      if(!await registered())throw Error("BBC_COORDINATOR_PARTIAL_SUBTITLE_ARTIFACT_REQUIRED");
    }
    const {local_cache_path:_,...portable}=draft;
    input={...input,checkpoint:{...input.checkpoint,subtitle_generation_partial:{...portable,artifact_type:"bilingual_srt_partial"}}};
  }
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/checkpoint`,{method:"PUT",body:JSON.stringify({fencing_token:fencingToken,...input})});
}
export async function workerAuthorizationRemote(config:RemoteConfig) {
  const own=await coordinatorRequest<{worker_id:string;capabilities:string[];tool_capabilities?:string[]}>(config,`/workers/${encodeURIComponent(config.workerId)}`);
  if(own.worker_id!==config.workerId||!Array.isArray(own.capabilities))throw Error("BBC_COORDINATOR_WORKER_AUTHORIZATION_INVALID");
  return {worker_id:own.worker_id,capabilities:own.capabilities,tool_capabilities:own.tool_capabilities??[],workflow_authorized:own.capabilities.includes("bbc.pipeline"),authority:"vps-coordinator"};
}
export async function capabilityRemote(config:RemoteConfig,capabilities:string[]) {
  await coordinatorRequest(config,`/workers/${encodeURIComponent(config.workerId)}/capabilities`,{method:"PUT",body:JSON.stringify({capabilities})});
  return workerAuthorizationRemote(config);
}

export async function listArtifactsRemote(config:RemoteConfig,jobId:string,fencingToken:number) {
  return coordinatorRequest<{artifacts:Array<Record<string,unknown>>;manifest_hash?:string}>(config,`/jobs/${encodeURIComponent(jobId)}/artifacts`,{headers:{"x-fencing-token":String(fencingToken)}});
}
export async function uploadArtifactRemote(config:RemoteConfig,input:{jobId:string;fencingToken:number;filePath:string;artifactType:string;schemaVersion?:string;validatorVersion?:string;dependencyHash?:string;expectedSha256?:string}) {
  const root=resolveBbcArtifactRoot();mkdirSync(root,{recursive:true,mode:0o700});
  const target=resolve(input.filePath);if(!isAbsolute(input.filePath)||target===root||!target.startsWith(`${root}${sep}`))throw new Error("BBC_COORDINATOR_ARTIFACT_PATH_OUTSIDE_CACHE");
  const realRoot=realpathSync(root),realTarget=realpathSync(target),rel=relative(realRoot,realTarget),stat=lstatSync(realTarget);
  if(!rel||rel===".."||rel.startsWith(`..${sep}`)||!stat.isFile()||stat.isSymbolicLink()||stat.size>MAX_ARTIFACT_BYTES)throw new Error("BBC_COORDINATOR_ARTIFACT_FILE_INVALID");
  const hash=createHash("sha256");let size=0;
  for await(const chunk of createReadStream(realTarget)){size+=chunk.length;if(size>MAX_ARTIFACT_BYTES)throw new Error("BBC_COORDINATOR_ARTIFACT_FILE_INVALID");hash.update(chunk);}
  if(size!==stat.size)throw new Error("BBC_COORDINATOR_ARTIFACT_FILE_CHANGED");
  const sha256=hash.digest("hex");
  if(input.expectedSha256!==undefined&&input.expectedSha256!==sha256)throw Error("BBC_COORDINATOR_ARTIFACT_HASH_MISMATCH");
  const response=await fetch(`${config.baseUrl}/api/v1/jobs/${encodeURIComponent(input.jobId)}/artifacts/${sha256}/content`,{method:"PUT",headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${config.token}`,...(config.agentSlot!==undefined?{"x-bbc-agent-slot":String(config.agentSlot)}:{}),"x-fencing-token":String(input.fencingToken),"content-type":"application/octet-stream","content-length":String(size)},body:Readable.toWeb(createReadStream(realTarget)),duplex:"half",signal:AbortSignal.timeout(300_000),redirect:"error"} as RequestInit);
  if(!response.ok)throw new Error(`BBC_COORDINATOR_ARTIFACT_UPLOAD_${response.status}`);
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(input.jobId)}/artifacts`,{method:"POST",body:JSON.stringify({fencing_token:input.fencingToken,sha256,size_bytes:size,artifact_type:input.artifactType,...(input.schemaVersion?{schema_version:input.schemaVersion}:{}),...(input.validatorVersion?{validator_version:input.validatorVersion}:{}),...(input.dependencyHash?{dependency_hash:input.dependencyHash}:{})})});
}
export async function downloadArtifactRemote(config:RemoteConfig,jobId:string,fencingToken:number,sha256:string) {
  if(!/^[a-f0-9]{64}$/.test(sha256))throw new Error("BBC_COORDINATOR_ARTIFACT_HASH_INVALID");
  const root=resolveBbcArtifactRoot(),folder=join(root,sha256.slice(0,2)),target=join(folder,sha256);
  mkdirSync(folder,{recursive:true,mode:0o700});
  const response=await fetch(`${config.baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}/artifacts/${sha256}/content`,{headers:{"x-maintenance-protocol":"2",authorization:`Bearer ${config.token}`,...(config.agentSlot!==undefined?{"x-bbc-agent-slot":String(config.agentSlot)}:{}),"x-fencing-token":String(fencingToken)}});
  if(!response.ok)throw new Error(`BBC_COORDINATOR_ARTIFACT_DOWNLOAD_${response.status}`);
  if(!response.body)throw new Error("BBC_COORDINATOR_ARTIFACT_DOWNLOAD_BODY_MISSING");
  const temporary=`${target}.${process.pid}.tmp`,hash=createHash("sha256");let size=0;
  const validate=new Transform({transform(chunk:Buffer,encoding,callback){size+=chunk.length;if(size>MAX_ARTIFACT_BYTES){callback(new Error("BBC_COORDINATOR_ARTIFACT_DOWNLOAD_TOO_LARGE"));return;}hash.update(chunk);callback(null,chunk);}});
  try {
    await pipeline(Readable.from(response.body as unknown as AsyncIterable<Uint8Array>),validate,createWriteStream(temporary,{flags:"wx",mode:0o600}));
    if(hash.digest("hex")!==sha256)throw new Error("BBC_COORDINATOR_ARTIFACT_DOWNLOAD_HASH_MISMATCH");
    renameSync(temporary,target);
  } catch(error) {
    try{unlinkSync(temporary);}catch{/* No partial file to remove. */}
    throw error;
  }
  return {sha256,size_bytes:size,local_cache_path:target};
}
export async function submitReceiptRemote(config:RemoteConfig,jobId:string,fencingToken:number,input:{receiptType:string;receiptSha256:string;dependencyHash:string;validatorVersion:string;payload:Record<string,unknown>}) {
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/quality-receipts`,{method:"POST",body:JSON.stringify({fencing_token:fencingToken,receipt_type:input.receiptType,receipt_sha256:input.receiptSha256,dependency_hash:input.dependencyHash,validator_version:input.validatorVersion,payload:input.payload})});
}
export async function preparePublicationRemote(config:RemoteConfig,jobId:string,fencingToken:number,idempotencyKey:string,manifestHash:string) {
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/publications/prepare`,{method:"POST",headers:{"idempotency-key":idempotencyKey},body:JSON.stringify({fencing_token:fencingToken,idempotency_key:idempotencyKey,manifest_hash:manifestHash})});
}
export async function publicationStatusRemote(config:RemoteConfig,jobId:string,publicationId:string) {
  return coordinatorRequest(config,`/jobs/${encodeURIComponent(jobId)}/publications/${encodeURIComponent(publicationId)}`);
}
export const BBC_COORDINATOR_WORKFLOW = {
  workflow_id:WORKFLOW_ID,version:WORKFLOW_VERSION,
  stages:STAGES.map(id=>({id,
    ...(id==="DOWNLOAD"?{completion_receipts:["media_validation"]}:{}),
    ...(id==="TRANSCRIPTION"?{completion_artifacts:["asr_candidate"],completion_receipts:["asr_review"]}:{}),
    ...(id==="NATIVE_VALIDATION"?{completion_receipts:["native_validation"]}:{}),
    ...(id==="LOCAL_PUBLICATION"?{completion_receipts:["local_publication"]}:{}),
    ...(id==="FIREBASE_SYNCHRONIZATION"?{completion_receipts:["firebase_readback"]}:{}),
    ...(id==="SUBTITLE_GENERATION"?{completion_artifacts:["bilingual_srt_candidate"],completion_receipts:["translation_review"]}:{}),
    ...(id==="SUBTITLE_REVIEW"?{completion_artifacts:["bilingual_srt"],completion_receipts:["subtitle_review"]}:{}),
    ...(id==="LEARNING_CONTENT_GENERATION"?{completion_artifacts:["learning_content_candidate"],completion_receipts:["learning_review"]}:{}),
    ...(id==="CONTENT_VALIDATION"?{completion_artifacts:["learning_content"],completion_receipts:["content_validation"]}:{}),
    ...(id==="FINAL_VERIFICATION"?{completion_receipts:["final_verification"]}:{}),
  })),
};

export const BBC_COORDINATOR_DEFAULT_CAPABILITIES=DEFAULT_CAPABILITIES;
