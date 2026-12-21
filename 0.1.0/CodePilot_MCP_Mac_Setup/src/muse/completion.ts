import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { rm } from "node:fs/promises";
import { bbcVideoId, isOriginalJob } from "../coordinator/job-key.js";
import { checkpointRemote, getRemoteJob, listCategoriesRemote, listArtifactsRemote, downloadArtifactRemote, uploadArtifactRemote, listQualityReceiptsRemote, submitReceiptRemote, resolveBbcArtifactRoot, hashCanonical, startLeaseHeartbeat, type RemoteConfig } from "../coordinator/bbc-client.js";
import { canonicalBbcValidationPaths, validateBbcSrt, validateBbcArtifacts, validateAudioLearningArtifacts, validateBbcLearningSidecar } from "../workflows/bbc-quality.js";
import { runBbcQualityV3 } from "../workflows/bbc-quality-v3.js";
import { mkdtemp, copyFile } from "node:fs/promises";
import { join } from "node:path";

type Data=Record<string,unknown>;
type Lease={job_id:string;fencing_token:number;agent_slot:number};
export type CompletionInput=Lease&{candidate_sha256?:string|undefined;review_sha256?:string|undefined;category?:string|undefined;taxonomy_hash?:string|undefined;reason?:string|undefined};
const obj=(v:unknown):Data=>v&&typeof v==="object"&&!Array.isArray(v)?v as Data:{};
const sha=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v)?v:(()=>{throw Error("MUSE_COMPLETION_HASH_REQUIRED");})();
const text=(v:unknown)=>typeof v==="string"&&v.trim().length>=12&&v.length<=2000;
export const SEMANTIC_REVIEW_SCHEMA="muse-semantic-review-v1";
export const SEMANTIC_REVIEW_DISPOSITION="accepted";


/** Evidence contract, not a semantic oracle. The agent actually reviews the content and supplies
 * a complete, item-bound review artifact. The server validates its identity and coverage only. */
export function checkReview(value:unknown,kind:"translation"|"learning"|"asr",hashes:Data,expected:Data[]){
  const r=obj(value);
  if(r.schema!==SEMANTIC_REVIEW_SCHEMA)throw Error("MUSE_SEMANTIC_REVIEW_INCOMPLETE_SCHEMA");
  if(r.kind!==kind)throw Error("MUSE_SEMANTIC_REVIEW_INCOMPLETE_KIND");
  if(hashCanonical(obj(r.hashes))!==hashCanonical(hashes))throw Error("MUSE_SEMANTIC_REVIEW_INCOMPLETE_HASHES");
  if(!text(r.context_review))throw Error("MUSE_SEMANTIC_REVIEW_INCOMPLETE_CONTEXT");
  if(!Array.isArray(r.rows)||r.rows.length!==expected.length||!expected.length)throw Error("MUSE_SEMANTIC_REVIEW_INCOMPLETE_ROW_COUNT");
  const rows=new Map<string,Data>();
  for(const raw of r.rows){const row=obj(raw);if(typeof row.id!=="string"||rows.has(row.id)||row.disposition!==SEMANTIC_REVIEW_DISPOSITION||!text(row.rationale))throw Error("MUSE_SEMANTIC_REVIEW_BLOCKED");rows.set(row.id,row);}
  for(const item of expected){const row=rows.get(String(item.id));if(!row)throw Error("MUSE_SEMANTIC_REVIEW_DEPENDENCY_MISMATCH_ROW_ID");if(row.sha256!==item.sha256)throw Error("MUSE_SEMANTIC_REVIEW_DEPENDENCY_MISMATCH_ROW_SHA");}
  return {reviewed_count:expected.length,review_scope:"agent_semantic_attestation",context_review:r.context_review};
}

export function asrReviewContract(cp:Data,transcript:string,value:unknown){
  const media=sha(obj(cp.hashes).media),full=obj(cp.v3_full_asr),d=obj(value);
  if(cp.v3_transcript_path!=="ASR"||full.sha256!==transcript||full.media_sha256!==media||full.decoded_coverage!=="full"||d.media_sha256!==media||d.decoded_coverage!=="full"||!Array.isArray(d.segments)||!d.segments.length)throw Error("MUSE_LOCAL_ASR_CANDIDATE_INVALID");
  return {kind:"asr" as const,hashes:{media,transcript},rows:d.segments.map((x,i)=>({id:"segment:"+i,sha256:hashCanonical(x)}))};
}

export function translationReviewContract(cp:Data,subtitle:string,srt:string){
  const h=obj(cp.hashes),media=sha(h.media);
  const duration=Number(obj(cp.v3_preflight).duration_ms);
  if(!Number.isSafeInteger(duration)||duration<1000)throw Error("MUSE_COMPLETION_MEDIA_PREFLIGHT_REQUIRED");
  const nonEnglish=Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter((x):x is number=>Number.isSafeInteger(x)):[];
  const checked=validateBbcSrt(srt,duration,nonEnglish);
  if(!checked.ok)throw Error("MUSE_COMPLETION_SRT_INVALID");
  const transcript=cp.v3_transcript_path==="PUBLISHER"?sha(obj(cp.v3_publisher_gate).review_sha256):cp.v3_transcript_path==="ORIGINAL"?sha(obj(cp.original).script_sha256):sha(obj(cp.v3_full_asr).sha256);
  return {kind:"translation" as const,hashes:{media,subtitle,transcript},rows:checked.cues.map(c=>({id:String(c.index),sha256:hashCanonical(c)}))};
}
export function learningReviewContract(cp:Data,learning:string,value:unknown){
  const h=obj(cp.hashes),media=sha(h.media),subtitle=sha(h.subtitle),doc=obj(value);
  if(!Array.isArray(doc.items)||!Array.isArray(doc.sentences)||!doc.items.length||!doc.sentences.length||doc.summary===undefined)throw Error("MUSE_LEARNING_DOCUMENT_INVALID");
  const rows=[{id:"summary",sha256:hashCanonical(doc.summary)},...doc.sentences.map(x=>({id:"sentence:"+String(obj(x).sentenceId),sha256:hashCanonical(x)})),...doc.items.map(x=>({id:"item:"+String(obj(x).itemId),sha256:hashCanonical(x)}))];
  return {kind:"learning" as const,hashes:{media,subtitle,learning_content:learning},rows};
}
export async function reviewTemplate(config:RemoteConfig,a:Lease&{candidate_sha256:string;offset:number;limit:number}){
  const job=(await getRemoteJob(config,a.job_id,a.fencing_token)).job,cp=obj(job.checkpoint),h=obj(cp.hashes),stage=String(job.stage);
  if(job.workflow_id!=="bbc-pipeline-v1"||job.status!=="RUNNING"||job.lease_owner!==config.workerId||cp.quality_pipeline_version!==3)throw Error("MUSE_COMPLETION_ACTIVE_V3_REQUIRED");
  if(!["TRANSCRIPTION","SUBTITLE_GENERATION","LEARNING_CONTENT_GENERATION"].includes(stage))throw Error("MUSE_REVIEW_TEMPLATE_STAGE_INVALID");
  const candidate=sha(a.candidate_sha256),translation=stage==="SUBTITLE_GENERATION",asr=stage==="TRANSCRIPTION";
  const refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
  if(!refs.some(r=>r.sha256===candidate&&r.artifact_type===(asr?"asr_candidate":translation?"bilingual_srt_candidate":"learning_content_candidate")&&r.stage===stage&&r.dependency_hash===(asr||translation?h.media:h.subtitle)&&Number(r.size_bytes)>0&&Number(r.size_bytes)<=(asr?16:translation?8:2)*1024*1024))throw Error("MUSE_COMPLETION_ARTIFACT_REQUIRED");
  const path=(await downloadArtifactRemote(config,a.job_id,a.fencing_token,candidate)).local_cache_path;
  const raw=await readFile(path,"utf8"),contract=asr?asrReviewContract(cp,candidate,JSON.parse(raw)):translation?translationReviewContract(cp,candidate,raw):learningReviewContract(cp,candidate,JSON.parse(raw));
  const end=Math.min(a.offset+a.limit,contract.rows.length);
  return {schema:SEMANTIC_REVIEW_SCHEMA,kind:contract.kind,hashes:contract.hashes,candidate_sha256:candidate,total_rows:contract.rows.length,offset:a.offset,next_offset:end<contract.rows.length?end:null,rows:contract.rows.slice(a.offset,end),review_draft:{schema:SEMANTIC_REVIEW_SCHEMA,kind:contract.kind,hashes:contract.hashes,context_review:"",rows:contract.rows.slice(a.offset,end).map(row=>({...row,disposition:null,rationale:""}))},instructions:"Copy review_draft and combine its rows across all pages of the same candidate and hashes. Fill substantive context_review and each row disposition (accepted only after actual review) and rationale. Do not use decision as a row field. Minor non-material issues may be accepted with rationale; correct material learning errors. Never invent acceptance."};
}

export async function completeStage(config:RemoteConfig,a:CompletionInput){
  const heartbeat=startLeaseHeartbeat(config,a.job_id,a.fencing_token);
  try{await heartbeat.check();return await completeStageInner(config,a,heartbeat.signal,heartbeat.check);}finally{await heartbeat.stop();}
}
async function completeStageInner(config:RemoteConfig,a:CompletionInput,signal:AbortSignal,checkLease:()=>Promise<void>){
  const job=(await getRemoteJob(config,a.job_id,a.fencing_token)).job, cp=obj(job.checkpoint),h=obj(cp.hashes), stage=String(job.stage);
  if(job.workflow_id!=="bbc-pipeline-v1"||job.status!=="RUNNING"||job.lease_owner!==config.workerId||cp.quality_pipeline_version!==3)throw Error("MUSE_COMPLETION_ACTIVE_V3_REQUIRED");
  if(!["CLASSIFICATION","SUBTITLE_GENERATION","LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","LOCAL_PUBLICATION"].includes(stage))throw Error("MUSE_COMPLETION_STAGE_INVALID");
  if(stage==="CLASSIFICATION"){
    const taxonomy=await listCategoriesRemote(config);
    if(!a.category||a.category.length>60||a.category.includes("/")||!text(a.reason)||a.taxonomy_hash!==taxonomy.taxonomy_hash||taxonomy.root!=="英文學習")throw Error("MUSE_CATEGORY_DECISION_INVALID");
    const category=Object.hasOwn(taxonomy.aliases,a.category)?taxonomy.aliases[a.category]!:a.category;
    if(typeof category!=="string"||!category.trim()||category.trim()!==category||category.length>60||/[\\/\x00-\x1f]/.test(category)||category==="英文學習"||category==="BBC News 待分類")throw Error("MUSE_CATEGORY_DECISION_INVALID");
    const exists=taxonomy.categories.includes(category);
    return checkpointRemote(config,a.job_id,a.fencing_token,{stage,status:"PENDING",checkpoint:{category,category_resolution:{mode:exists?"existing":"create",category,taxonomy_hash:taxonomy.taxonomy_hash,reason:a.reason}}});
  }
  const media=sha(h.media), refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
  async function path(value:unknown,type:string|string[],dependency?:string,max=256*1024*1024,currentStage=false){
    const hash=sha(value),types=Array.isArray(type)?type:[type];
    if(!refs.some(r=>r.sha256===hash&&types.includes(String(r.artifact_type))&&(!dependency||r.dependency_hash===dependency)&&Number(r.size_bytes)>0&&Number(r.size_bytes)<=max&&(!currentStage||r.stage===stage)))throw Error("MUSE_COMPLETION_ARTIFACT_REQUIRED");
    return (await downloadArtifactRemote(config,a.job_id,a.fencing_token,hash)).local_cache_path;
  }
  async function receipt(type:string,dep:string,payload:Data){
    await checkLease();
    return submitReceiptRemote(config,a.job_id,a.fencing_token,{receiptType:type,dependencyHash:dep,receiptSha256:hashCanonical(payload),validatorVersion:"muse-stage-adapter-v1",payload});
  }
  const advance=async(patch?:Data)=>{await checkLease();return checkpointRemote(config,a.job_id,a.fencing_token,{stage,status:"PENDING",...(patch?{checkpoint:patch}:{})});};
  const nonEnglish=Array.isArray(cp.non_english_cue_indexes)?cp.non_english_cue_indexes.filter((x):x is number=>Number.isSafeInteger(x)):[];
  const duration=Number(obj(cp.v3_preflight).duration_ms);
  if(!Number.isSafeInteger(duration)||duration<1000)throw Error("MUSE_COMPLETION_MEDIA_PREFLIGHT_REQUIRED");
  const subtitle=stage==="SUBTITLE_GENERATION"?sha(a.candidate_sha256):sha(h.subtitle);
  const srt=await path(subtitle,stage==="SUBTITLE_GENERATION"?"bilingual_srt_candidate":"bilingual_srt",media,8*1024*1024,stage==="SUBTITLE_GENERATION");
  const srtBytes=await readFile(srt);
  const checked=validateBbcSrt(srtBytes.toString("utf8"),duration,nonEnglish);
  if(!checked.ok)throw Error("MUSE_COMPLETION_SRT_INVALID");
  if(stage==="SUBTITLE_GENERATION"){
    if(isOriginalJob(String(job.job_key),cp)){
      const original=obj(cp.original);
      if(!refs.some(r=>r.sha256===original.script_sha256&&r.artifact_type==="original_script"))throw Error("MUSE_COMPLETION_ARTIFACT_REQUIRED");
      if(!refs.some(r=>r.sha256===media&&["media","original_media"].includes(String(r.artifact_type))))throw Error("MUSE_COMPLETION_ARTIFACT_REQUIRED");
    }
    const review=sha(a.review_sha256);
    const reviewPath=await path(review,"muse_translation_review",subtitle,2*1024*1024,true);
    const contract=translationReviewContract(cp,subtitle,srtBytes.toString("utf8"));
    const transcript=contract.hashes.transcript;
    const evidence=checkReview(JSON.parse(await readFile(reviewPath,"utf8")),contract.kind,contract.hashes,contract.rows);
    await receipt("translation_review",subtitle,{...evidence,ok:true,media_sha256:media,subtitle_sha256:subtitle,transcript_sha256:transcript,review_sha256:review});
    return advance({hashes:{...h,subtitle,learning_content:null}});
  }
  const learning=stage==="LEARNING_CONTENT_GENERATION"?sha(a.candidate_sha256):sha(h.learning_content);
  const learningPath=await path(learning,stage==="LOCAL_PUBLICATION"?"learning_content":"learning_content_candidate",subtitle,2*1024*1024,stage==="LEARNING_CONTENT_GENERATION");
  const root=resolveBbcArtifactRoot();
  if(stage==="LEARNING_CONTENT_GENERATION"){
    const review=sha(a.review_sha256), reviewPath=await path(review,"muse_learning_review",learning,2*1024*1024,true);
    const contract=learningReviewContract(cp,learning,JSON.parse(await readFile(learningPath,"utf8")));
    const evidence=checkReview(JSON.parse(await readFile(reviewPath,"utf8")),contract.kind,contract.hashes,contract.rows);
    const dir=await mkdtemp(join(root,"muse-kit-"));
    try{
      const sub=join(dir,"reviewed.srt"),docPath=join(dir,"reviewed.learning.json");
      await copyFile(srt,sub);await copyFile(learningPath,docPath);
      const validated=await validateBbcLearningSidecar(sub,docPath,root);
      if(validated.srt_sha256!==subtitle||validated.learning_content_sha256!==learning)throw Error("MUSE_LEARNING_HASH_CHANGED");
      await receipt("learning_review",learning,{...evidence,kit_validation:"valid",media_sha256:media,subtitle_sha256:subtitle,learning_content_sha256:learning,review_sha256:review});
      return advance({hashes:{...h,learning_content:learning}});
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  const mediaPath=await path(media,["media","original_media"]);
  const hashes={media,subtitle,learning_content:learning}, combined=hashCanonical(hashes);
  if(stage==="CONTENT_VALIDATION"&&isOriginalJob(String(job.job_key),cp)){
    const dir=await mkdtemp(join(root,"muse-original-validation-"));
    try{
      const stem=join(dir,"original"),sub=stem+".srt",docPath=stem+".learning.json";
      await copyFile(srt,sub);await copyFile(learningPath,docPath);
      const result=await validateAudioLearningArtifacts({media_path:mediaPath,subtitle_path:sub,learning_content_path:docPath,media_hash:media,subtitle_hash:subtitle,learning_content_hash:learning,non_english_cues:nonEnglish,library_root:root,signal});
      if(!result.ok||result.stale||hashCanonical(result.hashes)!==combined)throw Error("MUSE_CONTENT_VALIDATION_FAILED");
      await checkLease();
      await uploadArtifactRemote(config,{jobId:a.job_id,fencingToken:a.fencing_token,filePath:learningPath,artifactType:"learning_content",dependencyHash:subtitle,expectedSha256:learning});
      await receipt("content_validation",combined,{ok:true,stale:false,hashes,media_sha256:media,subtitle_sha256:subtitle,learning_content_sha256:learning,media_decoded:true,kit_validation:"valid",source_type:"original"});
      return await advance();
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  if(stage==="CONTENT_VALIDATION"){
    const video=bbcVideoId(String(job.job_key));if(!video)throw Error("MUSE_VIDEO_ID_INVALID");
    const paths=await canonicalBbcValidationPaths({video_id:video,library_root:root,media_path:mediaPath,subtitle_path:srt,learning_content_path:learningPath,media_hash:media,subtitle_hash:subtitle,learning_content_hash:learning});
    try{
      const result=await validateBbcArtifacts({video_id:video,...paths,media_hash:media,subtitle_hash:subtitle,learning_content_hash:learning,non_english_cues:nonEnglish,library_root:root,signal});
      if(!result.ok||result.stale||hashCanonical(result.hashes)!==combined)throw Error("MUSE_CONTENT_VALIDATION_FAILED");
      await checkLease();
      await uploadArtifactRemote(config,{jobId:a.job_id,fencingToken:a.fencing_token,filePath:learningPath,artifactType:"learning_content",dependencyHash:subtitle,expectedSha256:learning});
      await receipt("content_validation",combined,{ok:true,stale:false,hashes,media_sha256:media,subtitle_sha256:subtitle,learning_content_sha256:learning,media_decoded:true,kit_validation:"valid"});
      return await advance();
    }finally{if(paths.staged)await rm(dirname(paths.media_path),{recursive:true,force:true});}
  }
  const receipts=(await listQualityReceiptsRemote(config,a.job_id,a.fencing_token)).receipts;
  const trusted=receipts.find(r=>r.stage==="NATIVE_VALIDATION"&&r.receipt_type==="native_validation"&&r.validator_version==="coordinator-native-dart-v1"&&r.dependency_hash===combined&&obj(r.payload).status==="PASSED"&&obj(r.payload).source==="coordinator-native-dart-v1"&&r.receipt_sha256===hashCanonical(r.payload));
  if(!trusted)throw Error("MUSE_LOCAL_NATIVE_RECEIPT_REQUIRED");
  const result=obj(await runBbcQualityV3(config,{op:"final-preflight",jobId:a.job_id,fence:a.fencing_token,subtitlePath:srt,learningPath}));
  if(result.status!=="READY")throw Error("MUSE_LOCAL_PREFLIGHT_BLOCKED");
  await receipt("local_publication",combined,{status:"READY",media_sha256:media,subtitle_sha256:subtitle,learning_content_sha256:learning,native_receipt_id:trusted.receipt_id,preflight_sha256:result.artifact_sha256});
  return advance();
}
