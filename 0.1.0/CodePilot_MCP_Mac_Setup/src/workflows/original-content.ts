import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir,mkdtemp,readFile,writeFile,rm } from "node:fs/promises";
import { join,resolve } from "node:path";
import { z } from "zod";
import { TTS_MODEL,topicSchema,verifyScript,ttsPayload,canonicalHash,sha256,usageSchema,generationCaptureSchema,generationResultSchema } from "../coordinator/original-content-contract.js";
import { contentIdentity } from "../coordinator/content-core.js";
import { coordinatorRequest,getRemoteJob,uploadArtifactRemote,downloadArtifactRemote,submitReceiptRemote,checkpointRemote,resolveBbcArtifactRoot,startLeaseHeartbeat,type RemoteConfig } from "../coordinator/bbc-client.js";
const exec=promisify(execFile);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const reviewSchema=z.object({approved:z.literal(true),reviewer:z.string().trim().min(1).max(120),notes:z.string().trim().min(1).max(2000)}).strict();
export type TtsResponse={audio:Buffer;usage:z.infer<typeof usageSchema>};
export type TtsProvider=(payload:ReturnType<typeof ttsPayload>)=>Promise<TtsResponse>;
export function validateWav(audio:Buffer){
 if(audio.length<44||audio.length>32*1024*1024||audio.toString("ascii",0,4)!=="RIFF"||audio.toString("ascii",8,12)!=="WAVE"||audio.readUInt32LE(4)!==audio.length-8)throw Error("ORIGINAL_AUDIO_FORMAT_INVALID");
 let format=false,data=0;
 for(let i=12;i+8<=audio.length;){
  const kind=audio.toString("ascii",i,i+4),size=audio.readUInt32LE(i+4),start=i+8;
  if(start+size>audio.length)throw Error("ORIGINAL_AUDIO_FORMAT_INVALID");
  if(kind==="fmt "){if(format||size<16||audio.readUInt16LE(start)!==1||audio.readUInt16LE(start+2)!==1||audio.readUInt32LE(start+4)!==24000||audio.readUInt16LE(start+14)!==16)throw Error("ORIGINAL_AUDIO_FORMAT_INVALID");format=true;}
  if(kind==="data"){if(data||size%2)throw Error("ORIGINAL_AUDIO_FORMAT_INVALID");data=size;}
  i=start+size+(size%2);
 }
 if(!format||!data||data/48000>600)throw Error("ORIGINAL_AUDIO_FORMAT_INVALID");
 return data/48000;
}
async function workspace<T>(fn:(dir:string)=>Promise<T>){
 const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
 const dir=await mkdtemp(join(root,"original-"));
 try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}
}
export function vertexTts(project:string,python=process.env.PYTHON_PATH??"python"):TtsProvider{
 if(!/^[a-z][a-z0-9-]{4,62}$/.test(project))throw Error("ORIGINAL_PROJECT_INVALID");
 return async payload=>workspace(async dir=>{
  const request=join(dir,"request.json"),audio=join(dir,"audio.wav"),usage=join(dir,"usage.json");
  await writeFile(request,JSON.stringify(payload),{flag:"wx",mode:0o600});
  try{await exec(python,[resolve("skills/original-content/vertex_tts.py"),"--project",project,"--request",request,"--audio",audio,"--usage",usage],{timeout:210000,maxBuffer:16384,windowsHide:true});}
  catch{throw Error("ORIGINAL_PROVIDER_FAILED_RECONCILE_REQUIRED");}
  const result={audio:await readFile(audio),usage:usageSchema.parse(JSON.parse(await readFile(usage,"utf8")))};
  validateWav(result.audio);return result;
 });
}
async function jobFor(config:RemoteConfig,id:string,fence:number,stage:string){
 const {job}=await getRemoteJob(config,id,fence);
 if(job.workflow_id!=="original-content-v1"||job.stage!==stage||job.status!=="RUNNING")throw Error("ORIGINAL_STAGE_INVALID");
 const cp=job.checkpoint as Record<string,unknown>,identity=contentIdentity(cp.content_identity);
 if(identity.jobKey!==job.job_key||identity.identity.productionType!=="ai_generated")throw Error("ORIGINAL_IDENTITY_INVALID");
 return {cp,identity:identity.identity};
}
async function jsonArtifact(config:RemoteConfig,id:string,fence:number,sha:unknown){
 const value=hash.parse(sha),ref=await downloadArtifactRemote(config,id,fence,value);
 if(ref.size_bytes>256*1024)throw Error("ORIGINAL_JSON_TOO_LARGE");
 const bytes=await readFile(ref.local_cache_path);
 if(sha256(bytes)!==value)throw Error("ORIGINAL_ARTIFACT_HASH_MISMATCH");
 return JSON.parse(bytes.toString("utf8")) as unknown;
}
async function saveJson(config:RemoteConfig,id:string,fence:number,role:string,value:unknown){
 return workspace(async dir=>{
  const path=join(dir,"artifact.json"),bytes=Buffer.from(JSON.stringify(value)),digest=sha256(bytes);
  await writeFile(path,bytes,{flag:"wx",mode:0o600});
  await uploadArtifactRemote(config,{jobId:id,fencingToken:fence,filePath:path,artifactType:role,expectedSha256:digest});
  return digest;
 });
}
async function receipt(config:RemoteConfig,id:string,fence:number,role:string,digest:string,payload:Record<string,unknown>,version:string){
 return submitReceiptRemote(config,id,fence,{receiptType:role,receiptSha256:canonicalHash(payload),dependencyHash:digest,validatorVersion:version,payload});
}
export async function recordOriginalTopic(config:RemoteConfig,id:string,fence:number,input:unknown,draft?:unknown){
 const {identity}=await jobFor(config,id,fence,"TOPIC_DISCOVERY"),topic=topicSchema.parse(input);
 if(topic.topicId!==identity.topicId)throw Error("ORIGINAL_TOPIC_MISMATCH");
 const digest=await saveJson(config,id,fence,"source_metadata",topic);
 return checkpointRemote(config,id,fence,{stage:"TOPIC_DISCOVERY",status:"PENDING",patch:{topic_sha256:digest,...(draft===undefined?{}:{original_draft:draft})}});
}
export async function recordReviewedFacts(config:RemoteConfig,id:string,fence:number,input:unknown,review:unknown){
 const {cp,identity}=await jobFor(config,id,fence,"FACT_VERIFICATION");
 const prior=topicSchema.parse(await jsonArtifact(config,id,fence,cp.topic_sha256)),facts=topicSchema.parse(input),approved=reviewSchema.parse(review);
 if(facts.topicId!==identity.topicId||prior.topicId!==facts.topicId)throw Error("ORIGINAL_TOPIC_MISMATCH");
 const digest=await saveJson(config,id,fence,"fact_sources",facts);
 await receipt(config,id,fence,"fact_review",digest,approved,"original-review-v1");
 return checkpointRemote(config,id,fence,{stage:"FACT_VERIFICATION",status:"PENDING",patch:{fact_sha256:digest}});
}
export async function recordReviewedScript(config:RemoteConfig,id:string,fence:number,input:unknown,review:unknown){
 const {cp,identity}=await jobFor(config,id,fence,"SCRIPT_GENERATION");
 const facts=await jsonArtifact(config,id,fence,cp.fact_sha256);
 const script=verifyScript(facts,input,hash.parse(cp.fact_sha256),identity.languageLevel),approved=reviewSchema.parse(review);
 const digest=await saveJson(config,id,fence,"script",script);
 await receipt(config,id,fence,"script_review",digest,approved,"original-review-v1");
 return checkpointRemote(config,id,fence,{stage:"SCRIPT_GENERATION",status:"PENDING",patch:{script_sha256:digest}});
}
export async function normalizeOriginalAudio(wav:string,output:string){
 const duration=validateWav(await readFile(wav));
 await exec(process.env.FFMPEG_PATH??"ffmpeg",["-nostdin","-v","error","-xerror","-protocol_whitelist","file,pipe","-f","wav","-i",wav,"-map","0:a:0","-vn","-map_metadata","-1","-c:a","aac","-b:a","96k","-ac","1","-ar","24000","-movflags","+faststart","-n",output],{timeout:180000,windowsHide:true});
 return inspectNormalizedAudio(output,duration);
}
async function inspectNormalizedAudio(output:string,duration:number){
 const {stdout}=await exec(process.env.FFPROBE_PATH??"ffprobe",["-v","error","-show_entries","format=duration:stream=codec_name,codec_type,sample_rate,channels","-of","json",output],{timeout:30000,windowsHide:true});
 const p=JSON.parse(stdout),seconds=Number(p.format?.duration),stream=p.streams?.[0];
 if(p.streams?.length!==1||stream?.codec_name!=="aac"||stream?.sample_rate!=="24000"||stream?.channels!==1||!Number.isFinite(seconds)||seconds<=0||Math.abs(seconds-duration)>0.2)throw Error("ORIGINAL_NORMALIZATION_INVALID");
 return {durationMs:Math.round(seconds*1000),mediaType:"audio/mp4"};
}
export async function generateOriginalAudio(config:RemoteConfig,id:string,fence:number,provider:TtsProvider,normalize=normalizeOriginalAudio){
 const {cp,identity}=await jobFor(config,id,fence,"AUDIO_GENERATION");
 const facts=await jsonArtifact(config,id,fence,cp.fact_sha256);
 const script=verifyScript(facts,await jsonArtifact(config,id,fence,cp.script_sha256),hash.parse(cp.fact_sha256),identity.languageLevel);
 if(normalize===normalizeOriginalAudio){
  for(const bin of [process.env.FFMPEG_PATH??"ffmpeg",process.env.FFPROBE_PATH??"ffprobe"])await exec(bin,["-version"],{timeout:10000,windowsHide:true}).catch(()=>{throw Error("ORIGINAL_MEDIA_TOOL_UNAVAILABLE");});
 }
 const payload=ttsPayload(script),request={scriptSha256:hash.parse(cp.script_sha256),model:TTS_MODEL,requestSha256:canonicalHash({model:TTS_MODEL,payload})};
 const route="/jobs/"+encodeURIComponent(id)+"/original-generation/";
 const hb=startLeaseHeartbeat(config,id,fence);
 try{
  const status=await coordinatorRequest<{state:string;requestSha256?:string;capture?:unknown;result?:unknown}>(config,route+"status",{headers:{"x-fencing-token":String(fence)}});
  if(status.state!=="NOT_STARTED"&&status.requestSha256!==request.requestSha256)throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
  if(status.state==="RECONCILE_REQUIRED")throw Error("ORIGINAL_GENERATION_RECONCILE_REQUIRED");
  return await workspace(async dir=>{
   const wav=join(dir,"generated.wav"),output=join(dir,"normalized.m4a");
   let capture:z.infer<typeof generationCaptureSchema>,complete:z.infer<typeof generationResultSchema>,evidence:Awaited<ReturnType<typeof normalizeOriginalAudio>>;
   if(status.state==="NOT_STARTED"){
    const granted=await coordinatorRequest<{granted:boolean;requestSha256:string}>(config,route+"start",{method:"POST",body:JSON.stringify({fencing_token:fence,request})});
    if(granted.granted!==true||granted.requestSha256!==request.requestSha256)throw Error("ORIGINAL_GENERATION_NOT_GRANTED");
    const result=await provider(payload);validateWav(result.audio);await hb.check();
    capture=generationCaptureSchema.parse({requestSha256:request.requestSha256,rawSha256:sha256(result.audio),usage:result.usage});
    await writeFile(wav,result.audio,{flag:"wx",mode:0o600});
    await uploadArtifactRemote(config,{jobId:id,fencingToken:fence,filePath:wav,artifactType:"generated_audio",expectedSha256:capture.rawSha256,dependencyHash:request.scriptSha256});
    await coordinatorRequest(config,route+"capture",{method:"POST",body:JSON.stringify({fencing_token:fence,capture})});
   }else if(status.state==="CAPTURED"||status.state==="COMPLETED"){
    capture=generationCaptureSchema.parse(status.state==="CAPTURED"?status.capture:(()=>{const r=generationResultSchema.parse(status.result);return {requestSha256:r.requestSha256,rawSha256:r.rawSha256,usage:r.usage};})());
    const source=await downloadArtifactRemote(config,id,fence,capture.rawSha256),raw=await readFile(source.local_cache_path);
    if(sha256(raw)!==capture.rawSha256)throw Error("ORIGINAL_AUDIO_HASH_MISMATCH");validateWav(raw);
    await writeFile(wav,raw,{flag:"wx",mode:0o600});
   }else throw Error("ORIGINAL_GENERATION_STATE_INVALID");
   if(status.state==="COMPLETED"){
    complete=generationResultSchema.parse(status.result);
    const saved=await downloadArtifactRemote(config,id,fence,complete.mediaSha256),body=await readFile(saved.local_cache_path);
    if(sha256(body)!==complete.mediaSha256)throw Error("ORIGINAL_MEDIA_HASH_MISMATCH");
    await writeFile(output,body,{flag:"wx",mode:0o600});
    evidence=await inspectNormalizedAudio(output,validateWav(await readFile(wav)));
   }else{
    evidence=await normalize(wav,output);const mediaSha256=sha256(await readFile(output));await hb.check();
    await uploadArtifactRemote(config,{jobId:id,fencingToken:fence,filePath:output,artifactType:"media",expectedSha256:mediaSha256,dependencyHash:capture.rawSha256});
    complete={...capture,mediaSha256};
    await coordinatorRequest(config,route+"finish",{method:"POST",body:JSON.stringify({fencing_token:fence,result:complete})});
   }
   await hb.check();
   await receipt(config,id,fence,"media_validation",complete.mediaSha256,{...evidence,mediaSha256:complete.mediaSha256,rawSha256:complete.rawSha256},"original-tts-v1");
   await receipt(config,id,fence,"generation_usage",complete.mediaSha256,complete,"original-tts-v1");
   return checkpointRemote(config,id,fence,{stage:"AUDIO_GENERATION",status:"PENDING",patch:{hashes:{media:complete.mediaSha256},generation_usage:complete,media_evidence:evidence}});
  });
 }finally{await hb.stop();}
}
