import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256 } from "../coordinator/original-content-contract.js";
import { originalDraftSchema, resolveOriginalDraft } from "../coordinator/original-catalog.js";
import { coordinatorRequest, downloadArtifactRemote, checkpointRemote, resolveBbcArtifactRoot, startLeaseHeartbeat, type RemoteConfig } from "../coordinator/bbc-client.js";
import { recordOriginalTopic, recordReviewedFacts, recordReviewedScript, generateOriginalAudio, vertexTts } from "./original-content.js";
import { recordCommonAlignment, recordCommonSubtitle, reviewCommonSubtitle, recordCommonLearning, prepareCommonContentValidation } from "./common-content.js";

const exec = promisify(execFile);
const words = (s:string) => s.toLowerCase().replace(/[^a-z0-9 ]/g," ").trim().split(/\s+/).filter(Boolean).join(" ");
export function matchCatalogAlignment(summary:unknown, turns:readonly {text:string}[], translations:readonly string[]){
  const segments=(summary as {segments?:Array<{text:string}>})?.segments;
  if(!Array.isArray(segments)||translations.length!==turns.length)throw Error("ORIGINAL_ALIGNMENT_INVALID");
  const result:string[]=[]; let pos=0;
  for(const segment of segments){
    const target=words(segment.text); let text="",zh="";
    while(pos<turns.length&&words(text).length<target.length){
      text+=" "+turns[pos]!.text; zh+=translations[pos]; pos++;
    }
    if(!target||words(text)!==target)throw Error("ORIGINAL_ALIGNMENT_REVIEW_REQUIRED");
    result.push(zh);
  }
  if(pos!==turns.length)throw Error("ORIGINAL_ALIGNMENT_REVIEW_REQUIRED");
  return result;
}

type Job={job_id:string;job_key:string;title:string;stage:string;fencing_token:number;checkpoint:Record<string,unknown>};
async function claim(config:RemoteConfig,key:string){
  return (await coordinatorRequest<{job:Job|null}>(config,"/workflows/original-content-v1/jobs/claim",{
    method:"POST",headers:{"idempotency-key":"original-linux-"+randomUUID()},body:JSON.stringify({job_key:key,lease_ms:300000})
  })).job;
}
async function artifact(config:RemoteConfig,job:Job,digest:unknown){
  if(typeof digest!=="string"||!/^[a-f0-9]{64}$/.test(digest))throw Error("ORIGINAL_ARTIFACT_INVALID");
  const bytes=await readFile((await downloadArtifactRemote(config,job.job_id,job.fencing_token,digest)).local_cache_path);
  if(sha256(bytes)!==digest)throw Error("ORIGINAL_ARTIFACT_HASH_MISMATCH");
  return bytes;
}
async function generateDraft(config:RemoteConfig,job:Job,level:"A1"|"A2",project:string,signal:AbortSignal){
  const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
  const dir=await mkdtemp(join(root,"original-text-"));
  try{
    const request=join(dir,"request.json"),output=join(dir,"draft.json");
    await writeFile(request,JSON.stringify({title:job.title,level}),{flag:"wx",mode:0o600});
    await coordinatorRequest(config,"/jobs/"+encodeURIComponent(job.job_id)+"/original-text/start",
      {method:"POST",body:JSON.stringify({fencing_token:job.fencing_token})});
    await exec(process.env.PYTHON_PATH??"python3",[resolve("skills/original-content/vertex_text.py"),"--project",project,"--request",request,"--output",output],
      {signal,timeout:210000,maxBuffer:16384,windowsHide:true});
    return originalDraftSchema.parse(JSON.parse(await readFile(output,"utf8")));
  }finally{await rm(dir,{recursive:true,force:true});}
}
export async function runAssignedOriginal(config:RemoteConfig,key:string,project:string){
  const provider=vertexTts(project,process.env.PYTHON_PATH??"python3");
  for(let n=0;n<10;n++){
    const job=await claim(config,key); if(!job)return {state:"NO_CLAIM"};
    if(job.job_key!==key)throw Error("ORIGINAL_JOB_MISMATCH");
    const identity=job.checkpoint.content_identity as {languageLevel:"A1"|"A2";topicId:string};
    const id=job.job_id,fence=job.fencing_token, hb=startLeaseHeartbeat(config,id,fence);
    try{
      const draft=job.stage==="TOPIC_DISCOVERY"?await generateDraft(config,job,identity.languageLevel,project,hb.signal):job.checkpoint.original_draft;
      const catalog=resolveOriginalDraft(job.title,identity.languageLevel,draft);
      if(identity.topicId!==catalog.topic.topicId)throw Error("ORIGINAL_TOPIC_MISMATCH");
      const review=catalog.review;
      if(job.stage==="TOPIC_DISCOVERY")await recordOriginalTopic(config,id,fence,catalog.topic,draft);
      else if(job.stage==="FACT_VERIFICATION")await recordReviewedFacts(config,id,fence,catalog.topic,catalog.review);
      else if(job.stage==="SCRIPT_GENERATION")await recordReviewedScript(config,id,fence,catalog.script,catalog.review);
      else if(job.stage==="AUDIO_GENERATION")await generateOriginalAudio(config,id,fence,provider);
      else if(job.stage==="ALIGNMENT"){
        await recordCommonAlignment(config,id,fence,review,{verifySummary:s=>{matchCatalogAlignment(s,catalog.script.turns,catalog.translations);}});
      }else if(job.stage==="SUBTITLE_GENERATION"){
        const alignment=JSON.parse((await artifact(config,job,job.checkpoint.alignment_sha256)).toString("utf8"));
        await recordCommonSubtitle(config,id,fence,matchCatalogAlignment(alignment,catalog.script.turns,catalog.translations));
      }else if(job.stage==="SUBTITLE_REVIEW")await reviewCommonSubtitle(config,id,fence,review);
      else if(job.stage==="LEARNING_CONTENT_GENERATION"){
        const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
        const dir=await mkdtemp(join(root,"original-learning-"));
        try{
          const srt=join(dir,"content.srt"),out=join(dir,"content.learning.json");
          await writeFile(srt,await artifact(config,job,(job.checkpoint.hashes as Record<string,unknown>).subtitle),{flag:"wx",mode:0o600});
          const vocab=join(dir,"vocabulary.json");
          if(catalog.vocabulary)await writeFile(vocab,JSON.stringify(catalog.vocabulary),{flag:"wx",mode:0o600});
          await exec(process.env.PYTHON_PATH??"python3",[resolve("scripts/build-original-catalog-learning.py"),"--srt",srt,"--output",out,"--temp",dir,"--level",identity.languageLevel,...(catalog.vocabulary?["--vocabulary",vocab]:[])],{timeout:240000,signal:hb.signal,maxBuffer:16384});
          await recordCommonLearning(config,id,fence,await readFile(out),review);
        }finally{await rm(dir,{recursive:true,force:true});}
      }else if(job.stage==="CONTENT_VALIDATION"){
        await prepareCommonContentValidation(config,id,fence);
        const route="/jobs/"+encodeURIComponent(id)+"/native-validation/", requestId="original-native-"+randomUUID();
        let state=await coordinatorRequest<{state:string}>(config,route+"start",{method:"POST",body:JSON.stringify({fencing_token:fence,request_id:requestId})});
        for(let i=0;state.state==="RUNNING"&&i<120;i++){
          await new Promise(r=>setTimeout(r,2000));await hb.check();
          state=await coordinatorRequest(config,route+"status/"+requestId,{headers:{"x-fencing-token":String(fence)}});
        }
        if(state.state!=="PASSED")throw Error("ORIGINAL_NATIVE_NOT_PASSED");
        await coordinatorRequest(config,route+"advance",{method:"POST",body:JSON.stringify({fencing_token:fence})});
      }else if(job.stage==="PUBLICATION"){
        await coordinatorRequest(config,"/jobs/"+encodeURIComponent(id)+"/original-production/prepare",{method:"POST",
          body:JSON.stringify({category:catalog.category,review_evidence:"Gemini grounded self-review, exact transcript alignment and validated learning sidecar; not independent human review."})});
        return {state:"PUBLICATION_REQUESTED",job_id:id};
      }else throw Error("ORIGINAL_STAGE_UNSUPPORTED");
    }catch(error){
      const code=error instanceof Error&&/^[A-Z0-9_]+$/.test(error.message)?error.message:"ORIGINAL_WORKER_REVIEW_REQUIRED";
      await checkpointRemote(config,id,fence,{stage:job.stage,status:"REVIEW_REQUIRED",patch:{original_failure_code:code}}).catch(()=>{});
      throw Error(code);
    }finally{await hb.stop();}
  }
  return {state:"HOLD"};
}
