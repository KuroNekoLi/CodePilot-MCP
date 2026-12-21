import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdir,mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {z} from "zod";
import {contentIdentity} from "../publisher/content-identity.js";
import {getRemoteJob,downloadArtifactRemote,uploadArtifactRemote,submitReceiptRemote,checkpointRemote,resolveBbcArtifactRoot,startLeaseHeartbeat,hashCanonical,type RemoteConfig} from "../coordinator/bbc-client.js";
import {validateBbcSrt,validateBbcLearningSidecar} from "./bbc-quality.js";
import {prepareAudioContentCandidate} from "./bbc-firebase-sync.js";
import {sha256,scriptSchema} from "../coordinator/original-content-contract.js";
import {forceAlignOriginal} from "./original-forced-alignment.js";

const exec=promisify(execFile),hash=z.string().regex(/^[a-f0-9]{64}$/);
const reviewSchema=z.object({approved:z.literal(true),reviewer:z.string().trim().min(1).max(120),notes:z.string().trim().min(1).max(2000)}).strict();
const segment=z.object({start_ms:z.number().int().nonnegative(),end_ms:z.number().int().positive(),text:z.string().trim().min(1).max(4000)});
const summarySchema=z.object({schema:z.literal("bbc-full-asr-summary-v3"),media_sha256:hash,duration_ms:z.number().int().positive().max(21600000),decoded_coverage:z.literal("full"),windows:z.array(z.object({sha256:hash})).min(1).max(180),segments:z.array(segment).min(1).max(20000)});
const seamAdjustment=z.object({sourceIndex:z.number().int().nonnegative(),action:z.enum(["dropped_seam_duplicate","trimmed_start","clamped_end"]),from_ms:z.number().int().nonnegative(),to_ms:z.number().int().nonnegative()});
const alignmentSchema=z.object({schema:z.literal("content-alignment-v1"),mediaSha256:hash,summarySha256:hash,durationMs:z.number().int().positive(),segments:z.array(segment.extend({sourceIndex:z.number().int().nonnegative()})).min(1).max(20000),seamAdjustments:z.array(seamAdjustment).max(20000).optional()});
type Alignment=z.infer<typeof alignmentSchema>;
async function workspace<T>(fn:(dir:string)=>Promise<T>){
 const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
 const dir=await mkdtemp(join(root,"common-"));
 try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}
}
async function current(config:RemoteConfig,id:string,fence:number,stage:string){
 const {job}=await getRemoteJob(config,id,fence),cp=job.checkpoint as Record<string,unknown>,identity=contentIdentity(cp.content_identity);
 if(job.job_key!==identity.jobKey||job.workflow_id!==identity.workflowId||job.stage!==stage||job.status!=="RUNNING")throw Error("CONTENT_STAGE_INVALID");
 return {job,cp,identity,hashes:z.object({media:hash,subtitle:hash.optional(),learning_content:hash.optional()}).parse(cp.hashes)};
}
async function bytes(config:RemoteConfig,id:string,fence:number,value:unknown){
 const digest=hash.parse(value),file=await downloadArtifactRemote(config,id,fence,digest),body=await readFile(file.local_cache_path);
 if(sha256(body)!==digest)throw Error("CONTENT_ARTIFACT_HASH_MISMATCH");return body;
}
async function put(config:RemoteConfig,id:string,fence:number,dir:string,name:string,role:string,body:Buffer,dependencyHash:string){
 const path=join(dir,name),digest=sha256(body);await writeFile(path,body,{flag:"wx",mode:0o600});
 await uploadArtifactRemote(config,{jobId:id,fencingToken:fence,filePath:path,artifactType:role,dependencyHash,expectedSha256:digest});return digest;
}
async function receipt(config:RemoteConfig,id:string,fence:number,role:string,digest:string,payload:Record<string,unknown>){
 return submitReceiptRemote(config,id,fence,{receiptType:role,receiptSha256:hashCanonical(payload),dependencyHash:digest,validatorVersion:"common-content-v1",payload});
}
/** Reuse the existing ASR V3 native runner, including its decoded-coverage checks.
 * Callers provide the existing model/tool configuration; no automatic model download. */
async function collectSummary(config:RemoteConfig,id:string,fence:number,mediaHash:string,dir:string,existingWindows?:readonly Buffer[]){
 const hb=startLeaseHeartbeat(config,id,fence);
 try{
  const media=(await downloadArtifactRemote(config,id,fence,mediaHash)).local_cache_path;
  const runner=fileURLToPath(new URL("../../scripts/bbc-quality-v3.py",import.meta.url)),python=process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3");
  const run=async(name:string,request:Record<string,unknown>)=>{
   const input=join(dir,name+".request.json"),out=join(dir,name+".json");await writeFile(input,JSON.stringify(request),{flag:"wx"});
   await exec(python,[runner,input,out],{timeout:240000,signal:hb.signal,windowsHide:true,maxBuffer:1024*1024});await hb.check();return out;
  };
  const paths:string[]=[];
  if(existingWindows){
   if(!existingWindows.length||existingWindows.length>180)throw Error("CONTENT_ASR_WINDOW_COUNT");
   for(const [i,data] of existingWindows.entries()){const path=join(dir,"evidence-"+i+".json");await writeFile(path,data,{flag:"wx"});paths.push(path);}
  }else{
   const first=await run("window-0",{op:"full-window",media,scratch:dir,window_index:0,method:"turbo",language:"en"});paths.push(first);
   const count=z.number().int().min(1).max(180).parse(JSON.parse(await readFile(first,"utf8")).window_count);
   for(let i=1;i<count;i++)paths.push(await run("window-"+i,{op:"full-window",media,scratch:dir,window_index:i,method:"turbo",language:"en"}));
  }
  const out=await run("summary",{op:"full-summary",media,windows:paths}),data=await readFile(out);
  const parsed=summarySchema.parse(JSON.parse(data.toString("utf8")));
  if(parsed.media_sha256!==mediaHash)throw Error("CONTENT_ASR_MEDIA_MISMATCH");
  for(const [i,path] of paths.entries())await put(config,id,fence,dir,"registered-window-"+i+".json","asr_window",await readFile(path),mediaHash);
  return {data,parsed};
 }finally{await hb.stop();}
}
/** Authentic media acquires its transcript once; alignment reuses the same evidence. */
export async function recordCommonTranscript(config:RemoteConfig,id:string,fence:number,review:unknown,existingWindows?:readonly Buffer[]){
 const {hashes}=await current(config,id,fence,"TRANSCRIPT_ACQUISITION"),approved=reviewSchema.parse(review);
 return workspace(async dir=>{
  const evidence=await collectSummary(config,id,fence,hashes.media,dir,existingWindows);
  const transcript=await put(config,id,fence,dir,"transcript.json","transcript",evidence.data,hashes.media);
  await receipt(config,id,fence,"transcript_review",transcript,{...approved,mediaSha256:hashes.media});
  return checkpointRemote(config,id,fence,{stage:"TRANSCRIPT_ACQUISITION",status:"PENDING",patch:{transcript_sha256:transcript}});
 });
}
const normWords=(text:string)=>text.toLowerCase().replace(/[^a-z0-9' ]+/g," ").split(/\s+/).filter(Boolean);
function seamDuplicate(a:string,b:string){
 const x=normWords(a),y=normWords(b);if(!x.length||!y.length)return false;
 const [short,long]=x.length<=y.length?[x,y]:[y,x];
 if(short.length<3)return x.join(" ")===y.join(" ");
 // Seam re-hearing: the shorter segment's words appear contiguously in the longer.
 const hay=" "+long.join(" ")+" ";
 if(hay.includes(" "+short.join(" ")+" "))return true;
 const shared=short.filter(w=>long.includes(w)).length;
 return shared/short.length>=0.85&&Math.abs(x.length-y.length)<=Math.max(2,Math.ceil(short.length*0.25));
}
/** ASR windows overlap by design (each window starts 2s before its boundary),
 * so raw summary segments deterministically overlap at seams. Resolve seams
 * deterministically: drop re-heard duplicates, trim a later segment's start to
 * the previous end. Anything ambiguous still fails closed with
 * CONTENT_ASR_OVERLAP_REVIEW_REQUIRED for agent裁選 via segment_indices. */
export function selectAlignment(raw:unknown,mediaSha256:string,summarySha256:string,indices?:number[],omissionReason?:string):Alignment{
 const summary=summarySchema.parse(raw);
 if(summary.media_sha256!==mediaSha256)throw Error("CONTENT_ASR_MEDIA_MISMATCH");
 const selected=indices??summary.segments.map((_,i)=>i);
 if(!selected.length||selected.some((v,i)=>!Number.isSafeInteger(v)||v<0||v>=summary.segments.length||i>0&&v<=selected[i-1]!)||selected.length!==summary.segments.length&&!omissionReason?.trim())throw Error("CONTENT_ASR_SELECTION_REVIEW_REQUIRED");
 const explicit=indices!==undefined;
 const segments:Alignment["segments"]=[],seamAdjustments:NonNullable<Alignment["seamAdjustments"]>=[];
 for(const sourceIndex of selected){
  let seg={...summary.segments[sourceIndex]!,sourceIndex};
  if(seg.end_ms<=seg.start_ms||seg.end_ms>summary.duration_ms+100)throw Error("CONTENT_ASR_OVERLAP_REVIEW_REQUIRED");
  if(seg.end_ms>summary.duration_ms){seamAdjustments.push({sourceIndex,action:"clamped_end",from_ms:seg.end_ms,to_ms:summary.duration_ms});seg={...seg,end_ms:summary.duration_ms};}
  const prev=segments[segments.length-1];
  if(prev&&seg.start_ms<prev.end_ms){
   if(!explicit&&seamDuplicate(prev.text,seg.text)){
    seamAdjustments.push({sourceIndex,action:"dropped_seam_duplicate",from_ms:seg.start_ms,to_ms:seg.end_ms});continue;
   }
   // A segment fully inside the previous one with different text cannot be
   // ordered deterministically; a partial overlap trims to the seam.
   if(seg.end_ms<=prev.end_ms||prev.end_ms-seg.start_ms>Math.max(4000,(seg.end_ms-seg.start_ms)/2))throw Error("CONTENT_ASR_OVERLAP_REVIEW_REQUIRED");
   seamAdjustments.push({sourceIndex,action:"trimmed_start",from_ms:seg.start_ms,to_ms:prev.end_ms});
   seg={...seg,start_ms:prev.end_ms};
   if(seg.end_ms-seg.start_ms<100)throw Error("CONTENT_ASR_OVERLAP_REVIEW_REQUIRED");
  }
  segments.push(seg);
 }
 if(!segments.length)throw Error("CONTENT_ASR_OVERLAP_REVIEW_REQUIRED");
 return {schema:"content-alignment-v1",mediaSha256,summarySha256,durationMs:summary.duration_ms,segments,...(seamAdjustments.length?{seamAdjustments}:{})};
}
export async function recordCommonAlignment(config:RemoteConfig,id:string,fence:number,review:unknown,options:{windows?:readonly Buffer[];indices?:number[];omissionReason?:string;verifySummary?:(summary:unknown)=>void}={}){
 const {cp,identity,hashes}=await current(config,id,fence,"ALIGNMENT"),approved=reviewSchema.parse(review);
 return workspace(async dir=>{
  const data=identity.identity.productionType==="authentic"?await bytes(config,id,fence,cp.transcript_sha256):(await collectSummary(config,id,fence,hashes.media,dir,options.windows)).data;
  options.verifySummary?.(JSON.parse(data.toString("utf8")));
  const summary=await put(config,id,fence,dir,"alignment-evidence.json","asr_summary",data,hashes.media);
  const aligned=selectAlignment(JSON.parse(data.toString("utf8")),hashes.media,summary,options.indices,options.omissionReason);
  const alignedHash=await put(config,id,fence,dir,"alignment.json","aligned_transcript",Buffer.from(JSON.stringify(aligned)),hashes.media);
  await receipt(config,id,fence,"alignment_review",alignedHash,{...approved,mediaSha256:hashes.media,summarySha256:summary,...(options.omissionReason?{omissionReason:options.omissionReason}:{}),...(aligned.seamAdjustments?.length?{seamAdjustments:aligned.seamAdjustments}:{})});
  return checkpointRemote(config,id,fence,{stage:"ALIGNMENT",status:"PENDING",patch:{alignment_sha256:alignedHash,asr_summary_sha256:summary}});
 });
}
/** Align the immutable reviewed TTS script, without running ASR. */
export async function recordOriginalForcedAlignment(config:RemoteConfig,id:string,fence:number,review:unknown,signal:AbortSignal){
 const {cp,identity,hashes}=await current(config,id,fence,"ALIGNMENT"),approved=reviewSchema.parse(review);
 if(identity.identity.productionType!=="ai_generated")throw Error("ORIGINAL_ALIGNMENT_WORKFLOW_INVALID");
 const scriptHash=hash.parse(cp.script_sha256);
 const script=scriptSchema.parse(JSON.parse((await bytes(config,id,fence,scriptHash)).toString("utf8")));
 return workspace(async dir=>{
  const media=join(dir,"original.m4a");
  await writeFile(media,await bytes(config,id,fence,hashes.media),{flag:"wx",mode:0o600});
  const aligned=await forceAlignOriginal(media,dir,script.turns,hashes.media,scriptHash,signal);
  const summary=await put(config,id,fence,dir,"forced-alignment-evidence.json","forced_alignment_evidence",Buffer.from(JSON.stringify(aligned)),hashes.media);
  const result:Alignment=alignmentSchema.parse({schema:"content-alignment-v1",mediaSha256:hashes.media,summarySha256:summary,durationMs:aligned.duration_ms,segments:aligned.segments.map((s,i)=>({...s,sourceIndex:i}))});
  const alignedHash=await put(config,id,fence,dir,"alignment.json","aligned_transcript",Buffer.from(JSON.stringify(result)),hashes.media);
  await receipt(config,id,fence,"alignment_review",alignedHash,{...approved,mediaSha256:hashes.media,summarySha256:summary,scriptSha256:scriptHash,method:"forced_alignment",quality:"structural-only"});
  return checkpointRemote(config,id,fence,{stage:"ALIGNMENT",status:"PENDING",patch:{alignment_sha256:alignedHash,forced_alignment_sha256:summary}});
 });
}
function timestamp(ms:number){return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60].map(v=>String(v).padStart(2,"0")).join(":")+","+String(ms%1000).padStart(3,"0");}
export function bilingualSrt(alignment:Alignment,translations:readonly string[]){
 if(translations.length!==alignment.segments.length)throw Error("CONTENT_TRANSLATION_COUNT");
 const output=alignment.segments.map((s,i)=>{
  const zh=translations[i]!.trim();if(!zh||/[\r\n]/u.test(zh)||/[\r\n]/u.test(s.text))throw Error("CONTENT_TRANSLATION_INVALID");
  return (i+1)+"\n"+timestamp(s.start_ms)+" --> "+timestamp(s.end_ms)+"\n"+s.text+"\n"+zh;
 }).join("\n\n")+"\n";
 if(!validateBbcSrt(output,alignment.durationMs).ok)throw Error("CONTENT_SUBTITLE_INVALID");return output;
}
export async function recordCommonSubtitle(config:RemoteConfig,id:string,fence:number,translations:readonly string[]){
 const {cp,hashes}=await current(config,id,fence,"SUBTITLE_GENERATION"),aligned=alignmentSchema.parse(JSON.parse((await bytes(config,id,fence,cp.alignment_sha256)).toString("utf8")));
 if(aligned.mediaSha256!==hashes.media)throw Error("CONTENT_ALIGNMENT_MEDIA_MISMATCH");
 return workspace(async dir=>{
  const subtitle=await put(config,id,fence,dir,"content.srt","bilingual_srt",Buffer.from(bilingualSrt(aligned,translations)),hash.parse(cp.alignment_sha256));
  return checkpointRemote(config,id,fence,{stage:"SUBTITLE_GENERATION",status:"PENDING",patch:{hashes:{...hashes,subtitle}}});
 });
}
export async function reviewCommonSubtitle(config:RemoteConfig,id:string,fence:number,review:unknown){
 const {cp,hashes}=await current(config,id,fence,"SUBTITLE_REVIEW"),approved=reviewSchema.parse(review);
 const aligned=alignmentSchema.parse(JSON.parse((await bytes(config,id,fence,cp.alignment_sha256)).toString("utf8")));
 const subtitle=hash.parse(hashes.subtitle),parsed=validateBbcSrt((await bytes(config,id,fence,subtitle)).toString("utf8"),aligned.durationMs);
 if(!parsed.ok||parsed.cues.length!==aligned.segments.length||parsed.cues.some((cue,i)=>cue.start_ms!==aligned.segments[i]!.start_ms||cue.end_ms!==aligned.segments[i]!.end_ms||cue.text.split("\n")[0]!==aligned.segments[i]!.text))throw Error("CONTENT_SUBTITLE_ALIGNMENT_MISMATCH");
 await receipt(config,id,fence,"subtitle_review",subtitle,{...approved,mediaSha256:hashes.media,alignmentSha256:hash.parse(cp.alignment_sha256)});
 return checkpointRemote(config,id,fence,{stage:"SUBTITLE_REVIEW",status:"PENDING"});
}
export async function recordCommonLearning(config:RemoteConfig,id:string,fence:number,document:Buffer,review:unknown){
 const {hashes}=await current(config,id,fence,"LEARNING_CONTENT_GENERATION"),approved=reviewSchema.parse(review),subtitle=hash.parse(hashes.subtitle);
 return workspace(async dir=>{
  const srt=join(dir,"content.srt"),learning=join(dir,"content.learning.json");await writeFile(srt,await bytes(config,id,fence,subtitle),{flag:"wx"});await writeFile(learning,document,{flag:"wx"});
  await validateBbcLearningSidecar(srt,learning,dir);
  const digest=sha256(document);await uploadArtifactRemote(config,{jobId:id,fencingToken:fence,filePath:learning,artifactType:"learning_content",expectedSha256:digest,dependencyHash:subtitle});
  await receipt(config,id,fence,"learning_review",digest,{...approved,subtitleSha256:subtitle});
  return checkpointRemote(config,id,fence,{stage:"LEARNING_CONTENT_GENERATION",status:"PENDING",patch:{hashes:{...hashes,learning_content:digest}}});
 });
}
/** Candidate gate only. Native Dart receipt and publication admission remain central. */
export async function prepareCommonContentValidation(config:RemoteConfig,id:string,fence:number){
 const {job,cp,identity,hashes}=await current(config,id,fence,"CONTENT_VALIDATION"),subtitle=hash.parse(hashes.subtitle),learning=hash.parse(hashes.learning_content);
 return workspace(async dir=>{
  const paths={media_path:join(dir,"content.m4a"),subtitle_path:join(dir,"content.srt"),learning_content_path:join(dir,"content.learning.json")};
  for(const [path,digest] of [[paths.media_path,hashes.media],[paths.subtitle_path,subtitle],[paths.learning_content_path,learning]] as const)await writeFile(path,await bytes(config,id,fence,digest),{flag:"wx"});
  const candidate=await prepareAudioContentCandidate({content_identity:identity.identity,title:String(job.title),category:null,...paths,media_hash:hashes.media,subtitle_hash:subtitle,learning_content_hash:learning,quality_review_status:null,checkpoint_json:JSON.stringify(cp)},dir);
  const dependency=hashCanonical({media:hashes.media,subtitle,learning_content:learning});
  const manifest=await put(config,id,fence,dir,"manifest.json","content_manifest",Buffer.from(candidate.manifestJson),dependency);
  const index=await put(config,id,fence,dir,"occurrences.json","occurrence_index",Buffer.from(candidate.indexJson),dependency);
  if(manifest!==candidate.manifestSha256||index!==candidate.indexSha256)throw Error("CONTENT_CANDIDATE_HASH_MISMATCH");
  await receipt(config,id,fence,"content_validation",dependency,{status:"PASSED",hashes:{media:hashes.media,subtitle,learning_content:learning},manifestSha256:manifest,indexSha256:index,structuralOnly:true});
  await checkpointRemote(config,id,fence,{stage:"CONTENT_VALIDATION",status:"RUNNING",patch:{content_publication_manifest_sha256:manifest,content_occurrence_index_sha256:index}});
  return candidate;
 });
}
