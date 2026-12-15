import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { candidateSchema, mediaEvidenceSchema, validateAuthenticCandidate, authenticJobInput, type AuthenticSource } from "../coordinator/content-source.js";
import { contentIdentity } from "../coordinator/content-core.js";
import { coordinatorRequest, getRemoteJob, listArtifactsRemote, uploadArtifactRemote, checkpointRemote, submitReceiptRemote, resolveBbcArtifactRoot, type RemoteConfig } from "../coordinator/bbc-client.js";
import { z } from "zod";
const exec=promisify(execFile);
const sha=(v:Uint8Array)=>createHash("sha256").update(v).digest("hex");
const ordered=(v:unknown):unknown=>Array.isArray(v)?v.map(ordered):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered((v as Record<string,unknown>)[k])])):v;
const receiptHash=(v:unknown)=>sha(Buffer.from(JSON.stringify(ordered(v))));
const adapter=resolve("skills/authentic-content/source_adapter.py");
async function invoke(action:"discover"|"acquire",req:unknown,folder:string,output?:string){
  const path=join(folder,"request.json");
  await writeFile(path,JSON.stringify(req),{flag:"wx",mode:0o600});
  const {stdout}=await exec(process.env.PYTHON_PATH??"python", [adapter,action,"--request",path,...(output?["--output",output]:[])],{timeout:360000,maxBuffer:4*1024*1024,windowsHide:true});
  return JSON.parse(stdout) as unknown;
}
async function workspace<T>(fn:(folder:string)=>Promise<T>):Promise<T>{
  const root=resolveBbcArtifactRoot();await mkdir(root,{recursive:true,mode:0o700});
  const folder=await mkdtemp(join(root,"authentic-"));
  try{return await fn(folder);}finally{await rm(folder,{recursive:true,force:true});}
}
export async function discoverOfficialRss(source:AuthenticSource){
  if(!source.enabled||source.adapter!=="rss"||!source.feedUrl)throw Error("CONTENT_SOURCE_NOT_ADMITTED");
  return workspace(async folder=>z.array(candidateSchema).max(500).parse(await invoke("discover",{allowedHosts:source.allowedHosts,feedUrl:source.feedUrl},folder)));
}
export async function enqueueAuthentic(config:RemoteConfig,source:AuthenticSource,identity:unknown,candidate:unknown,requestId:string){
  const input=authenticJobInput(source,identity,candidate);
  return coordinatorRequest(config,"/workflows/authentic-content-v1/jobs",{method:"POST",headers:{"idempotency-key":requestId},body:JSON.stringify({jobs:[input]})});
}
export async function processAuthenticStage(config:RemoteConfig,source:AuthenticSource,jobId:string,fencingToken:number){
  const {job}=await getRemoteJob(config,jobId,fencingToken);
  if(job.workflow_id!=="authentic-content-v1"||job.status!=="RUNNING")throw Error("CONTENT_JOB_NOT_ACTIVE");
  const checkpoint=job.checkpoint as Record<string,unknown>;
  const identity=contentIdentity(checkpoint.content_identity);
  if(identity.jobKey!==job.job_key)throw Error("CONTENT_JOB_IDENTITY_INVALID");
  // Recheck configured source and provenance before each acquisition. An expired
  // discovery date should not invalidate an already admitted, in-flight job.
  const candidate=validateAuthenticCandidate({...source,discovery:"evergreen"},identity.identity,checkpoint.source_candidate);
  const stage=String(job.stage);
  if(stage==="DISCOVERY"){
    return workspace(async folder=>{
      const path=join(folder,"source.json"),bytes=Buffer.from(JSON.stringify({candidate,attribution:source.attribution,termsUrl:source.termsUrl}));
      await writeFile(path,bytes,{flag:"wx",mode:0o600});
      await uploadArtifactRemote(config,{jobId,fencingToken,filePath:path,artifactType:"source_metadata",expectedSha256:sha(bytes)});
      return checkpointRemote(config,jobId,fencingToken,{stage,status:"PENDING"});
    });
  }
  if(stage!=="MEDIA_ACQUISITION")throw Error("CONTENT_STAGE_REQUIRES_SEPARATE_REVIEW_OR_WORKER");
  const receipts=await coordinatorRequest<{receipts:Array<Record<string,unknown>>}>(config,`/jobs/${encodeURIComponent(jobId)}/quality-receipts`,{headers:{"x-fencing-token":String(fencingToken)}});
  if(!receipts.receipts.some(r=>r.stage==="SOURCE_VALIDATION"&&r.receipt_type==="source_review"))throw Error("CONTENT_SOURCE_REVIEW_REQUIRED");
  // Do not repeat a completed acquisition if the previous worker registered a
  // media artifact but failed before checkpoint. Recovery must reconcile it.
  const registered=await listArtifactsRemote(config,jobId,fencingToken);
  if(registered.artifacts.some(a=>a.artifact_type==="media"&&a.stage===stage))throw Error("CONTENT_MEDIA_RECONCILE_REQUIRED");
  return workspace(async folder=>{
    const output=join(folder,"normalized.m4a");
    const evidence=mediaEvidenceSchema.parse(await invoke("acquire",{allowedHosts:source.allowedHosts,candidate},folder,output));
    if(sha(await readFile(output))!==evidence.sha256)throw Error("CONTENT_MEDIA_HASH_MISMATCH");
    await uploadArtifactRemote(config,{jobId,fencingToken,filePath:output,artifactType:"media",expectedSha256:evidence.sha256});
    const payload={...evidence,sourceId:source.sourceId,sourceUrl:candidate.sourceUrl,attribution:source.attribution};
    await submitReceiptRemote(config,jobId,fencingToken,{receiptType:"media_validation",receiptSha256:receiptHash(payload),dependencyHash:evidence.sha256,validatorVersion:"authentic-media-v1",payload});
    return checkpointRemote(config,jobId,fencingToken,{stage,status:"PENDING",patch:{hashes:{media:evidence.sha256},media_evidence:evidence}});
  });
}
