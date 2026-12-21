import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createFirebaseServiceAccountTokenProvider } from "../coordinator/firebase-service-account.js";
import { listBbcCategoryTaxonomy, publishBbcArtifacts, publishContentArtifacts, publishOriginalArtifacts, type BbcPublicationJob, type ContentPublicationJob, type OriginalPublicationJob } from "../workflows/bbc-firebase-sync.js";
import type { BbcFirebaseTarget } from "./contract.js";
import { contentIdentity, type ContentIdentity } from "./content-identity.js";

type WorkPackage={
 publication:{publication_id:string;job_id:string;manifest_hash:string;publication_generation:number;execution_attempt:number;state:string;reconciliation_required:boolean};
 job:{job_id:string;job_key:string;video_id?:string;source_type?:string;material_id?:string;content_identity?:ContentIdentity;original_production?:boolean;title:string;category:string|null;checkpoint:Record<string,unknown>};
 target:BbcFirebaseTarget&{material_id:string};
 quality_receipt:{receipt_id:string;receipt_sha256:string;payload:Record<string,unknown>};
 artifacts:{media:{sha256:string;size_bytes:number};subtitle:{sha256:string;size_bytes:number};learning_content:{sha256:string;size_bytes:number}};
};
const coordinatorUrl=(process.env.WORKFLOW_COORDINATOR_URL??"").replace(/\/$/,"");
const tokenInline=process.env.WORKFLOW_COORDINATOR_PUBLISHER_TOKEN;
const tokenFile=process.env.WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE;
if(tokenInline&&tokenFile)throw Error("FIREBASE_PUBLISHER_TOKEN_CONFIG_CONFLICT");
const publisherToken=(tokenFile?readFileSync(resolve(tokenFile),"utf8").trim():tokenInline)??"";
const serviceAccountFile=process.env.PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE;
const catalogScope:"platform"|"private"=process.env.PUBLISHER_CATALOG_SCOPE==="private"?"private":"platform";
const target:BbcFirebaseTarget={project:process.env.PUBLISHER_FIREBASE_PROJECT??"",bucket:process.env.PUBLISHER_FIREBASE_BUCKET??"",uid:process.env.PUBLISHER_FIREBASE_OWNER_UID??"",catalogScope,
 ...(process.env.PUBLISHER_FIREBASE_FIRESTORE_BASE?{firestoreBase:process.env.PUBLISHER_FIREBASE_FIRESTORE_BASE}:{}),
 ...(process.env.PUBLISHER_FIREBASE_STORAGE_BASE?{storageBase:process.env.PUBLISHER_FIREBASE_STORAGE_BASE}:{}),
 ...(process.env.PUBLISHER_FIREBASE_STORAGE_API_BASE?{storageApiBase:process.env.PUBLISHER_FIREBASE_STORAGE_API_BASE}:{}),
 ...(process.env.PUBLISHER_FIREBASE_STORAGE_UPLOAD_BASE?{storageUploadBase:process.env.PUBLISHER_FIREBASE_STORAGE_UPLOAD_BASE}:{})};
const protocolRaw=process.env.PUBLISHER_ELP_SYNC_PROTOCOL??"3";
if(!coordinatorUrl||!publisherToken||publisherToken.length<32||!serviceAccountFile||![target.project,target.bucket,target.uid].every(Boolean)||protocolRaw!=="3")throw Error("FIREBASE_PUBLISHER_CONFIGURATION_INVALID");
const catalogProtocol:2|3=3;
const credentialPath=resolve(serviceAccountFile);
const credentialProvider=createFirebaseServiceAccountTokenProvider({credentialFile:credentialPath,expectedProject:target.project});
const projectionMode=process.env.ELP_PUBLISHER_PROJECTION_MODE??"off";
if(!["off","enabled"].includes(projectionMode))throw Error("CONTENT_PUBLISHER_MODE_INVALID");
type ProjectionClaim={publicationId:string;publicationGeneration:number;executionAttempt:number;leaseUntilMs:number;ownerId:string;materialId:string;state:"PUBLISHING"};
type ProjectionReceipt={schema_version:1;scope:"private";materialId:string;releaseId:string;generation:number;manifestSha256:string;pageCount:number;publicationId:string;publicationGeneration:number;executionAttempt:number};
type ProjectionRuntime=(input:{target:WorkPackage["target"];readback:Record<string,string>;readClaim:()=>Promise<ProjectionClaim>})=>Promise<ProjectionReceipt>;
let projectContent:ProjectionRuntime|undefined;
if(projectionMode==="enabled"){const root="/opt/elp-private-projection";const runtime=createRequire(import.meta.url)(join(root,"content-publisher-projection-runtime.cjs")) as {createPublisherProjection(config:{project:string;bucket:string;ownerId:string;serviceAccountFile:string}):Promise<ProjectionRuntime>};projectContent=await runtime.createPublisherProjection({project:target.project,bucket:target.bucket,ownerId:target.uid,serviceAccountFile:credentialPath});}
const root=resolve(process.env.WORKFLOW_PUBLISHER_TMP_DIR??join(tmpdir(),"workflow-publisher"));mkdirSync(root,{recursive:true,mode:0o700});
const owner=`publisher-${process.env.HOSTNAME??"service"}-${process.pid}-${randomUUID()}`;
const bytesLimit=Number(process.env.PUBLISHER_MAX_ARTIFACT_BYTES??268_435_456);
if(!Number.isSafeInteger(bytesLimit)||bytesLimit<1||bytesLimit>536_870_912)throw Error("FIREBASE_PUBLISHER_ARTIFACT_LIMIT_INVALID");
const endpoint=(path:string)=>new URL(path,coordinatorUrl).toString();
async function jsonRequest<T>(path:string,init:RequestInit={},timeoutMs=30_000):Promise<T>{
 const response=await fetch(endpoint(path),{...init,headers:{"x-coordinator-publisher-token":publisherToken,"content-type":"application/json",...(init.headers??{})},redirect:"error",signal:AbortSignal.timeout(timeoutMs)});
 const body=await response.json() as any;
 if(!response.ok)throw Error(typeof body?.error?.code==="string"?body.error.code:"COORDINATOR_PUBLISHER_HTTP_ERROR");
 return body as T;
}
async function downloadArtifact(publicationId:string,sha256:string,sizeBytes:number,path:string){
 if(!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(sizeBytes)||sizeBytes<1||sizeBytes>bytesLimit)throw Error("FIREBASE_PUBLISHER_ARTIFACT_METADATA_INVALID");
 const response=await fetch(endpoint(`/api/v1/publisher/publications/${encodeURIComponent(publicationId)}/artifacts/${sha256}`),{headers:{"x-coordinator-publisher-token":publisherToken,"x-publisher-owner":owner},redirect:"error",signal:AbortSignal.timeout(120_000)});
 if(!response.ok||!response.body)throw Error(response.status===409?"COORDINATOR_PUBLISHER_OWNERSHIP_LOST":"COORDINATOR_PUBLISHER_ARTIFACT_FETCH_FAILED");
 const hash=createHash("sha256");let size=0;
 const meter=new Transform({transform(chunk:Buffer,_encoding,callback){size+=chunk.length;if(size>sizeBytes||size>bytesLimit){callback(Error("FIREBASE_PUBLISHER_ARTIFACT_SIZE_MISMATCH"));return;}hash.update(chunk);callback(null,chunk);}});
 await pipeline(Readable.fromWeb(response.body as any),meter,createWriteStream(path,{flags:"wx",mode:0o600}));
 if(size!==sizeBytes||hash.digest("hex")!==sha256)throw Error("FIREBASE_PUBLISHER_ARTIFACT_HASH_MISMATCH");
}
let stopping=false,active=false;
async function execute(work:WorkPackage){
 const {publication,job}=work,temp=join(root,`${publication.publication_id}-${randomUUID()}`);
 mkdirSync(temp,{recursive:false,mode:0o700});
 let lost=false;
 const renew=setInterval(()=>{void jsonRequest(`/api/v1/publisher/publications/${encodeURIComponent(publication.publication_id)}/renew`,{method:"POST",body:JSON.stringify({owner})}).catch(()=>{lost=true;});},30_000);renew.unref();
 try{
  if(work.target.project!==target.project||work.target.bucket!==target.bucket||work.target.uid!==target.uid)throw Error("FIREBASE_PUBLISHER_TARGET_MISMATCH");
  const unified=job.content_identity===undefined?null:contentIdentity(job.content_identity);
  if(unified){
   const n=work.quality_receipt.payload;
   if(!coordinatorUnifiedCanary||job.video_id!==undefined||unified.ref.scope!=="private"||unified.ref.ownerId!==target.uid||unified.ref.materialId!==work.target.material_id||unified.jobKey!==job.job_key||job.checkpoint.content_publication_manifest_sha256!==publication.manifest_hash||contentIdentity(job.checkpoint.content_identity).jobKey!==job.job_key||n.source!=="coordinator-native-dart-v1"||n.status!=="PASSED"||n.media_sha256!==work.artifacts.media.sha256||n.subtitle_sha256!==work.artifacts.subtitle.sha256||n.learning_content_sha256!==work.artifacts.learning_content.sha256)throw Error("CONTENT_PUBLICATION_WORK_PACKAGE_INVALID");
  }
  const original=!unified&&job.source_type==="original";
  if(original){
   if(job.video_id!==undefined||typeof job.material_id!=="string"||!/^orig_[a-f0-9]{16}$/.test(job.material_id)||work.target.material_id!==job.material_id)throw Error("FIREBASE_PUBLISHER_ORIGINAL_IDENTITY_INVALID");
  }else if(!unified&&((coordinatorUnifiedCanary&&projectionMode!=="enabled")||typeof job.video_id!=="string"||! /^[A-Za-z0-9_-]{6,20}$/.test(job.video_id)||work.target.material_id!=="bbc_"+job.video_id))throw Error("FIREBASE_PUBLISHER_LEGACY_IDENTITY_INVALID");
  const stem=unified?"content":original?"original":`[${job.video_id}]`;
  const paths={media:join(temp,stem+".m4a"),subtitle:join(temp,stem+".srt"),learning_content:join(temp,stem+".learning.json")};
  await Promise.all([
   downloadArtifact(publication.publication_id,work.artifacts.media.sha256,work.artifacts.media.size_bytes,paths.media),
   downloadArtifact(publication.publication_id,work.artifacts.subtitle.sha256,work.artifacts.subtitle.size_bytes,paths.subtitle),
   downloadArtifact(publication.publication_id,work.artifacts.learning_content.sha256,work.artifacts.learning_content.size_bytes,paths.learning_content)
  ]);
  if(lost)throw Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
  const input={title:job.title,category:job.category,media_path:paths.media,subtitle_path:paths.subtitle,learning_content_path:paths.learning_content,
   media_hash:work.artifacts.media.sha256,subtitle_hash:work.artifacts.subtitle.sha256,learning_content_hash:work.artifacts.learning_content.sha256,quality_review_status:"PASSED",checkpoint_json:JSON.stringify(job.checkpoint)};
  const context={target,requireCategory:true,requireReadOnlyAtomicCategorySnapshot:true,catalogProtocol,publisherIdentity:{service:"firebase-publisher",publication_id:publication.publication_id,generation:publication.publication_generation},credentialProvider,
   artifactProvider:{root:temp,resolve:async()=>({media_path:paths.media,subtitle_path:paths.subtitle,learning_content_path:paths.learning_content})}};
  const result=unified?await publishContentArtifacts({...input,content_identity:unified.identity} satisfies ContentPublicationJob,context):original?await publishOriginalArtifacts({...input,material_id:job.material_id!,source_key:job.job_key} satisfies OriginalPublicationJob,context):await publishBbcArtifacts({...input,video_id:job.video_id!} satisfies BbcPublicationJob,context);
  if(lost)throw Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
  let projected:ProjectionReceipt|undefined;
  if(catalogScope!=="platform"&&work.job.original_production&&(!unified||!projectContent))throw Error("CONTENT_PROJECTION_REQUIRED");
  if(catalogScope!=="platform"&&projectContent&&(!unified||work.job.original_production)){
   const readClaim=async()=>{if(lost)throw Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");const {claim}=await jsonRequest<{claim:ProjectionClaim}>(`/api/v1/publisher/publications/${encodeURIComponent(publication.publication_id)}/projection-claim`,{method:"POST",body:JSON.stringify({owner})},10_000);if(claim.publicationId!==publication.publication_id||claim.publicationGeneration!==publication.publication_generation||claim.executionAttempt!==publication.execution_attempt||claim.ownerId!==target.uid||claim.materialId!==work.target.material_id||claim.state!=="PUBLISHING"||claim.leaseUntilMs<=Date.now())throw Error("CONTENT_PROJECTION_LEASE_LOST");return claim;};
   try{projected=await projectContent({target:work.target,readback:result.readback,readClaim});}
   catch{throw Error("CONTENT_PROJECTION_RECONCILE");}
   if(lost)throw Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
  }
  const receipt={schema_version:1,source:"coordinator-external-publisher",catalog_scope:catalogScope,publication_id:publication.publication_id,publication_generation:publication.publication_generation,manifest_hash:publication.manifest_hash,...(unified?{execution_attempt:publication.execution_attempt}:{}),
   quality_receipt_id:work.quality_receipt.receipt_id,verified_at:new Date().toISOString(),publisher_revision:/^[a-f0-9]{40}$/.test(process.env.CODEPILOT_IMAGE_REVISION??"")?process.env.CODEPILOT_IMAGE_REVISION:null,result,...(projected?{content_projection:projected}:{})};
  await jsonRequest(`/api/v1/publisher/publications/${encodeURIComponent(publication.publication_id)}/complete`,{method:"POST",body:JSON.stringify({owner,receipt})});
  console.log(JSON.stringify({event:"firebase_publication_completed",publication_id:publication.publication_id,publication_generation:publication.publication_generation,manifest_hash:publication.manifest_hash,readback:result.readback}));
 }catch(error){
  const raw=error instanceof Error?error.message:"FIREBASE_PUBLICATION_FAILED";
  const errorCode=raw.replace(/[^A-Z0-9_]/g,"_").slice(0,100)||"FIREBASE_PUBLICATION_FAILED";
  try{await jsonRequest(`/api/v1/publisher/publications/${encodeURIComponent(publication.publication_id)}/fail`,{method:"POST",body:JSON.stringify({owner,error_code:errorCode})});}catch{}
  console.error(JSON.stringify({event:"firebase_publication_failed",publication_id:publication.publication_id,error_code:errorCode,reconciliation_required:true}));
 }finally{clearInterval(renew);rmSync(temp,{recursive:true,force:true});}
}
async function tick(){
 if(stopping||active)return;active=true;
 try{if(!await checkCoordinator())throw Error("COORDINATOR_PUBLISHER_NOT_READY");const response=await jsonRequest<{publication:WorkPackage|null}>("/api/v1/publisher/claim",{method:"POST",body:JSON.stringify({owner,...(projectionMode==="enabled"?{content_projection_protocol:1}:{}),...(coordinatorUnifiedCanary?{unified_content_canary_protocol:1}:{}),...(coordinatorOriginalProduction?{original_production_protocol:1}:{})})});if(response.publication)await execute(response.publication);}
 catch(error){console.error(JSON.stringify({event:"firebase_publisher_poll_failed",error_code:error instanceof Error?error.message:"COORDINATOR_PUBLISHER_POLL_FAILED"}));}
 finally{active=false;if(!stopping)setTimeout(()=>void tick(),2_000).unref();}
}
let coordinatorReady=false,coordinatorUnifiedCanary=false,coordinatorOriginalProduction=false;
function credentialReady(){try{const stat=lstatSync(credentialPath);if(!stat.isFile()||stat.isSymbolicLink())return false;const value=JSON.parse(readFileSync(credentialPath,"utf8")) as Record<string,unknown>;return value.type==="service_account"&&value.project_id===target.project&&typeof value.client_email==="string"&&typeof value.private_key==="string";}catch{return false;}}
async function checkCoordinator(){try{if(!credentialReady()){coordinatorReady=false;return false;}const value=await jsonRequest<{status?:string;schema_version?:number;maintenance_protocol?:number;content_projection_protocol?:number;content_projection_required?:boolean;unified_content_canary_protocol?:number;original_production_protocol?:number;target?:BbcFirebaseTarget}>("/api/v1/publisher/readiness",{},5_000);coordinatorReady=value.status==="ready"&&value.schema_version===4&&value.maintenance_protocol===2&&value.target?.project===target.project&&value.target?.bucket===target.bucket&&value.target?.uid===target.uid&&(projectionMode==="enabled"?value.content_projection_protocol===1&&value.content_projection_required===true:value.content_projection_required!==true);coordinatorUnifiedCanary=coordinatorReady&&value.unified_content_canary_protocol===1;coordinatorOriginalProduction=coordinatorReady&&projectionMode==="enabled"&&value.original_production_protocol===1;return coordinatorReady;}catch{coordinatorReady=false;coordinatorUnifiedCanary=false;coordinatorOriginalProduction=false;return false;}}
const server=createServer(async(req,res)=>{
 const path=new URL(req.url??"/","http://publisher.local").pathname;
 if(req.method==="GET"&&path==="/healthz"){res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({status:"ok"}));return;}
 if(req.method==="GET"&&path==="/readyz"){const ready=!stopping&&await checkCoordinator();res.writeHead(ready?200:503,{"content-type":"application/json","cache-control":"no-store"}).end(JSON.stringify({status:ready?"ready":"not_ready",coordinator_ready:ready,catalog_scope:catalogScope,publisher_revision:/^[a-f0-9]{40}$/.test(process.env.CODEPILOT_IMAGE_REVISION??"")?process.env.CODEPILOT_IMAGE_REVISION:null,content_projection_mode:projectionMode,...(coordinatorUnifiedCanary?{unified_content_canary_protocol:1}:{}),...(coordinatorOriginalProduction?{original_production_protocol:1}:{})}));return;}
 if(req.method==="GET"&&path==="/api/v1/categories"){
  const received=req.headers["x-coordinator-publisher-token"];
  if(typeof received!=="string"||received.length!==publisherToken.length||!timingSafeEqual(Buffer.from(received),Buffer.from(publisherToken))){res.writeHead(401).end();return;}
  try{const value=await listBbcCategoryTaxonomy(target,credentialProvider,catalogProtocol,true);res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"}).end(JSON.stringify(value));}
  catch{res.writeHead(503,{"content-type":"application/json"}).end(JSON.stringify({error:{code:"FIREBASE_CATEGORY_READ_FAILED"}}));}return;
 }
 res.writeHead(404).end();
});
const port=Number(process.env.WORKFLOW_PUBLISHER_PORT??8091);if(!Number.isInteger(port)||port<1024||port>65535)throw Error("FIREBASE_PUBLISHER_PORT_INVALID");
if(process.argv.length>2){
 if(process.argv.length!==3||process.argv[2]!=="--verify-category-snapshot")throw Error("FIREBASE_PUBLISHER_ARGUMENT_INVALID");
 if(!await checkCoordinator())throw Error("COORDINATOR_PUBLISHER_NOT_READY");
 await listBbcCategoryTaxonomy(target,credentialProvider,catalogProtocol,true);
 console.log(JSON.stringify({event:"firebase_publisher_atomic_category_verified",status:"PASS"}));
}else server.listen(port,"0.0.0.0",()=>{console.log(JSON.stringify({event:"firebase_publisher_started",port,catalog_protocol:catalogProtocol}));void tick();});
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>{stopping=true;console.log(JSON.stringify({event:"firebase_publisher_draining",active}));if(!active)server.close(()=>process.exit(0));else{const check=setInterval(()=>{if(!active){clearInterval(check);server.close(()=>process.exit(0));}},250);check.unref();}});
