import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertBbcLibraryPath, assessBbcQualityPolicyV2, validateBbcSrt } from "./bbc-quality.js";
import { bbcVideoId } from "../coordinator/job-key.js";
import { getRemoteJob, listArtifactsRemote, downloadArtifactRemote, uploadArtifactRemote, renewRemote, checkpointRemote, submitReceiptRemote, hashCanonical, resolveBbcArtifactRoot, type RemoteConfig } from "../coordinator/bbc-client.js";

const exec = promisify(execFile);
const HASH = /^[a-f0-9]{64}$/;
const obj = (v:unknown):Record<string,any> => v && typeof v==="object" && !Array.isArray(v) ? v as Record<string,any> : {};
const requireHash = (v:unknown):string => {if(typeof v!=="string"||!HASH.test(v))throw Error("BBC_V3_HASH_REQUIRED");return v;};
async function digest(path:string){const h=createHash("sha256");for await(const chunk of createReadStream(path))h.update(chunk as Buffer);return h.digest("hex");}
function readJson(path:string){if(lstatSync(path).size>64*1024*1024)throw Error("BBC_V3_EVIDENCE_TOO_LARGE");return obj(JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/,"")));}
export type V3Operation = "preflight"|"captions"|"full-window"|"full-summary"|"targeted"|"compare"|"freeze"|"final-preflight"|"rewind";
export type V3Input = {op:V3Operation;jobId:string;fence:number;mediaPath?:string;subtitlePath?:string;learningPath?:string;decisionPath?:string;windowIndex?:number;language?:string;issueId?:string;severity?:string;startMs?:number;endMs?:number;priorAttempts?:number};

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
const activeOperations=new Set<string>();
export async function runBbcQualityV3(config:RemoteConfig,input:V3Input){
  const key=input.jobId;
  if(activeOperations.has(key))throw Error("BBC_V3_OPERATION_ALREADY_RUNNING");
  activeOperations.add(key);
  try{return await runV3Operation(config,input);}finally{activeOperations.delete(key);}
}
async function runV3Operation(config:RemoteConfig,input:V3Input){
  const {jobId,fence,op}=input, remote=await getRemoteJob(config,jobId,fence), job=remote.job, cp=obj(job.checkpoint), hashes=obj(cp.hashes);
  const stage=String(job.stage),video=bbcVideoId(String(job.job_key));
  if(job.status!=="RUNNING"||job.lease_owner!==config.workerId||!video||job.workflow_id!=="bbc-pipeline-v1")throw Error("BBC_V3_ACTIVE_JOB_REQUIRED");
  const allowed:Record<V3Operation,string[]>={
    preflight:["DOWNLOAD"],captions:["DOWNLOAD","TRANSCRIPTION"],"full-window":["TRANSCRIPTION"],"full-summary":["TRANSCRIPTION"],targeted:["TRANSCRIPTION","SUBTITLE_REVIEW"],
    compare:["SUBTITLE_REVIEW"],freeze:["SUBTITLE_REVIEW"],"final-preflight":["CONTENT_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"],
    rewind:["LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"]};
  if(!allowed[op].includes(stage))throw Error("BBC_V3_STAGE_REQUIRED");
  const limits=obj(remote.publication_limits);
  if(!Number.isSafeInteger(limits.artifact_bytes)||limits.artifact_bytes<=0||!Number.isSafeInteger(limits.media_bytes)||!Number.isSafeInteger(limits.small_bytes)||!Number.isSafeInteger(limits.title_chars))throw Error("BBC_V3_COORDINATOR_UPDATE_REQUIRED");
  if(op!=="preflight"&&cp.quality_pipeline_version!==3)throw Error("BBC_V3_PREFLIGHT_REQUIRED");
  const root=resolveBbcArtifactRoot(),scratch=join(root,"quality-v3",randomUUID());
  // Renew throughout bounded local work; failed heartbeat cancels subprocess and prevents uploads.
  const controller=new AbortController();let renewing:Promise<unknown>|undefined,heartbeatError:unknown;
  await renewRemote(config,jobId,fence);
  const heartbeat=setInterval(()=>{if(!renewing&&!heartbeatError)renewing=renewRemote(config,jobId,fence).catch(e=>{heartbeatError=e;controller.abort();}).finally(()=>{renewing=undefined;});},45_000);
  const checkLease=async()=>{if(renewing)await renewing;if(heartbeatError)throw Error("BBC_V3_HEARTBEAT_FAILED");await renewRemote(config,jobId,fence);};
  try{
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
    if(!registered(mediaHash,"media"))throw Error("BBC_V3_REGISTER_MEDIA_FIRST");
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
      await exec(process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3"),[fileURLToPath(new URL("../../scripts/bbc-quality-v3.py",import.meta.url)),request,out],{env,signal:controller.signal,timeout:260_000,maxBuffer:1024*1024,windowsHide:true});
      await checkLease();return {path:out,data:readJson(out)};
    };
    mkdirSync(scratch,{recursive:true,mode:0o700});
    if(op==="rewind"){
      // Server owns the transition; cannot be applied to a completed or publisher-owned job.
      await checkLease();return await checkpointRemote(config,jobId,fence,{stage,status:"RUNNING",patch:{quality_v3_rewind:true}});
    }
    if(op==="preflight"){
      const r=await python({op,limits,title_length:String(job.title??"").trim().length});
      const sha=await record("v3_publication_preflight",r.path,mediaHash,r.data.schema);
      await checkpoint({quality_pipeline_version:3,hashes:{...hashes,media:mediaHash},v3_preflight:{sha256:sha,status:r.data.status,media_sha256:mediaHash,duration_ms:r.data.duration_ms}});
      return {...r.data,artifact_sha256:sha};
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
      const existing=saved.find(r=>["AVAILABLE","UNAVAILABLE"].includes(r.data.status))??(saved.length>=2?saved.at(-1):undefined);
      if(existing){await checkpoint({v3_source_caption:{sha256:existing.sha,status:existing.data.status,kind:existing.data.kind??null,language:existing.data.language??null}});return {status:existing.data.status,kind:existing.data.kind,artifact_sha256:existing.sha,reused:true};}
      const r=await python({op});
      // Each failed attempt must be countable even if provider returns the same error.
      if(r.data.status==="RETRYABLE"){r.data.attempt=saved.length+1;writeFileSync(r.path,JSON.stringify(r.data));}
      const sha=await record("v3_source_caption",r.path,mediaHash,r.data.schema);
      await checkpoint({v3_source_caption:{sha256:sha,status:r.data.status,kind:r.data.kind??null,language:r.data.language??null}});
      return {status:r.data.status,kind:r.data.kind,reason:r.data.reason,artifact_sha256:sha};
    }
    if(op==="full-window"){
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
      const windows=await evidence("v3_full_asr_window");
      const r=await python({op,windows:windows.map(x=>x.path)});
      const sha=await record("asr_candidate",r.path,mediaHash,r.data.schema);
      await checkpoint({v3_full_asr:{sha256:sha,media_sha256:mediaHash,duration_ms:r.data.duration_ms,windows:r.data.windows,decoded_coverage:"full"}});
      return {status:"SAVED",artifact_sha256:sha,window_count:r.data.windows.length,segments:r.data.segments.length,decoded_coverage:"full"};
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
    if(op==="compare"){
      const windows=await evidence("v3_full_asr_window");
      const nonEnglish=Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter(Number.isSafeInteger):[];
      const valid=validateBbcSrt(readFileSync(sub.p,"utf8"),undefined,nonEnglish);
      if(!valid.ok)throw Error("BBC_V3_SRT_INVALID:"+valid.errors.slice(0,5).join(","));
      const captions=await evidence("v3_source_caption");
      const caption=captions.find(r=>r.data.status==="AVAILABLE")??captions.find(r=>r.data.status==="UNAVAILABLE")??captions.at(-1);
      if(!caption)throw Error("BBC_V3_SOURCE_CAPTION_ATTEMPT_REQUIRED");
      const r=await python({op,subtitle:sub.p,windows:windows.map(x=>x.path),caption:caption.path});
      const sha=await record("v3_full_comparison",r.path,hashCanonical({media:mediaHash,subtitle:sub.sha}),r.data.schema);
      await checkpoint({v3_comparison:{sha256:sha,media_sha256:mediaHash,subtitle_sha256:sub.sha}});
      return {status:"REVIEW_REQUIRED",artifact_sha256:sha,cues:r.data.cues.length,review_candidates:r.data.cues.filter((x:any)=>x.needs_review).length,gaps:r.data.gaps.length};
    }
    if(op==="freeze"){
      const comparison=(await evidence("v3_full_comparison",hashCanonical({media:mediaHash,subtitle:sub.sha}))).find(r=>r.data.subtitle_sha256===sub.sha);
      if(!comparison||comparison.data.schema!=="bbc-full-comparison-v3"||comparison.data.decoded_coverage!=="full")throw Error("BBC_V3_CURRENT_COMPARISON_REQUIRED");
      if(!validateBbcSrt(readFileSync(sub.p,"utf8"),comparison.data.duration_ms,Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter(Number.isSafeInteger):[]).ok)throw Error("BBC_V3_SRT_INVALID");
      const decision=await checked(input.decisionPath),data=readJson(decision.p);
      if(data.hashes?.media!==mediaHash||data.hashes?.subtitle!==sub.sha||!Array.isArray(data.coverage?.evidence)||!data.coverage.evidence.includes(comparison.sha))throw Error("BBC_V3_DECISION_DEPENDENCY_MISMATCH");
      const result=assessBbcQualityPolicyV2(data);if(result.decision!=="SEMANTIC_ACCEPTED")return result;
      await checkLease();
      await record("bilingual_srt",sub.p,mediaHash,"bilingual-srt-v1");
      const sha=await record("v3_subtitle_decision",decision.p,sub.sha,"bbc-quality-policy-v2");
      const payload={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:mediaHash,subtitle_sha256:sub.sha,comparison_sha256:comparison.sha,decision_sha256:sha};
      const receipt=await submitReceiptRemote(config,jobId,fence,{receiptType:"subtitle_review",receiptSha256:hashCanonical(payload),dependencyHash:sub.sha,validatorVersion:"bbc-quality-v3",payload});
      await checkpoint({hashes:{media:mediaHash,subtitle:sub.sha,learning_content:null},v3_freeze:payload,v3_final_preflight:null});
      return {status:"FROZEN",...payload,receipt};
    }
    throw Error("BBC_V3_OPERATION_INVALID");
  }finally{clearInterval(heartbeat);if(renewing)await renewing;rmSync(scratch,{recursive:true,force:true});}
}
