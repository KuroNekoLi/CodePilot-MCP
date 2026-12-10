import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {readFile, mkdir, mkdtemp, lstat, realpath} from "node:fs/promises";
import {join, relative, isAbsolute, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {bbcVideoId} from "../coordinator/job-key.js";
import {isYoutubeDiscoveryInRange,resolveYoutubeDateRange} from "../coordinator/bbc-retention.js";
import {getRemoteJob,listArtifactsRemote,downloadArtifactRemote,uploadArtifactRemote,resolveBbcArtifactRoot,renewRemote,checkpointRemote,submitReceiptRemote,listQualityReceiptsRemote,hashCanonical,preparePublicationRemote,type RemoteConfig} from "../coordinator/bbc-client.js";
import {runBbcQualityV3} from "../workflows/bbc-quality-v3.js";
import {checkReview} from "./completion.js";

type Data=Record<string,unknown>;
export type LocalLease={job_id:string;fencing_token:number;agent_slot:number};
const obj=(v:unknown):Data=>v&&typeof v==="object"&&!Array.isArray(v)?v as Data:{};
const sha=(v:unknown):string=>{if(typeof v!=="string"||!/^[a-f0-9]{64}$/.test(v))throw Error("MUSE_LOCAL_HASH_REQUIRED");return v;};
const exec=promisify(execFile);
export function localChildEnvironment(env:NodeJS.ProcessEnv=process.env){
  // An executable and its arguments are fixed by the adapter; never accept them from a remote caller.
  const clean={...env};
  for(const k of Object.keys(clean))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY|MUSE_CLIENT_KEY|MUSE_WORKER_ID/i.test(k))delete clean[k];
  return clean;
}
export function assertLocalJob(job:Data,workerId:string,stage:string,now=Date.now()){
  const cp=obj(job.checkpoint);
  if(job.workflow_id!=="bbc-pipeline-v1"||job.status!=="RUNNING"||job.lease_owner!==workerId||job.stage!==stage||
     !isYoutubeDiscoveryInRange(cp,now,resolveYoutubeDateRange("today",undefined,undefined,now)))throw Error("MUSE_LOCAL_ACTIVE_TODAY_JOB_REQUIRED");
  if(!["DISCOVERY","DOWNLOAD"].includes(stage)&&cp.quality_pipeline_version!==3)throw Error("MUSE_LOCAL_V3_REQUIRED");
  if(!bbcVideoId(String(job.job_key)))throw Error("MUSE_VIDEO_ID_INVALID");
  return cp;
}
async function jobFor(config:RemoteConfig,a:LocalLease,stage:string){
  const job=(await getRemoteJob(config,a.job_id,a.fencing_token)).job;
  return {job,cp:assertLocalJob(job,config.workerId,stage)};
}
async function withLease<T>(config:RemoteConfig,a:LocalLease,fn:(signal:AbortSignal,check:()=>Promise<void>)=>Promise<T>){
  await renewRemote(config,a.job_id,a.fencing_token);
  const controller=new AbortController();let renewal:Promise<unknown>|undefined,lost=false;
  const check=async()=>{if(renewal)await renewal;if(lost)throw Error("MUSE_LOCAL_LEASE_LOST");await renewRemote(config,a.job_id,a.fencing_token);};
  const timer=setInterval(()=>{if(!renewal&&!lost)renewal=renewRemote(config,a.job_id,a.fencing_token).catch(()=>{lost=true;controller.abort();}).finally(()=>{renewal=undefined;});},45_000);
  try{return await fn(controller.signal,check);}finally{clearInterval(timer);if(renewal)await renewal;}
}
async function registered(config:RemoteConfig,a:LocalLease,hash:string,type:string,dependency?:string,max=256*1024*1024){
  const refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
  if(!refs.some(r=>r.sha256===hash&&r.artifact_type===type&&Number(r.size_bytes)>0&&Number(r.size_bytes)<=max&&(!dependency||r.dependency_hash===dependency)))throw Error("MUSE_LOCAL_ARTIFACT_REQUIRED");
  return (await downloadArtifactRemote(config,a.job_id,a.fencing_token,hash)).local_cache_path;
}
function exactReceipt(config:RemoteConfig,a:LocalLease,type:string,dep:string,version:string,payload:Data){
  return submitReceiptRemote(config,a.job_id,a.fencing_token,{receiptType:type,dependencyHash:dep,receiptSha256:hashCanonical(payload),validatorVersion:version,payload});
}
export function downloadInvocation(video:string,dest:string,report:string){
  if(!/^[A-Za-z0-9_-]{11}$/.test(video)||!isAbsolute(dest)||!isAbsolute(report))throw Error("MUSE_LOCAL_DOWNLOAD_ARGUMENT_INVALID");
  return [fileURLToPath(new URL("../../skills/youtube-download/workflow.py",import.meta.url)),"download","https://www.youtube.com/watch?v="+video,"--dest",dest,"--format","m4a","--workers","1","--full-decode","--timeout","1800","--report",report];
}
export async function runLocalDownload(config:RemoteConfig,a:LocalLease){
  const {job,cp}=await jobFor(config,a,"DOWNLOAD"),video=bbcVideoId(String(job.job_key))!;
  return withLease(config,a,async(signal,check)=>{
    const refs=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).artifacts;
    const h=obj(cp.hashes);
    const mediaRefs=[...new Set(refs.filter(r=>r.artifact_type==="media").map(r=>String(r.sha256)))];
    let mediaPath:string,mediaHash:string,reused:boolean;
    if(h.media!==undefined&&h.media!==null){mediaHash=sha(h.media);mediaPath=await registered(config,a,mediaHash,"media");reused=true;}
    else if(mediaRefs.length===1){mediaHash=sha(mediaRefs[0]);mediaPath=await registered(config,a,mediaHash,"media");reused=true;}
    else{
      if(mediaRefs.length>1)throw Error("MUSE_LOCAL_MEDIA_AMBIGUOUS");
      const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
      const cache=await realpath(root);const scratch=await mkdtemp(join(cache,"muse-download-"));
      const dest=join(scratch,"media"),report=join(scratch,"result.json");await mkdir(dest,{mode:0o700});
      try{await exec(process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3"),downloadInvocation(video,dest,report),{env:localChildEnvironment(),windowsHide:true,timeout:3_900_000,maxBuffer:1024*1024,signal});}catch{throw Error("MUSE_LOCAL_DOWNLOAD_FAILED");}
      const stat=await lstat(report);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>64*1024)throw Error("MUSE_LOCAL_DOWNLOAD_REPORT_INVALID");
      const rows:unknown=JSON.parse(await readFile(report,"utf8"));
      if(!Array.isArray(rows)||rows.length!==1)throw Error("MUSE_LOCAL_DOWNLOAD_REPORT_INVALID");
      const row=obj(rows[0]);if(row.video_id!==video||row.full_decode!==true||!["DOWNLOADED","SKIPPED_VERIFIED"].includes(String(row.status))||typeof row.path!=="string")throw Error("MUSE_LOCAL_DOWNLOAD_FAILED");
      const file=await lstat(row.path);mediaPath=await realpath(row.path);
      const rel=relative(await realpath(dest),mediaPath);
      if(!file.isFile()||file.isSymbolicLink()||!rel||rel===".."||rel.startsWith(".."+sep)||isAbsolute(rel)||!mediaPath.toLowerCase().endsWith("["+video.toLowerCase()+"].m4a"))throw Error("MUSE_LOCAL_DOWNLOAD_PATH_INVALID");
      mediaHash=sha(row.sha256);await check();
      await uploadArtifactRemote(config,{jobId:a.job_id,fencingToken:a.fencing_token,filePath:mediaPath,artifactType:"media",expectedSha256:mediaHash});reused=false;
    }
    await check();
    // The existing V3 adapter verifies actual media, registers exact receipts and stores the canonical hash.
    const result=obj(await runBbcQualityV3(config,{op:"preflight",jobId:a.job_id,fence:a.fencing_token,mediaPath}));
    if(result.media_sha256!==mediaHash)throw Error("MUSE_LOCAL_MEDIA_HASH_MISMATCH");
    return {status:result.status,media_sha256:mediaHash,duration_ms:result.duration_ms,reused,media_validation_receipt:result.media_validation_receipt??null};
  });
}
export async function completeLocalAsr(config:RemoteConfig,a:LocalLease,reviewHash:string){
  const {cp}=await jobFor(config,a,"TRANSCRIPTION");
  const h=obj(cp.hashes),full=obj(cp.v3_full_asr),media=sha(h.media),transcript=sha(full.sha256);
  if(cp.v3_transcript_path!=="ASR"||full.media_sha256!==media||full.decoded_coverage!=="full")throw Error("MUSE_LOCAL_FULL_ASR_REQUIRED");
  return withLease(config,a,async(_signal,check)=>{
    const candidate=await registered(config,a,transcript,"asr_candidate",media,16*1024*1024);
    const review=await registered(config,a,sha(reviewHash),"muse_asr_review",transcript,16*1024*1024);
    const d=obj(JSON.parse(await readFile(candidate,"utf8")));
    if(d.media_sha256!==media||d.decoded_coverage!=="full"||!Array.isArray(d.segments)||!d.segments.length)throw Error("MUSE_LOCAL_ASR_CANDIDATE_INVALID");
    const evidence=checkReview(JSON.parse(await readFile(review,"utf8")),"asr",{media,transcript},d.segments.map((x,i)=>({id:"segment:"+i,sha256:hashCanonical(x)})));
    await check();
    await exactReceipt(config,a,"asr_review",media,"muse-local-asr-review-v1",{...evidence,ok:true,media_sha256:media,transcript_sha256:transcript,review_sha256:reviewHash,decoded_coverage:"full"});
    return checkpointRemote(config,a.job_id,a.fencing_token,{stage:"TRANSCRIPTION",status:"PENDING"});
  });
}
async function frozenInputs(config:RemoteConfig,a:LocalLease,cp:Data){
  const h=obj(cp.hashes),hashes={media:sha(h.media),subtitle:sha(h.subtitle),learning_content:sha(h.learning_content)};
  const subtitle=await registered(config,a,hashes.subtitle,"bilingual_srt",hashes.media);
  const learning=await registered(config,a,hashes.learning_content,"learning_content",hashes.subtitle);
  return {hashes,subtitle,learning,combined:hashCanonical(hashes)};
}
export async function runLocalNative(config:RemoteConfig,a:LocalLease){
  const {cp}=await jobFor(config,a,"NATIVE_VALIDATION");
  return withLease(config,a,async(signal,check)=>{
    const {hashes,subtitle,learning,combined}=await frozenInputs(config,a,cp);
    let result:Data;
    try{const out=await exec(process.execPath,[fileURLToPath(new URL("../../scripts/bbc-native-validate.mjs",import.meta.url)),subtitle,learning],{env:localChildEnvironment(),timeout:180_000,maxBuffer:16*1024*1024,windowsHide:true,signal});result=obj(JSON.parse(out.stdout));}catch{throw Error("MUSE_LOCAL_NATIVE_VALIDATION_FAILED");}
    if(result.status!=="PASSED"||result.engine!=="ELP Dart VM"||result.subtitle_sha256!==hashes.subtitle||result.learning_content_sha256!==hashes.learning_content)throw Error("MUSE_LOCAL_NATIVE_VALIDATION_FAILED");
    await check();
    const receipt=await exactReceipt(config,a,"native_validation",combined,"elp-dart-vm",{status:"PASSED",engine:"ELP Dart VM",media_sha256:hashes.media,subtitle_sha256:hashes.subtitle,learning_content_sha256:hashes.learning_content,validation_scope:"native document validation only"});
    const advanced=await checkpointRemote(config,a.job_id,a.fencing_token,{stage:"NATIVE_VALIDATION",status:"PENDING"});
    return {status:"PASSED",receipt,advanced};
  });
}
export async function runLocalFinal(config:RemoteConfig,a:LocalLease,publicationRequest?:string){
  const stage=publicationRequest?"FIREBASE_SYNCHRONIZATION":"LOCAL_PUBLICATION";
  const {cp}=await jobFor(config,a,stage);
  return withLease(config,a,async(_signal,check)=>{
    const {hashes,subtitle,learning,combined}=await frozenInputs(config,a,cp);
    const receipts=(await listQualityReceiptsRemote(config,a.job_id,a.fencing_token)).receipts;
    const native=receipts.find(r=>r.stage==="NATIVE_VALIDATION"&&r.receipt_type==="native_validation"&&r.dependency_hash===combined&&r.receipt_sha256===hashCanonical(r.payload)&&obj(r.payload).status==="PASSED"&&obj(r.payload).media_sha256===hashes.media&&obj(r.payload).subtitle_sha256===hashes.subtitle&&obj(r.payload).learning_content_sha256===hashes.learning_content&&["elp-dart-vm","coordinator-native-dart-v1"].includes(String(r.validator_version)));
    if(!native)throw Error("MUSE_LOCAL_NATIVE_RECEIPT_REQUIRED");
    const result=obj(await runBbcQualityV3(config,{op:"final-preflight",jobId:a.job_id,fence:a.fencing_token,subtitlePath:subtitle,learningPath:learning}));
    if(result.status!=="READY")throw Error("MUSE_LOCAL_FINAL_PREFLIGHT_BLOCKED");
    await check();
    if(publicationRequest){
      const manifest=(await listArtifactsRemote(config,a.job_id,a.fencing_token)).manifest_hash;
      return preparePublicationRemote(config,a.job_id,a.fencing_token,publicationRequest,sha(manifest));
    }
    await exactReceipt(config,a,"local_publication",combined,"bbc-quality-v3",{status:"READY",media_sha256:hashes.media,subtitle_sha256:hashes.subtitle,learning_content_sha256:hashes.learning_content,native_receipt_id:native.receipt_id,final_preflight_sha256:result.artifact_sha256});
    return checkpointRemote(config,a.job_id,a.fencing_token,{stage:"LOCAL_PUBLICATION",status:"PENDING"});
  });
}
