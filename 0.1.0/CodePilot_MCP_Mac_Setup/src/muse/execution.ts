import { bbcVideoId } from "../coordinator/job-key.js";
import { createHash } from "node:crypto";
import { resolveYoutubeDateRange } from "../coordinator/bbc-retention.js";
import { discoverRemote, getRemoteJob, listArtifactsRemote, downloadArtifactRemote, checkpointRemote, type RemoteConfig } from "../coordinator/bbc-client.js";
import { runBbcQualityV3, findMediaValidationReceipt } from "../workflows/bbc-quality-v3.js";
import { listQualityReceiptsRemote } from "../coordinator/bbc-client.js";

export type QualityOp="source-probe"|"preflight"|"captions"|"publisher-plan"|"publisher-sample"|"publisher-accept"|"publisher-fallback"|"compare"|"freeze"|"final-preflight"|"full-window"|"full-summary"|"targeted"|"correct"|"revalidate";
type Lease={job_id:string;fencing_token:number;agent_slot:number};
type Input=Lease&{request_id:string;operation:QualityOp;media_sha256?:string|undefined;subtitle_sha256?:string|undefined;learning_sha256?:string|undefined;decision_sha256?:string|undefined;correction_sha256?:string|undefined;window_index?:number|undefined;language?:string|undefined;issue_id?:string|undefined;severity?:string|undefined;start_ms?:number|undefined;end_ms?:number|undefined;prior_attempts?:number|undefined};
type Data=Record<string,unknown>;
const hash=/^[a-f0-9]{64}$/;
const obj=(v:unknown):Data=>v&&typeof v==="object"&&!Array.isArray(v)?v as Data:{};

export async function discoverToday(config:RemoteConfig,limit:number){
  return discoverRemote(config,limit,undefined,undefined,resolveYoutubeDateRange("today",undefined,undefined));
}
export async function runQuality(config:RemoteConfig,a:Input){
  const job=(await getRemoteJob(config,a.job_id,a.fencing_token)).job;
  if(job.workflow_id!=="bbc-pipeline-v1"||job.lease_owner!==config.workerId||job.status!=="RUNNING")throw Error("MUSE_QUALITY_ACTIVE_JOB_REQUIRED");
  const cp=obj(job.checkpoint);
  if(a.operation==="publisher-plan"||a.operation==="publisher-sample"||a.operation==="publisher-accept"){
    if(cp.v3_publisher_fallback===true||cp.v3_transcript_path==="ASR")throw Error("MUSE_ASR_HANDOFF_REQUIRED");
  }
  const refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
  async function path(sha:string|undefined,types:string[]){
    if(!sha)return undefined;
    if(!hash.test(sha)||!refs.some(r=>r.sha256===sha&&types.includes(String(r.artifact_type))))throw Error("MUSE_QUALITY_ARTIFACT_NOT_REGISTERED");
    return (await downloadArtifactRemote(config,a.job_id,a.fencing_token,sha)).local_cache_path;
  }
  const mediaPath=await path(a.media_sha256,["media","original_media"]);
  const subtitlePath=await path(a.subtitle_sha256,["bilingual_srt_candidate","bilingual_srt"]);
  const learningPath=await path(a.learning_sha256,["learning_content_candidate","learning_content"]);
  const decisionPath=await path(a.decision_sha256,["muse_publisher_decision","muse_subtitle_decision","muse_asr_review"]),correctionPath=await path(a.correction_sha256,["transcript_correction"]);
  return runBbcQualityV3(config,{op:a.operation,jobId:a.job_id,fence:a.fencing_token,requestId:a.request_id,...(mediaPath?{mediaPath}:{}),...(subtitlePath?{subtitlePath}:{}),...(learningPath?{learningPath}:{}),...(decisionPath?{decisionPath}:{}),...(correctionPath?{correctionPath}:{}),...(a.window_index!==undefined?{windowIndex:a.window_index}:{}),...(a.language!==undefined?{language:a.language}:{}),...(a.issue_id!==undefined?{issueId:a.issue_id}:{}),...(a.severity!==undefined?{severity:a.severity}:{}),...(a.start_ms!==undefined?{startMs:a.start_ms}:{}),...(a.end_ms!==undefined?{endMs:a.end_ms}:{}),...(a.prior_attempts!==undefined?{priorAttempts:a.prior_attempts}:{})});
}

export async function advanceVerified(config:RemoteConfig,a:Lease){
  const job=(await getRemoteJob(config,a.job_id,a.fencing_token)).job,cp=obj(job.checkpoint);
  if(job.workflow_id!=="bbc-pipeline-v1"||job.lease_owner!==config.workerId||job.status!=="RUNNING")throw Error("MUSE_QUALITY_ACTIVE_JOB_REQUIRED");
  const stage=String(job.stage),h=obj(cp.hashes);
  if(stage==="DISCOVERY"){
    const hint=obj(cp.v3_caption_hint);
    if(hint.status!=="READY"||hint.video_id!==bbcVideoId(String(job.job_key))||hint.channel_id!==cp.source_channel_id)throw Error("MUSE_SOURCE_PROBE_REQUIRED");
  }else if(stage==="DOWNLOAD"){
    if(typeof h.media!=="string"||cp.quality_pipeline_version!==3||obj(cp.v3_preflight).status!=="READY"||!findMediaValidationReceipt((await listQualityReceiptsRemote(config,a.job_id,a.fencing_token)).receipts,h.media))throw Error("MUSE_MEDIA_VALIDATION_REQUIRED");
  }else if(stage==="TRANSCRIPTION"){
    if(cp.v3_transcript_path==="PUBLISHER"){
      if(obj(cp.v3_publisher_gate).status!=="ACCEPTED")throw Error("MUSE_ASR_HANDOFF_REQUIRED");
    }else{
      const full=obj(cp.v3_full_asr),transcript=String(full.sha256??""),media=String(obj(cp.hashes).media??"");
      if(cp.v3_transcript_path!=="ASR"||!hash.test(transcript)||!hash.test(media)||full.decoded_coverage!=="full"||full.media_sha256!==media)throw Error("MUSE_ASR_CANDIDATE_REQUIRED");
      const refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
      if(!refs.some(r=>r.sha256===transcript&&r.artifact_type==="asr_candidate"&&r.dependency_hash===media))throw Error("MUSE_ASR_CANDIDATE_REQUIRED");
      const receipts=(await listQualityReceiptsRemote(config,a.job_id,a.fencing_token)).receipts;
      if(!receipts.some(r=>r.stage==="TRANSCRIPTION"&&r.receipt_type==="asr_review"&&r.dependency_hash===media&&obj(r.payload).ok===true&&obj(r.payload).transcript_sha256===transcript))throw Error("MUSE_ASR_REVALIDATION_REQUIRED");
    }
  }else if(stage==="SUBTITLE_REVIEW"){
    if(cp.quality_pipeline_version!==3||obj(cp.v3_freeze).decision!=="SEMANTIC_ACCEPTED")throw Error("MUSE_SUBTITLE_FREEZE_REQUIRED");
  }else throw Error("MUSE_STAGE_ADVANCE_NOT_SUPPORTED");
  return checkpointRemote(config,a.job_id,a.fencing_token,{stage,status:"PENDING"});
}

export function executionRecovery(code:string){
  if(["BBC_COORDINATOR_UNAVAILABLE","MUSE_EXECUTION_BUSY","MUSE_EXECUTION_NOT_FOUND_RECONCILE","MUSE_EXECUTION_FAILED_RECONCILE","COORDINATOR_LEASE_LOST","BBC_COORDINATOR_COORDINATOR_LEASE_LOST","MUSE_LEASE_EXPIRED"].includes(code))
    return {next_action:"RECONCILE_BEFORE_RETRY",retry_budget:2,automatic_full_asr:false,guidance:"Read central checkpoint, lease and original request/publication status first. If still incomplete and eligible, use bounded backoff and a fresh claim/request only as appropriate; never repeat a completed publication."};
  if(code.startsWith("MUSE_SEMANTIC_REVIEW_INCOMPLETE_")||code.startsWith("MUSE_SEMANTIC_REVIEW_DEPENDENCY_MISMATCH_")||code==="MUSE_SEMANTIC_REVIEW_BLOCKED")
    return {next_action:"REFRESH_REVIEW_TEMPLATE",retry_budget:2,automatic_full_asr:false,guidance:"Refresh the exact current candidate template, review the actual rows and repair the submission without inventing acceptance. Hold if material issues remain."};
  if(code==="CONTENT_ASR_OVERLAP_REVIEW_REQUIRED")
    return {next_action:"INSPECT_SEGMENTS_AND_SELECT",retry_budget:2,automatic_full_asr:false,guidance:"ASR seam overlap could not be auto-resolved. Read segments with authentic_segments, then rerun ALIGNMENT with segment_indices (and omission_reason) selecting a non-overlapping set."};
  if(code==="CONTENT_JOB_NOT_CLAIMABLE_SLOT_OR_LEASE"||code.startsWith("CONTENT_JOB_NOT_CLAIMABLE:"))
    return {next_action:"RELEASE_OR_CHANGE_SLOT",retry_budget:2,automatic_full_asr:false,guidance:"Job not claimable; the suffix after CONTENT_JOB_NOT_CLAIMABLE: is the coordinator reason (slot occupied, lease held, stage/status mismatch, or capability missing). Fix that cause, then retry with a fresh request_id."};
  if(code.startsWith("CONTENT_")||code.startsWith("ORIGINAL_"))
    return {next_action:"FIX_INPUT_AND_RETRY_STAGE",retry_budget:2,automatic_full_asr:false,guidance:"Content pipeline stage failed with the exposed error_code; fix the named input/review/selection and rerun the same stage with a fresh request_id. Do not bypass the gate."};
  if(code==="MUSE_COORDINATOR_UPGRADE_REQUIRED")
    return {next_action:"CHECK_APPROVED_RUNTIME",retry_budget:0,automatic_full_asr:false,guidance:"Check actual service compatibility and use the approved update path; do not retry writes until compatible."};
  return {next_action:"HOLD_AND_RECONCILE",retry_budget:0,automatic_full_asr:false,guidance:"Unknown or non-transient failure: preserve evidence and reconcile state before further writes."};
}
type Run={fingerprint:string;state:"RUNNING"|"FINISHED"|"FAILED";result?:unknown;error_code?:string;finishedAt?:number;meta?:Record<string,unknown>};
export class ExecutionRegistry{
  private runs=new Map<string,Run>();
  private busy=new Set<string>();
  start(key:string,scope:string,input:unknown,task:()=>Promise<unknown>,meta?:Record<string,unknown>){
    const fingerprint=createHash("sha256").update(JSON.stringify(input)).digest("hex");
    for(const [k,r] of this.runs)if(r.finishedAt!==undefined&&Date.now()-r.finishedAt>15*60_000)this.runs.delete(k);
    const old=this.runs.get(key);
    if(old){if(old.fingerprint!==fingerprint)throw Error("MUSE_EXECUTION_REQUEST_CONFLICT");return this.view(old);}
    if(this.runs.size>=64||this.busy.has(scope)||this.busy.size>=2)throw Error("MUSE_EXECUTION_BUSY");
    const run:Run={fingerprint,state:"RUNNING",...(meta?{meta}:{})};this.runs.set(key,run);this.busy.add(scope);
    void Promise.resolve().then(task).then(result=>{const data=obj(result);run.result=Buffer.byteLength(JSON.stringify(result)??"null")<=256*1024?result:{status:data.status??null,artifact_sha256:data.artifact_sha256??null,result_truncated:true,reason:"READ_REGISTERED_ARTIFACT"};run.state="FINISHED";},err=>{run.state="FAILED";const code=err instanceof Error?err.message:"";run.error_code=/^(BBC|MUSE|COORDINATOR|YOUTUBE|CONTENT|ORIGINAL|AUTHENTIC|TITLE)_[A-Z0-9_]{1,150}$/.test(code)?code:"MUSE_EXECUTION_FAILED_RECONCILE";}).finally(()=>{run.finishedAt=Date.now();this.busy.delete(scope);});
    return this.view(run);
  }
  status(key:string){const run=this.runs.get(key);if(!run)throw Error("MUSE_EXECUTION_NOT_FOUND_RECONCILE");return this.view(run);}
  private view(r:Run){return {state:r.state,...(r.meta??{}),...(r.result!==undefined?{result:r.result}:{}),...(r.error_code?{error_code:r.error_code,recovery:executionRecovery(r.error_code)}:{})};}
}
