import { applyTranscriptCorrections } from "./bbc-transcript-correction.js";
export { applyTranscriptCorrections } from "./bbc-transcript-correction.js";
import { YOUTUBE_CHANNELS } from "../coordinator/bbc-retention.js";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertBbcLibraryPath, assessBbcQualityPolicyV2, validateBbcSrt, subtitleDecisionTemplate, SUBTITLE_DECISION_GUIDANCE, subtitleRecoveryPlan } from "./bbc-quality.js";
import { bbcVideoId, isOriginalJob, originalMaterialId } from "../coordinator/job-key.js";
import { getRemoteJob, listArtifactsRemote, downloadArtifactRemote, uploadArtifactRemote, startLeaseHeartbeat, checkpointRemote, submitReceiptRemote, listQualityReceiptsRemote, hashCanonical, resolveBbcArtifactRoot, type RemoteConfig } from "../coordinator/bbc-client.js";

const exec = promisify(execFile);
const HASH = /^[a-f0-9]{64}$/;
const obj = (v:unknown):Record<string,any> => v && typeof v==="object" && !Array.isArray(v) ? v as Record<string,any> : {};
const requireHash = (v:unknown):string => {if(typeof v!=="string"||!HASH.test(v))throw Error("BBC_V3_HASH_REQUIRED");return v;};
async function digest(path:string){const h=createHash("sha256");for await(const chunk of createReadStream(path))h.update(chunk as Buffer);return h.digest("hex");}
function readJson(path:string){if(lstatSync(path).size>64*1024*1024)throw Error("BBC_V3_EVIDENCE_TOO_LARGE");return obj(JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/,"")));}
export type V3Operation = "preflight"|"captions"|"full-window"|"full-summary"|"targeted"|"correct"|"revalidate"|"compare"|"freeze"|"final-preflight"|"rewind"|"publisher-plan"|"publisher-sample"|"publisher-accept"|"publisher-fallback"|"source-probe";
export type V3Input = {op:V3Operation;jobId:string;fence:number;requestId?:string;mediaPath?:string;subtitlePath?:string;learningPath?:string;decisionPath?:string;correctionPath?:string;windowIndex?:number;language?:string;issueId?:string;severity?:string;startMs?:number;endMs?:number;priorAttempts?:number};


export function routeV3Target(input:{severity:unknown;priorAttempts:number;usedMethods:string[];availableMethods:string[]}){
  if(!["P0","P1"].includes(String(input.severity)))return {method:null,reason:"NON_MATERIAL_OR_UNKNOWN_IMPACT"};
  if(!Number.isInteger(input.priorAttempts)||input.priorAttempts<0||input.priorAttempts>=3)return {method:null,reason:"ATTEMPT_BUDGET_EXHAUSTED"};
  const method=["qwen","large-v3"].find(m=>input.availableMethods.includes(m)&&!input.usedMethods.includes(m));
  return {method:method??null,reason:method?"DISTINCT_MODEL":"NO_DISTINCT_MODEL_AVAILABLE"};
}
export function v3FinalSizeCheck(limits:Record<string,any>,sizes:{media:number;subtitle:number;learning:number}){
  if(!Number.isSafeInteger(limits.artifact_bytes)||limits.artifact_bytes<=0||!Number.isSafeInteger(limits.media_bytes)||!Number.isSafeInteger(limits.small_bytes)||limits.media_bytes<=0||limits.small_bytes<=0)throw Error("BBC_V3_PUBLICATION_LIMITS_UNKNOWN");
  const max=Math.min(limits.artifact_bytes,256*1024*1024);
  return {status:limits.publisher_configured===true&&sizes.media>0&&sizes.media<=Math.min(max,limits.media_bytes)&&sizes.subtitle>0&&sizes.subtitle<=Math.min(max,limits.small_bytes)&&sizes.learning>0&&sizes.learning<=Math.min(max,limits.small_bytes)?"READY":"BLOCKED",sizes,limits};
}
// Only reuse a genuine matching receipt, never a caller-provided success flag.
export function findMediaValidationReceipt(receipts:Record<string,unknown>[],mediaHash:string){
  return receipts.find(r=>{
    const p=obj(r.payload);
    return ["DOWNLOAD","CLASSIFICATION"].includes(String(r.stage))&&r.receipt_type==="media_validation"&&r.dependency_hash===mediaHash&&
      p.full_decode===true&&p.media_sha256===mediaHash&&p.ok!==false&&r.receipt_sha256===hashCanonical(p);
  });
}
export function mediaValidationPayload(result:Record<string,unknown>,mediaHash:string){
  if(result.status!=="READY"||result.full_decode!==true||result.media_sha256!==mediaHash||
      !Number.isSafeInteger(result.duration_ms)||Number(result.duration_ms)<=0)
    throw Error("BBC_DOWNLOAD_MEDIA_VALIDATION_REQUIRED");
  return {ok:true,full_decode:true,media_sha256:mediaHash,duration_ms:result.duration_ms,format:result.format,media_bytes:result.media_bytes};
}

const activeOperations=new Set<string>();
export async function runBbcQualityV3(config:RemoteConfig,input:V3Input){
  const key=input.jobId;
  if(activeOperations.has(key))throw Error("BBC_V3_OPERATION_ALREADY_RUNNING");
  activeOperations.add(key);
  try{return await runV3WithJournal(config,{...input,requestId:input.requestId??randomUUID()});}finally{activeOperations.delete(key);}
}
async function runV3WithJournal(config:RemoteConfig,input:V3Input&{requestId:string}){
  const {jobId,fence,op,requestId}=input,loaded=await getRemoteJob(config,jobId,fence),job=loaded.job,stage=String(job.stage),cp=obj(job.checkpoint);
  if(job.status!=="RUNNING"||job.lease_owner!==config.workerId||!ID_SAFE(requestId))throw Error("BBC_V3_ACTIVE_JOB_REQUIRED");
  const pathHashes:Record<string,string>={};
  for(const [key,path] of Object.entries({media:input.mediaPath,subtitle:input.subtitlePath,learning:input.learningPath,decision:input.decisionPath,correction:input.correctionPath}))if(path)pathHashes[key]=await digest(assertBbcLibraryPath(path,resolveBbcArtifactRoot()));
  const inputHash=hashCanonical({operation:op,job_id:jobId,paths:pathHashes,window_index:input.windowIndex,language:input.language,issue_id:input.issueId,severity:input.severity,start_ms:input.startMs,end_ms:input.endMs,prior_attempts:input.priorAttempts});
  const prior=(Array.isArray(cp.execution_history)?cp.execution_history:[]).map(obj).find(x=>x.operation_id===requestId);
  if(prior&&prior.input_sha256!==inputHash)throw Error("BBC_V3_OPERATION_ID_CONFLICT");
  if(prior?.status==="COMPLETED")return prior.result;
  const attempt=prior&&Number.isSafeInteger(prior.execution_attempt)?Number(prior.execution_attempt)+1:1;
  const entry={operation_id:requestId,request_id:requestId,operation:op,input_sha256:inputHash,stage,execution_attempt:attempt,status:"RUNNING",worker_id:config.workerId,fencing_token:fence};
  const save=async(value:Record<string,unknown>)=>{
    const current=await getRemoteJob(config,jobId,fence),j=current.job;
    if(j.status!=="RUNNING"||j.lease_owner!==config.workerId||j.stage!==stage)return;
    const latest=obj(j.checkpoint),items=(Array.isArray(latest.execution_history)?latest.execution_history:[]).map(obj).filter(x=>x.operation_id!==requestId);
    const history=[...items,value].slice(-32);
    await checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",checkpoint:{execution_history:history}});
  };
  await save(entry);
  try{
    const result=await runV3Operation(config,input),json=JSON.stringify(result)??"null",stored=Buffer.byteLength(json)<=16*1024?result:{status:obj(result).status??null,artifact_sha256:obj(result).artifact_sha256??null,reason:obj(result).reason??"RESULT_IN_ARTIFACT"};
    await save({...entry,status:"COMPLETED",result:stored});return result;
  }catch(error){
    const code=error instanceof Error&&/^(BBC|MUSE|COORDINATOR|YOUTUBE)_[A-Z0-9_]{1,150}$/.test(error.message)?error.message:"BBC_V3_OPERATION_FAILED_RECONCILE";
    try{await save({...entry,status:"FAILED",error_code:code});}catch{}
    throw error;
  }
}
const ID_SAFE=(value:string)=>/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value);
async function runV3Operation(config:RemoteConfig,input:V3Input){
  const {jobId,fence,op}=input, remote=await getRemoteJob(config,jobId,fence), job=remote.job, cp=obj(job.checkpoint), hashes=obj(cp.hashes);
  const stage=String(job.stage),original=isOriginalJob(String(job.job_key),cp);
  const video=bbcVideoId(String(job.job_key))??(original?originalMaterialId(String(job.job_key)):undefined);
  if(job.status!=="RUNNING"||job.lease_owner!==config.workerId||!video||job.workflow_id!=="bbc-pipeline-v1")throw Error("BBC_V3_ACTIVE_JOB_REQUIRED");
  if(original&&!["preflight","compare","freeze","final-preflight"].includes(op))throw Error("BBC_V3_ORIGINAL_OPERATION_NOT_ALLOWED");
  const allowed:Record<V3Operation,string[]>={
    "source-probe":["DISCOVERY","DOWNLOAD"],"publisher-plan":["TRANSCRIPTION"],"publisher-sample":["TRANSCRIPTION"],"publisher-accept":["TRANSCRIPTION"],"publisher-fallback":["TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW"],
    preflight:["DOWNLOAD","CLASSIFICATION"],captions:["DOWNLOAD","TRANSCRIPTION"],"full-window":["TRANSCRIPTION"],"full-summary":["TRANSCRIPTION"],targeted:["TRANSCRIPTION","SUBTITLE_REVIEW"],correct:["TRANSCRIPTION"],revalidate:["TRANSCRIPTION"],
    compare:["SUBTITLE_REVIEW"],freeze:["SUBTITLE_REVIEW"],"final-preflight":["CONTENT_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"],
    rewind:["LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"]};
  if(!allowed[op].includes(stage))throw Error("BBC_V3_STAGE_REQUIRED");
  const limits=obj(remote.publication_limits);
  if(!Number.isSafeInteger(limits.artifact_bytes)||limits.artifact_bytes<=0||!Number.isSafeInteger(limits.media_bytes)||!Number.isSafeInteger(limits.small_bytes)||!Number.isSafeInteger(limits.title_chars))throw Error("BBC_V3_COORDINATOR_UPDATE_REQUIRED");
  if(op!=="preflight"&&op!=="source-probe"&&cp.quality_pipeline_version!==3)throw Error("BBC_V3_PREFLIGHT_REQUIRED");
  const root=resolveBbcArtifactRoot(),scratch=join(root,"quality-v3",randomUUID());
  // The shared runtime owns bounded renewal/retry; lease loss aborts subprocesses before writes.
  const leaseHeartbeat=startLeaseHeartbeat(config,jobId,fence);
  const checkLease=leaseHeartbeat.check;
  try{
    await checkLease();
    if(op==="source-probe"){
      mkdirSync(scratch,{recursive:true,mode:0o700});
      const request=join(scratch,"source-request.json"),out=join(scratch,"source-result.json");
      writeFileSync(request,JSON.stringify({op,video_id:video,scratch}),{flag:"wx",mode:0o600});
      const env={...process.env};for(const k of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(k))delete env[k];
      await exec(process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3"),[fileURLToPath(new URL("../../scripts/bbc-quality-v3.py",import.meta.url)),request,out],{env,signal:leaseHeartbeat.signal,timeout:90_000,maxBuffer:1024*1024,windowsHide:true});
      const data=readJson(out);
      if(data.video_id!==video)throw Error("YOUTUBE_SOURCE_ID_MISMATCH");
      if(data.status==="READY"&&((!cp.source_channel_id&&!YOUTUBE_CHANNELS.some(c=>c.enabled&&c.id===data.channel_id))||(cp.source_channel_id&&cp.source_channel_id!==data.channel_id))){
        data.status="BLOCKED";data.reason="SOURCE_CHANNEL_MISMATCH";
      }
      const hint={...data,source_state:data.status==="READY"?data.source_state:"UNKNOWN"};
      await checkLease();
      await checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",checkpoint:{v3_caption_hint:hint,...(data.status==="READY"?{source_channel_id:data.channel_id}:{})}});
      return hint;
    }
    const refs=(await listArtifactsRemote(config,jobId,fence)).artifacts;
    const registered=(hash:string,type:string)=>refs.some(r=>r.sha256===hash&&r.artifact_type===type);
    const getPath=async(hash:string)=>{
      requireHash(hash);const cached=join(root,hash.slice(0,2),hash);
      if(existsSync(cached)){const p=assertBbcLibraryPath(cached,root);if(await digest(p)===hash)return p;}
      const downloaded=await downloadArtifactRemote(config,jobId,fence,hash);
      const p=assertBbcLibraryPath(downloaded.local_cache_path,root);if(await digest(p)!==hash)throw Error("BBC_V3_ARTIFACT_HASH_MISMATCH");return p;
    };
    const checked=async(path:string|undefined,expected?:string)=>{
      if(!path)throw Error("BBC_V3_FILE_REQUIRED");
      const p=assertBbcLibraryPath(path,root),sha=await digest(p);
      if(expected&&sha!==expected)throw Error("BBC_V3_FILE_HASH_MISMATCH");return {p,sha};
    };
    const mediaHash=op==="preflight"&&input.mediaPath? (await checked(input.mediaPath,typeof hashes.media==="string"?hashes.media:undefined)).sha:requireHash(hashes.media);
    if(!registered(mediaHash,"media")&&!registered(mediaHash,"original_media"))throw Error("BBC_V3_REGISTER_MEDIA_FIRST");
    const media=input.mediaPath?(await checked(input.mediaPath,mediaHash)).p:await getPath(mediaHash);
    const record=async(type:string,path:string,dep:string,schema:string)=>{
      const sha=await digest(path);
      await checkLease();
      const uploaded=obj(await uploadArtifactRemote(config,{jobId,fencingToken:fence,filePath:path,artifactType:type,schemaVersion:schema,dependencyHash:dep}));
      if(uploaded.sha256!==sha)throw Error("BBC_V3_UPLOADED_ARTIFACT_CHANGED");
      return sha;
    };
    const checkpoint=async(patch:Record<string,unknown>)=>{await checkLease();return checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",checkpoint:patch});};
    const evidence=async(type:string,dependency=mediaHash)=>{
      const rows=[] as Array<{sha:string;path:string;data:Record<string,any>}>;
      for(const ref of refs.filter(r=>r.artifact_type===type&&r.dependency_hash===dependency)){
        const sha=requireHash(ref.sha256);if(rows.some(r=>r.sha===sha))continue;
        const path=await getPath(sha),data=readJson(path);
        if(data.media_sha256!==mediaHash)throw Error("BBC_V3_EVIDENCE_MEDIA_MISMATCH");
        rows.push({sha,path,data});
      }
      return rows;
    };
    const python=async(req:Record<string,unknown>)=>{
      const request=join(scratch,"request.json"),out=join(scratch,"result.json");
      writeFileSync(request,JSON.stringify({...req,scratch,media,media_sha256:mediaHash,video_id:video}),{flag:"wx",mode:0o600});
      // Do not pass worker/admin/Firebase credentials to external subprocesses.
      const env={...process.env};
      for(const k of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(k))delete env[k];
      await exec(process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3"),[fileURLToPath(new URL("../../scripts/bbc-quality-v3.py",import.meta.url)),request,out],{env,signal:leaseHeartbeat.signal,timeout:260_000,maxBuffer:1024*1024,windowsHide:true});
      await checkLease();return {path:out,data:readJson(out)};
    };
    mkdirSync(scratch,{recursive:true,mode:0o700});
    if(op==="rewind"){
      // Server owns the transition; cannot be applied to a completed or publisher-owned job.
      await checkLease();return await checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",patch:{quality_v3_rewind:true}});
    }
    if(op==="preflight"){
      const prior=findMediaValidationReceipt((await listQualityReceiptsRemote(config,jobId,fence)).receipts,mediaHash);
      const r=await python({op,limits,title_length:String(job.title??"").trim().length,require_full_decode:!prior});
      if(r.data.media_sha256!==mediaHash)throw Error("BBC_DOWNLOAD_MEDIA_HASH_MISMATCH");
      const sha=await record("v3_publication_preflight",r.path,mediaHash,r.data.schema);
      await checkpoint({quality_pipeline_version:3,hashes:{...hashes,media:mediaHash},v3_preflight:{sha256:sha,status:r.data.status,media_sha256:mediaHash,duration_ms:r.data.duration_ms}});
      let receipt=prior;
      if(r.data.status==="READY"&&!receipt){
        const payload=mediaValidationPayload(r.data,mediaHash);
        await checkLease();
        receipt=obj(await submitReceiptRemote(config,jobId,fence,{receiptType:"media_validation",receiptSha256:hashCanonical(payload),dependencyHash:mediaHash,validatorVersion:"bbc-download-media-v1",payload}));
      }
      return {...r.data,artifact_sha256:sha,media_validation_receipt:receipt??null};
    }
    if(op==="final-preflight"){
      const sub=await checked(input.subtitlePath,requireHash(hashes.subtitle)),learning=await checked(input.learningPath,requireHash(hashes.learning_content));
      const result=v3FinalSizeCheck(limits,{media:lstatSync(media).size,subtitle:lstatSync(sub.p).size,learning:lstatSync(learning.p).size});
      const payload={schema:"bbc-final-publication-preflight-v3",...result,hashes:{media:mediaHash,subtitle:sub.sha,learning_content:learning.sha}};
      const path=join(scratch,"final.json");writeFileSync(path,JSON.stringify(payload));
      const dep=hashCanonical(payload.hashes),sha=await record("v3_final_preflight",path,dep,payload.schema);
      await checkpoint({v3_final_preflight:{sha256:sha,status:result.status,dependency_hash:dep}});
      return {...payload,artifact_sha256:sha};
    }
    if(op==="captions"){
      const saved=await evidence("v3_source_caption");
      const current=saved.filter(r=>["PROVIDED_EN","AUTO_EN_ONLY","NO_EN","UNKNOWN"].includes(r.data.source_state));
      const existing=current.find(r=>["AVAILABLE","UNAVAILABLE"].includes(r.data.status))??(current.length>=2?current.at(-1):undefined);
      if(existing){await checkpoint({v3_source_caption:{sha256:existing.sha,status:existing.data.status,kind:existing.data.kind??null,language:existing.data.language??null,source_state:existing.data.source_state,queried_at:existing.data.queried_at,source_evidence:existing.data.source_evidence??null}});return {status:existing.data.status,kind:existing.data.kind,source_state:existing.data.source_state,artifact_sha256:existing.sha,reused:true};}
      const r=await python({op});
      // Each failed attempt must be countable even if provider returns the same error.
      if(r.data.status==="RETRYABLE"){r.data.attempt=current.length+1;writeFileSync(r.path,JSON.stringify(r.data));}
      const sha=await record("v3_source_caption",r.path,mediaHash,r.data.schema);
      await checkpoint({v3_source_caption:{sha256:sha,status:r.data.status,kind:r.data.kind??null,language:r.data.language??null,source_state:r.data.source_state,queried_at:r.data.queried_at,source_evidence:r.data.source_evidence??null}});
      return {status:r.data.status,kind:r.data.kind,source_state:r.data.source_state,reason:r.data.reason,artifact_sha256:sha};
    }
    const fallback=async(reason:string)=>{
      await checkLease();
      const result=await checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",patch:{quality_v3_publisher_fallback:true,publisher_fallback_reason:reason}});
      return {status:"FALLBACK",reason,job:result};
    };
    if(op==="publisher-fallback")return cp.v3_transcript_path==="ASR"?{status:"FALLBACK",reason:"ASR_PATH_SELECTED"}:fallback("MATERIAL_SOURCE_OR_AUDIO_DISCREPANCY");
    if(["publisher-plan","publisher-sample","publisher-accept"].includes(op)){
      if(cp.v3_publisher_fallback===true||cp.v3_transcript_path==="ASR")return {status:"FALLBACK",reason:"ASR_PATH_SELECTED"};
      const c=obj(cp.v3_source_caption),caption=(await evidence("v3_source_caption")).find(x=>x.sha===c.sha256);
      if(!caption||caption.data.source_state!=="PROVIDED_EN"||caption.data.status!=="AVAILABLE")return fallback("NO_VERIFIED_PUBLISHER_CAPTION");
      if(typeof cp.source_channel_id==="string"&&obj(caption.data.source_evidence).channel_id!==cp.source_channel_id)return fallback("PUBLISHER_SOURCE_CHANNEL_UNCONFIRMED");
      const planRef=obj(cp.v3_publisher_plan);
      const existing=(await evidence("v3_publisher_plan")).find(x=>x.sha===planRef.sha256&&x.data.caption_sha256===caption.sha);
      if(op==="publisher-plan"){
        if(existing&&existing.data.status==="READY")return {...existing.data,artifact_sha256:existing.sha,reused:true};
        const r=await python({op,caption:caption.path});
        const sha=await record("v3_publisher_plan",r.path,mediaHash,r.data.schema);
        await checkpoint({v3_publisher_plan:{sha256:sha,status:r.data.status,caption_sha256:caption.sha}});
        if(r.data.status!=="READY")return fallback(String(r.data.reason??"PUBLISHER_PLAN_FAILED"));
        return {...r.data,artifact_sha256:sha};
      }
      if(!existing||existing.data.status!=="READY")throw Error("BBC_V3_PUBLISHER_PLAN_REQUIRED");
      const planned=existing.data.samples as Array<{index:number;start_ms:number;end_ms:number}>;
      const saved=await evidence("v3_publisher_sample",existing.sha);
      if(op==="publisher-sample"){
        const idx=input.windowIndex;
        if(!Number.isSafeInteger(idx)||idx!<0||idx!>=planned.length)throw Error("BBC_V3_PUBLISHER_SAMPLE_INDEX_INVALID");
        const prior=saved.find(x=>x.data.index===idx);
        if(prior)return prior.data.needs_review!==false||prior.data.numeric_conflict!==false?fallback("PUBLISHER_SAMPLE_MISMATCH"):{...prior.data,artifact_sha256:prior.sha,reused:true};
        let r:Awaited<ReturnType<typeof python>>;
        try{r=await python({op,caption:caption.path,plan:existing.path,window_index:idx});}
        catch{await checkLease();return fallback("PUBLISHER_SAMPLE_UNAVAILABLE");}
        const sha=await record("v3_publisher_sample",r.path,existing.sha,r.data.schema);
        if(r.data.needs_review!==false||r.data.numeric_conflict!==false)return fallback("PUBLISHER_SAMPLE_MISMATCH");
        return {...r.data,artifact_sha256:sha};
      }
      const samples=planned.map(w=>{
        const matches=saved.filter(x=>x.data.index===w.index);
        if(matches.length!==1)throw Error("BBC_V3_PUBLISHER_SAMPLE_MISSING_OR_AMBIGUOUS");
        const r=matches[0]!,d=r.data,a=obj(d.asr);
        if(d.schema!=="bbc-publisher-caption-sample-v1"||d.needs_review!==false||d.numeric_conflict!==false||d.plan_sha256!==existing.sha||d.caption_sha256!==caption.sha||d.video_id!==video||
           d.start_ms!==w.start_ms||d.end_ms!==w.end_ms||a.media_sha256!==mediaHash||!Number.isSafeInteger(a.decoded_ms)||a.decoded_ms<w.end_ms-w.start_ms-100||!HASH.test(String(a.model_sha256)))throw Error("BBC_V3_PUBLISHER_SAMPLE_INVALID");
        return {...w,sha256:r.sha};
      });
      const review=await checked(input.decisionPath),decision=readJson(review.p);
      if(decision.media_sha256!==mediaHash||decision.caption_sha256!==caption.sha||decision.plan_sha256!==existing.sha||decision.complete_source_reviewed!==true||
         !Array.isArray(decision.samples)||decision.samples.length!==samples.length)throw Error("BBC_V3_PUBLISHER_REVIEW_REQUIRED");
      for(const sample of samples){
        const d=decision.samples.find((x:any)=>x.sha256===sample.sha256);
        if(!d||typeof d.rationale!=="string"||!d.rationale.trim()||typeof d.accepted!=="boolean")throw Error("BBC_V3_PUBLISHER_SAMPLE_REVIEW_REQUIRED");
        if(!d.accepted)return fallback("PUBLISHER_SEMANTIC_SAMPLE_MISMATCH");
      }
      const sha=await record("v3_publisher_review",review.p,existing.sha,"bbc-publisher-review-v1");
      const gate={status:"ACCEPTED",media_sha256:mediaHash,caption_sha256:caption.sha,plan_sha256:existing.sha,review_sha256:sha,duration_ms:existing.data.duration_ms,samples};
      await checkLease();
      await submitReceiptRemote(config,jobId,fence,{receiptType:"publisher_caption_review",receiptSha256:hashCanonical(gate),dependencyHash:mediaHash,validatorVersion:"bbc-publisher-caption-v1",payload:gate});
      await checkpoint({v3_transcript_path:"PUBLISHER",v3_publisher_gate:gate});
      return {...gate,transcript_path:"PUBLISHER"};
    }
    if(op==="full-window"){
      if(cp.v3_transcript_path==="PUBLISHER")throw Error("BBC_V3_PUBLISHER_FALLBACK_REQUIRED");
      const idx=input.windowIndex;
      if(!Number.isInteger(idx)||idx!<0||idx!>=180)throw Error("BBC_V3_WINDOW_INDEX_REQUIRED");
      const old=(await evidence("v3_full_asr_window")).find(r=>r.data.window_index===idx);
      if(old){if(input.language&&input.language!==old.data.language)throw Error("BBC_V3_SAVED_WINDOW_LANGUAGE_MISMATCH");return {status:"SAVED",reused:true,artifact_sha256:old.sha,window_index:idx,window_count:old.data.window_count};}
      const language=input.language??"en";if(!/^(auto|[a-z]{2,3})$/.test(language))throw Error("BBC_V3_LANGUAGE_INVALID");
      const r=await python({op,window_index:idx,language,method:"turbo"});
      const sha=await record("v3_full_asr_window",r.path,mediaHash,r.data.schema);
      return {status:"SAVED",artifact_sha256:sha,window_index:idx,window_count:r.data.window_count,start_ms:r.data.start_ms,end_ms:r.data.end_ms,elapsed_seconds:r.data.elapsed_seconds};
    }
    if(op==="full-summary"){
      if(cp.v3_transcript_path==="PUBLISHER")throw Error("BBC_V3_PUBLISHER_FALLBACK_REQUIRED");
      const windows=await evidence("v3_full_asr_window");
      const r=await python({op,windows:windows.map(x=>x.path)});
      const sha=await record("asr_candidate",r.path,mediaHash,r.data.schema);
      await checkpoint({v3_transcript_path:"ASR",v3_full_asr:{sha256:sha,media_sha256:mediaHash,duration_ms:r.data.duration_ms,windows:r.data.windows,decoded_coverage:"full"}});
      return {status:"SAVED",artifact_sha256:sha,window_count:r.data.windows.length,segments:r.data.segments.length,decoded_coverage:"full"};
    }
    if(op==="correct"){
      const current=obj(cp.v3_full_asr),correctionFile=await checked(input.correctionPath),savedCorrection=obj(cp.v3_transcript_correction);
      if(savedCorrection.sha256===correctionFile.sha&&savedCorrection.revised_sha256===current.sha256&&registered(correctionFile.sha,"transcript_correction")&&registered(String(current.sha256),"asr_candidate")){
        const originalSha=requireHash(savedCorrection.original_sha256);
        const original=readJson(await getPath(originalSha)),corrections=readJson(correctionFile.p);
        const revised=applyTranscriptCorrections(original,corrections,originalSha);
        if(createHash("sha256").update(JSON.stringify(revised)).digest("hex")!==current.sha256)throw Error("BBC_ASR_CORRECTION_REPLAY_MISMATCH");
        // Replay registration on the server: missing historical dependency is repaired only after exact byte validation there.
        await record("transcript_correction",correctionFile.p,originalSha,"bbc-transcript-corrections-v1");
        return {status:"CORRECTED_REQUIRES_REVIEW",reused:true,original_artifact_sha256:savedCorrection.original_sha256,correction_artifact_sha256:correctionFile.sha,transcript_artifact_sha256:current.sha256,corrections:savedCorrection.correction_count,segments:savedCorrection.segment_count};
      }
      const originalSha=requireHash(current.sha256);
      if(cp.v3_transcript_path!=="ASR"||current.media_sha256!==mediaHash||current.decoded_coverage!=="full"||!registered(originalSha,"asr_candidate"))throw Error("BBC_ASR_CANDIDATE_REQUIRED");
      const original=readJson(await getPath(originalSha)),corrections=readJson(correctionFile.p);
      const revised=applyTranscriptCorrections(original,corrections,originalSha),path=join(scratch,"corrected-transcript.json");
      writeFileSync(path,JSON.stringify(revised),{flag:"wx",mode:0o600});
      const correctionSha=await record("transcript_correction",correctionFile.p,originalSha,"bbc-transcript-corrections-v1");
      const revisedSha=await record("asr_candidate",path,mediaHash,"bbc-full-asr-corrected-v1");
      await checkpoint({v3_original_asr_candidate:{sha256:originalSha,media_sha256:mediaHash},v3_transcript_correction:{sha256:correctionSha,original_sha256:originalSha,revised_sha256:revisedSha,correction_count:corrections.corrections.length,segment_count:revised.segments.length},v3_full_asr:{...current,sha256:revisedSha,media_sha256:mediaHash,correction_sha256:correctionSha}});
      return {status:"CORRECTED_REQUIRES_REVIEW",original_artifact_sha256:originalSha,correction_artifact_sha256:correctionSha,transcript_artifact_sha256:revisedSha,corrections:corrections.corrections.length,segments:revised.segments.length};
    }
    if(op==="revalidate"){
      const current=obj(cp.v3_full_asr),transcript=requireHash(current.sha256);
      if(cp.v3_transcript_path!=="ASR"||current.media_sha256!==mediaHash||current.decoded_coverage!=="full"||!registered(transcript,"asr_candidate"))throw Error("BBC_ASR_CANDIDATE_REQUIRED");
      const candidate=readJson(await getPath(transcript)),reviewFile=await checked(input.decisionPath),review=readJson(reviewFile.p),reviewHashes={media:mediaHash,transcript};
      if(review.schema!=="muse-semantic-review-v1"||review.kind!=="asr"||hashCanonical(review.hashes)!==hashCanonical(reviewHashes)||typeof review.context_review!=="string"||review.context_review.trim().length<12||!Array.isArray(review.rows)||review.rows.length!==candidate.segments.length||!candidate.segments.length)throw Error("BBC_ASR_REVIEW_INCOMPLETE");
      const rows=new Map<string,Record<string,any>>();
      for(const row0 of review.rows){const row=obj(row0);if(typeof row.id!=="string"||rows.has(row.id)||row.disposition!=="accepted"||typeof row.rationale!=="string"||row.rationale.trim().length<12)throw Error("BBC_ASR_REVIEW_BLOCKED");rows.set(row.id,row);}
      for(const [i,segment] of candidate.segments.entries()){const row=rows.get(`segment:${i}`);if(!row||row.sha256!==hashCanonical(segment))throw Error("BBC_ASR_REVIEW_DEPENDENCY_MISMATCH");}
      const reviewSha=await record("muse_asr_review",reviewFile.p,transcript,"muse-semantic-review-v1"),payload={ok:true,decoded_coverage:"full",review_scope:"agent_semantic_attestation",reviewed_count:candidate.segments.length,media_sha256:mediaHash,transcript_sha256:transcript,review_sha256:reviewSha};
      await checkLease();const receipt=await submitReceiptRemote(config,jobId,fence,{receiptType:"asr_review",receiptSha256:hashCanonical(payload),dependencyHash:mediaHash,validatorVersion:"bbc-v3-asr-review-v1",payload});
      return {status:"REVALIDATED",transcript_sha256:transcript,review_sha256:reviewSha,reviewed_count:candidate.segments.length,receipt};
    }
    if(op==="targeted"){
      if(!input.issueId||input.issueId.length>100||!Number.isInteger(input.startMs)||!Number.isInteger(input.endMs)||input.startMs!<0||input.endMs!<=input.startMs!||input.endMs!-input.startMs!>60_000)throw Error("BBC_V3_TARGET_FIELDS_REQUIRED");
      // Match overlapping spans, not merely caller-controlled issue IDs.
      const prior=(await evidence("v3_targeted_asr")).filter(r=>Math.min(r.data.end_ms,input.endMs!)>Math.max(r.data.start_ms,input.startMs!));
      const historical=input.priorAttempts??0;
      if(cp.quality_policy_v2_reassessment&&input.priorAttempts===undefined)throw Error("BBC_V3_HISTORICAL_ATTEMPT_COUNT_REQUIRED");
      const available:string[]=[];
      const base=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,"CodePilotMCP","bbc-tools"):undefined;
      if(process.env.BBC_QWEN_MODEL||base&&existsSync(join(base,"qwen3-asr","Qwen3-ASR-1.7B")))available.push("qwen");
      if(process.env.BBC_WHISPER_LARGE_V3_MODEL||base&&existsSync(join(base,"ggml-large-v3.bin")))available.push("large-v3");
      const route=routeV3Target({severity:input.severity,priorAttempts:historical+prior.length,usedMethods:prior.map(r=>r.data.method),availableMethods:available});
      if(!route.method)return {status:"REVIEW_REQUIRED",...route};
      const language=input.language??"en";if(!/^(auto|[a-z]{2,3})$/.test(language))throw Error("BBC_V3_LANGUAGE_INVALID");
      const r=await python({op,method:route.method,language,start_ms:input.startMs,end_ms:input.endMs,issue_id:input.issueId});
      const sha=await record("v3_targeted_asr",r.path,mediaHash,r.data.schema);
      return {status:"SAVED",artifact_sha256:sha,method:route.method,elapsed_seconds:r.data.elapsed_seconds,attempts:historical+prior.length+1};
    }
    const sub=await checked(input.subtitlePath);
    const publisher=cp.v3_transcript_path==="PUBLISHER",gate=obj(cp.v3_publisher_gate);
    const comparisonType=publisher?"v3_publisher_comparison":original?"v3_original_comparison":"v3_full_comparison";
    if(op==="compare"&&original){
      const scriptSha=requireHash(obj(cp.original).script_sha256);
      if(!registered(scriptSha,"original_script"))throw Error("BBC_V3_ORIGINAL_SCRIPT_REQUIRED");
      const script=readJson(await getPath(scriptSha));
      const segments=Array.isArray(script.segments)?script.segments.map(obj):[];
      if(!segments.length||segments.some(s=>typeof s.en!=="string"||!s.en.trim()))throw Error("BBC_V3_ORIGINAL_SCRIPT_INVALID");
      const duration=Number(obj(cp.v3_preflight).duration_ms);
      const valid=validateBbcSrt(readFileSync(sub.p,"utf8"),Number.isSafeInteger(duration)&&duration>=1000?duration:undefined,Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter(Number.isSafeInteger):[]);
      if(!valid.ok)throw Error("BBC_V3_SRT_INVALID:"+valid.errors.slice(0,5).join(","));
      const norm=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
      const cues=valid.cues.map((cue,i)=>{
        const en=String(cue.text).split("\n")[0]??"";
        const expected=segments[i]?.en;
        const match=typeof expected==="string"&&norm(en)===norm(expected);
        return {index:cue.index,start_ms:cue.start_ms,end_ms:cue.end_ms,script_segment:i+1,needs_review:!match,...(match?{}:{subtitle_en:en,script_en:expected??null})};
      });
      const payload={schema:"bbc-original-comparison-v1",media_sha256:mediaHash,subtitle_sha256:sub.sha,script_sha256:scriptSha,duration_ms:Number.isSafeInteger(duration)?duration:null,coverage:"complete_original_script",cue_count:cues.length,segment_count:segments.length,cues,gaps:[],limitations:"Original script is the transcript source; comparison verifies every subtitle cue against the script in order. It does not verify TTS pronunciation."};
      const path=join(scratch,"original-comparison.json");writeFileSync(path,JSON.stringify(payload));
      const sha=await record(comparisonType,path,hashCanonical({media:mediaHash,subtitle:sub.sha}),payload.schema);
      await checkpoint({v3_comparison:{sha256:sha,media_sha256:mediaHash,subtitle_sha256:sub.sha}});
      return {status:"REVIEW_REQUIRED",artifact_sha256:sha,cues:cues.length,review_candidates:cues.filter(c=>c.needs_review).length,gaps:0,decision_template:subtitleDecisionTemplate({publisher:false,original:true,media:mediaHash,subtitle:sub.sha,comparison:sha}),decision_guidance:SUBTITLE_DECISION_GUIDANCE};
    }
    if(op==="compare"){
      const windows=await evidence("v3_full_asr_window");
      const nonEnglish=Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter(Number.isSafeInteger):[];
      const valid=validateBbcSrt(readFileSync(sub.p,"utf8"),undefined,nonEnglish);
      if(!valid.ok)throw Error("BBC_V3_SRT_INVALID:"+valid.errors.slice(0,5).join(","));
      const captions=await evidence("v3_source_caption");
      const caption=publisher?captions.find(r=>r.sha===gate.caption_sha256):captions.find(r=>r.data.status==="AVAILABLE")??captions.find(r=>r.data.status==="UNAVAILABLE")??captions.at(-1);
      if(!caption)throw Error("BBC_V3_SOURCE_CAPTION_ATTEMPT_REQUIRED");
      const r=await python({op:publisher?"publisher-compare":op,subtitle:sub.p,windows:windows.map(x=>x.path),caption:caption.path,...(publisher?{gate_sha256:hashCanonical(gate)}:{})});
      const sha=await record(comparisonType,r.path,hashCanonical({media:mediaHash,subtitle:sub.sha}),r.data.schema);
      await checkpoint({v3_comparison:{sha256:sha,media_sha256:mediaHash,subtitle_sha256:sub.sha}});
      return {status:"REVIEW_REQUIRED",artifact_sha256:sha,cues:r.data.cues.length,review_candidates:r.data.cues.filter((x:any)=>x.needs_review).length,gaps:r.data.gaps.length,...(publisher?{source_review_candidates:r.data.source_rows.filter((x:any)=>x.needs_review).length}:{}),decision_template:subtitleDecisionTemplate({publisher,media:mediaHash,subtitle:sub.sha,comparison:sha,...(publisher?{publisherReview:requireHash(gate.review_sha256)}:{})}),decision_guidance:SUBTITLE_DECISION_GUIDANCE};
    }
    if(op==="freeze"){
      const comparison=(await evidence(comparisonType,hashCanonical({media:mediaHash,subtitle:sub.sha}))).find(r=>r.data.subtitle_sha256===sub.sha);
      if(!comparison||(publisher?(comparison.data.schema!=="bbc-publisher-caption-comparison-v1"||comparison.data.gate_sha256!==hashCanonical(gate)||comparison.data.caption_sha256!==gate.caption_sha256||comparison.data.coverage!=="complete_source_caption_with_sampled_audio"):original?(comparison.data.schema!=="bbc-original-comparison-v1"||comparison.data.coverage!=="complete_original_script"||comparison.data.script_sha256!==obj(cp.original).script_sha256):(comparison.data.schema!=="bbc-full-comparison-v3"||comparison.data.decoded_coverage!=="full")))throw Error("BBC_V3_CURRENT_COMPARISON_REQUIRED");
      if(!validateBbcSrt(readFileSync(sub.p,"utf8"),comparison.data.duration_ms,Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter(Number.isSafeInteger):[]).ok)throw Error("BBC_V3_SRT_INVALID");
      const decision=await checked(input.decisionPath),data=readJson(decision.p);
      const dependencyMismatch=data.hashes?.media!==mediaHash||data.hashes?.subtitle!==sub.sha||!Array.isArray(data.coverage?.evidence)||!data.coverage.evidence.includes(comparison.sha)||(publisher&&!data.coverage.evidence.includes(gate.review_sha256));
      const result=assessBbcQualityPolicyV2(data,publisher,original);
      if(dependencyMismatch||result.decision!=="SEMANTIC_ACCEPTED"){
        const blockers=[...(dependencyMismatch?["DECISION_DEPENDENCY_MISMATCH"]:[]),...result.blockers];
        return {...result,status:"REVIEW_REQUIRED",decision:"REVIEW_REQUIRED",blockers,recovery:subtitleRecoveryPlan(blockers),decision_template:subtitleDecisionTemplate({publisher,original,media:mediaHash,subtitle:sub.sha,comparison:comparison.sha,...(publisher?{publisherReview:requireHash(gate.review_sha256)}:{})}),decision_guidance:SUBTITLE_DECISION_GUIDANCE};
      }
      await checkLease();
      await record("bilingual_srt",sub.p,mediaHash,"bilingual-srt-v1");
      const sha=await record("v3_subtitle_decision",decision.p,sub.sha,"bbc-quality-policy-v2");
      const payload={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:mediaHash,subtitle_sha256:sub.sha,comparison_sha256:comparison.sha,decision_sha256:sha,...(publisher?{transcript_path:"PUBLISHER",publisher_gate_sha256:hashCanonical(gate)}:original?{transcript_path:"ORIGINAL",script_sha256:obj(cp.original).script_sha256}:{})};
      await checkLease();
      const receipt=await submitReceiptRemote(config,jobId,fence,{receiptType:"subtitle_review",receiptSha256:hashCanonical(payload),dependencyHash:sub.sha,validatorVersion:"bbc-quality-v3",payload});
      await checkpoint({hashes:{media:mediaHash,subtitle:sub.sha,learning_content:null},v3_freeze:payload,v3_final_preflight:null});
      return {status:"FROZEN",...payload,receipt,accepted_non_material:result.accepted_non_material,recovery:subtitleRecoveryPlan([])};
    }
    throw Error("BBC_V3_OPERATION_INVALID");
  }finally{await leaseHeartbeat.stop();rmSync(scratch,{recursive:true,force:true});}
}
