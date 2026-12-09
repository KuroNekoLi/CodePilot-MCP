import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createCoordinatorServer, coordinatorPublicationManifestHash } from "./server.js";
import { hashCanonical } from "./store.js";
import { MAINTENANCE_PROTOCOL } from "./maintenance.js";
import { canonicalLearningPublication, FirebaseOwnerClient } from "../workflows/bbc-firebase-sync.js";

const ADMIN="a".repeat(48), uid=process.env.COORDINATOR_TEST_OWNER_UID??`coordinator-emulator-${randomUUID().replaceAll("-","").slice(0,12)}`;
const FIRESTORE=process.env.COORDINATOR_TEST_FIRESTORE_BASE??"http://127.0.0.1:8080";
const STORAGE=process.env.COORDINATOR_TEST_STORAGE_BASE??"http://127.0.0.1:9199";
const PROJECT=process.env.COORDINATOR_TEST_FIREBASE_PROJECT??"demo-codepilot-publisher",BUCKET=process.env.COORDINATOR_TEST_FIREBASE_BUCKET??`${PROJECT}.appspot.com`;
// These synthetic workflows must be enrolled independently of the BBC grant.
const fixtureCapability="fixture.publisher";
const fixtureCategory="Emulator fixtures";
assert.ok(PROJECT.startsWith("demo-")&&BUCKET===PROJECT+".appspot.com");
for(const endpoint of [FIRESTORE,STORAGE]){
  const url=new URL(endpoint);
  assert.ok(url.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(url.hostname),"Emulator test must not target production");
}
async function seedCategory(owner:string){
  // Reuse the existing owner transport to arrange isolated test data.
  const client=new FirebaseOwnerClient({project:PROJECT,bucket:BUCKET,uid:owner,firestoreBase:FIRESTORE,storageBase:STORAGE},"owner");
  await client.commitDocuments([["folderName","root","英文學習"],["folderName","fixtures",fixtureCategory],["folderParent","fixtures","root"]].map(([field,id,value])=>({
    path:["users",owner,"libraryChanges",field+"_"+id],
    fields:{ownerId:owner,field,entityId:id,value,schemaVersion:1,revision:1,opId:randomUUID()},
    previous:null
  })));
}
const fixtureDir=resolve("test/fixtures/coordinator-publication");
const generatedFixtureDir=mkdtempSync(join(tmpdir(),"coordinator-fixture-media-"));
const mediaFixturePath=join(generatedFixtureDir,"DemoBbc01AA.m4a");
execFileSync(process.env.FFMPEG_PATH??"ffmpeg",["-nostdin","-hide_banner","-loglevel","error","-f","lavfi","-i","sine=frequency=440:sample_rate=44100:duration=8","-c:a","aac","-b:a","64k","-movflags","+faststart","-y",mediaFixturePath]);
test.after(()=>rmSync(generatedFixtureDir,{recursive:true,force:true}));
async function api(base:string,path:string,init:RequestInit={}){const response=await fetch(`${base}${path}`,init);let body:any={};try{body=await response.json();}catch{}return {response,body};}
function admin(body?:unknown):RequestInit{const headers:Record<string,string>={"x-coordinator-admin-token":ADMIN,...(body?{"content-type":"application/json"}:{})};return {method:body?"POST":"GET",headers,...(body?{body:JSON.stringify(body)}:{})};}
function worker(token:string,body?:unknown,extra:Record<string,string>={},method?:string):RequestInit{const headers:Record<string,string>={"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,...(body?{"content-type":"application/json"}:{}),...extra};return {method:method??(body?"POST":"GET"),headers,...(body?{body:JSON.stringify(body)}:{})};}
async function seedPublication(base:string,runId:string,qualityPayload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}}){
  const workflowId=`firebase-${runId}`,identity={worker_id:`worker-${runId}`,device_id:`device-${runId}`,runtime_id:"codepilot-mac",session_id:runId,instance_id:runId,platform:"darwin",capabilities:[fixtureCapability]};
  const createdWorkflow=await api(base,"/api/v1/admin/workflows",admin({workflow_id:workflowId,version:"1",stages:[{id:"DISCOVERY",required_capabilities:[fixtureCapability]},{id:"FIREBASE_SYNCHRONIZATION",required_capabilities:[fixtureCapability]}]}));assert.equal(createdWorkflow.response.status,201);
  const provision=admin(identity);(provision.headers as Record<string,string>)["idempotency-key"]=identity.worker_id;const enrolled=await api(base,"/api/v1/admin/workers",provision);assert.equal(enrolled.response.status,201);const token=String(enrolled.body.token);
  const jobKey=`DemoBbc${Date.now().toString(36).slice(-5)}`,title="Synthetic fault injection BBC";
  const created=await api(base,`/api/v1/workflows/${workflowId}/jobs`,worker(token,{jobs:[{job_key:jobKey,title,checkpoint:{category:fixtureCategory}}]},{"idempotency-key":`job-${runId}`}));assert.equal(created.response.status,200);
  const first=await api(base,`/api/v1/workflows/${workflowId}/jobs/claim`,worker(token,{lease_ms:120_000},{"idempotency-key":`claim-first-${runId}`}));assert.equal(first.response.status,200);
  const advanced=await api(base,`/api/v1/jobs/${first.body.job.job_id}/checkpoint`,worker(token,{fencing_token:first.body.job.fencing_token,stage:"DISCOVERY",status:"PENDING"},{},"PUT"));assert.equal(advanced.response.status,200);
  const claim=await api(base,`/api/v1/workflows/${workflowId}/jobs/claim`,worker(token,{lease_ms:120_000},{"idempotency-key":`claim-${runId}`}));assert.equal(claim.response.status,200);const job=claim.body.job;assert.equal(job.stage,"FIREBASE_SYNCHRONIZATION");
  const files=[{type:"media",path:mediaFixturePath},{type:"bilingual_srt",path:join(fixtureDir,"DemoBbc01AA.srt")},{type:"learning_content",path:join(fixtureDir,"DemoBbc01AA.learning.json")}],rows:any[]=[];
  for(const file of files){const bytes=readFileSync(file.path),sha=createHash("sha256").update(bytes).digest("hex");const uploaded=await fetch(`${base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:bytes});assert.equal(uploaded.status,201);const registered=await api(base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:file.type}));assert.equal(registered.response.status,201);rows.push({artifact_type:file.type,sha256:sha,size_bytes:bytes.length,stage:"FIREBASE_SYNCHRONIZATION",dependency_hash:null});}
  const manifest=coordinatorPublicationManifestHash({job_id:job.job_id,job_key:jobKey,title,checkpoint:{category:fixtureCategory}},rows),quality=await api(base,`/api/v1/jobs/${job.job_id}/quality-receipts`,worker(token,{fencing_token:job.fencing_token,receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(qualityPayload),dependency_hash:manifest,validator_version:"emulator-kit",payload:qualityPayload}));if(qualityPayload.quality_review_status==="PASSED")assert.equal(quality.response.status,201);
  else assert.ok(quality.response.status>=400&&quality.response.status<500,JSON.stringify(quality.body));
  const request=worker(token,{fencing_token:job.fencing_token,idempotency_key:`pub-${runId}`,manifest_hash:manifest},{"idempotency-key":`pub-${runId}`});
  return {workflowId,jobKey,title,job,token,rows,manifest,request};
}

test("real Firebase Emulator publishes through the Coordinator API and verifies Firestore and Storage readback",{timeout:120_000},async()=>{
  await seedCategory(uid);
  const root=mkdtempSync(join(tmpdir(),"coordinator-firebase-emulator-"));
  const publisher={target:{project:PROJECT,bucket:BUCKET,uid,firestoreBase:FIRESTORE,storageBase:STORAGE,storageUploadBase:STORAGE},publisherId:"emulator-server-publisher",credentialProvider:()=>"owner"};
  const server=createCoordinatorServer({databasePath:join(root,"coordinator.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,firebasePublisher:publisher});
  await new Promise<void>(resolveListen=>server.listen(0,"127.0.0.1",resolveListen));const addr=server.address();assert.ok(addr&&typeof addr!=="string");const base=`http://127.0.0.1:${addr.port}`;
  try{
    assert.equal((await api(base,"/healthz")).body.status,"ok");
    const flow={workflow_id:"firebase-emulator",version:"1",stages:[{id:"DISCOVERY",required_capabilities:[fixtureCapability]},{id:"FIREBASE_SYNCHRONIZATION",required_capabilities:[fixtureCapability]}]};
    assert.equal((await api(base,"/api/v1/admin/workflows",admin(flow))).response.status,201);
    const identity={worker_id:"emulator-worker",device_id:"emulator-device",runtime_id:"codepilot-mac",session_id:"test-session",instance_id:"test-instance",platform:"darwin",capabilities:[fixtureCapability]};
    const provisions=admin(identity);provisions.headers={...provisions.headers,"idempotency-key":"emulator-worker"};
    const enrolled=await api(base,"/api/v1/admin/workers",provisions);assert.equal(enrolled.response.status,201);const token=String(enrolled.body.token);
    const jobKey=process.env.COORDINATOR_TEST_VIDEO_ID??`DemoBbc${Date.now().toString(36).slice(-5)}`;
    const create=worker(token,{jobs:[{job_key:jobKey,title:"Synthetic BBC emulator acceptance",checkpoint:{category:fixtureCategory}}]},{"idempotency-key":"emulator-job"});
    assert.equal((await api(base,"/api/v1/workflows/firebase-emulator/jobs",create)).response.status,200);
    const first=await api(base,"/api/v1/workflows/firebase-emulator/jobs/claim",worker(token,{lease_ms:120_000},{"idempotency-key":"emulator-claim-first"}));assert.equal(first.response.status,200);
    const advanced=await api(base,`/api/v1/jobs/${first.body.job.job_id}/checkpoint`,worker(token,{fencing_token:first.body.job.fencing_token,stage:"DISCOVERY",status:"PENDING"},{},"PUT"));assert.equal(advanced.response.status,200);
    const claimed=await api(base,"/api/v1/workflows/firebase-emulator/jobs/claim",worker(token,{lease_ms:120_000},{"idempotency-key":"emulator-claim"}));assert.equal(claimed.response.status,200);const job=claimed.body.job;assert.equal(job.stage,"FIREBASE_SYNCHRONIZATION");
    const files=[{type:"media",path:mediaFixturePath},{type:"bilingual_srt",path:join(fixtureDir,"DemoBbc01AA.srt")},{type:"learning_content",path:join(fixtureDir,"DemoBbc01AA.learning.json")}];
    const manifestRows:any[]=[];
    for(const file of files){
      const bytes=readFileSync(file.path),sha=createHash("sha256").update(bytes).digest("hex");
      const content=await fetch(`${base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:bytes});
      assert.equal(content.status,201,`upload ${file.type}`);
      const registered=await api(base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:file.type}));assert.equal(registered.response.status,201);
      manifestRows.push({artifact_type:file.type,sha256:sha,size_bytes:bytes.length,stage:"FIREBASE_SYNCHRONIZATION",dependency_hash:null});
    }
    const obsoleteSubtitle=Buffer.from("obsolete reviewed subtitle revision"),obsoleteSubtitleHash=createHash("sha256").update(obsoleteSubtitle).digest("hex");
    const obsoleteUpload=await fetch(`${base}/api/v1/jobs/${job.job_id}/artifacts/${obsoleteSubtitleHash}/content`,{method:"PUT",headers:{"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:obsoleteSubtitle});assert.equal(obsoleteUpload.status,201);
    const obsoleteRegistration=await api(base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,{fencing_token:job.fencing_token,sha256:obsoleteSubtitleHash,size_bytes:obsoleteSubtitle.length,artifact_type:"bilingual_srt"}));assert.equal(obsoleteRegistration.response.status,201);
    manifestRows.push({artifact_type:"bilingual_srt",sha256:obsoleteSubtitleHash,size_bytes:obsoleteSubtitle.length,stage:"FIREBASE_SYNCHRONIZATION",dependency_hash:null});
    const currentHashes={media:manifestRows[0]!.sha256,subtitle:manifestRows[1]!.sha256,learning_content:manifestRows[2]!.sha256};
    const checkpoint=await api(base,`/api/v1/jobs/${job.job_id}/checkpoint`,worker(token,{fencing_token:job.fencing_token,stage:"FIREBASE_SYNCHRONIZATION",status:"RUNNING",checkpoint:{hashes:currentHashes}}, {},"PUT"));assert.equal(checkpoint.response.status,200);
    const manifest=coordinatorPublicationManifestHash({job_id:job.job_id,job_key:jobKey,title:"Synthetic BBC emulator acceptance",checkpoint:{category:fixtureCategory,hashes:currentHashes}},manifestRows);
    const qualityPayload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
    const quality=await api(base,`/api/v1/jobs/${job.job_id}/quality-receipts`,worker(token,{fencing_token:job.fencing_token,receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(qualityPayload),dependency_hash:manifest,validator_version:"emulator-kit",payload:qualityPayload}));assert.equal(quality.response.status,201);
    const prepare=worker(token,{fencing_token:job.fencing_token,idempotency_key:`pub-${jobKey}`,manifest_hash:manifest},{"idempotency-key":`pub-${jobKey}`});
    const requested=await api(base,`/api/v1/jobs/${job.job_id}/publications/prepare`,prepare);assert.equal(requested.response.status,202,JSON.stringify(requested.body));
    const publicationId=String(requested.body.publication_id);
    const stale=await fetch(`${base}/api/v1/jobs/${job.job_id}/artifacts/${manifestRows[0].sha256}/content`,{headers:{"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)}});assert.equal(stale.status,409);
    const duplicate=await api(base,`/api/v1/jobs/${job.job_id}/publications/prepare`,prepare);assert.equal(duplicate.response.status,202);assert.equal(duplicate.body.publication_id,publicationId);
    let publication:any;
    for(let i=0;i<80;i++){const value=await api(base,`/api/v1/admin/publications/${publicationId}`,admin());if(value.response.status===200){publication=value.body.publication;if(["COMPLETED","RECONCILE_REQUIRED","PERMANENT_FAILURE"].includes(publication.state))break;}await new Promise(resolveWait=>setTimeout(resolveWait,250));}
    assert.equal(publication?.state,"COMPLETED",JSON.stringify(publication));
    assert.equal(publication.receipt.source,"coordinator-server-publisher");assert.equal(publication.receipt.result.firebase_sync_status,"VERIFIED");
    const workerStatus=await api(base,`/api/v1/jobs/${job.job_id}/publications/${publicationId}`,worker(token));assert.equal(workerStatus.body.completed,true);assert.equal(workerStatus.body.receipt,undefined);
    const materialId=`bbc_${jobKey}`;
    const canonicalLearning=canonicalLearningPublication(readFileSync(join(fixtureDir,"DemoBbc01AA.learning.json")),manifestRows[2].sha256);
    assert.equal(publication.receipt.result.readback.reviewed_learning_content,manifestRows[2].sha256);
    assert.equal(publication.receipt.result.readback.learning_content,canonicalLearning.sha256);
    for(const [path,field,expected] of [
      [`users/${uid}/mediaAssets/bbc_${jobKey}_${manifestRows[0].sha256.slice(0,20)}`,"sha256",manifestRows[0].sha256],
      [`users/${uid}/materials/${materialId}`,"assetSha256",manifestRows[0].sha256],
      [`users/${uid}/materials/${materialId}/subtitleTracks/en`,"sha256",manifestRows[1].sha256],
      [`users/${uid}/materials/${materialId}/learningDocuments/current`,"sha256",canonicalLearning.sha256],
      [`users/${uid}/publicationGenerations/${materialId}`,"generation",publication.receipt.publication_generation],
    ] as Array<[string,string,string|number]>){
      const read=await api(FIRESTORE,`/v1/projects/${PROJECT}/databases/(default)/documents/${path.split("/").map(encodeURIComponent).join("/")}`,{headers:{authorization:"Bearer owner"}});
      assert.equal(read.response.status,200,`Firestore readback ${path}`);
      const fields=read.body.fields??{};const typed=fields[field];const value=typed?.stringValue??typed?.integerValue;assert.equal(String(value),String(expected));
    }
    const learningObject=await fetch(`${STORAGE}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(`users/${uid}/learning/${materialId}/${canonicalLearning.sha256}`)}?alt=media`,{headers:{authorization:"Bearer owner"}});
    assert.equal(learningObject.status,200);assert.equal(createHash("sha256").update(Buffer.from(await learningObject.arrayBuffer())).digest("hex"),canonicalLearning.sha256);
    const completed=(await api(base,"/api/v1/admin/jobs?workflow_id=firebase-emulator",admin())).body.jobs.find((item:any)=>item.job_id===job.job_id);assert.equal(completed.status,"COMPLETED");
  }finally{await new Promise<void>(resolveClose=>server.close(()=>resolveClose()));rmSync(root,{recursive:true,force:true});}
});

test("Storage success followed by publisher interruption reconciles after Coordinator restart",{timeout:120_000},async()=>{
  const root=mkdtempSync(join(tmpdir(),"coordinator-firebase-recovery-")),runId=randomUUID().replaceAll("-","").slice(0,10),recoveryUid=`coordinator-recovery-${runId}`;
  await seedCategory(recoveryUid);
  const target={project:PROJECT,bucket:BUCKET,uid:recoveryUid,firestoreBase:FIRESTORE,storageBase:STORAGE,storageUploadBase:STORAGE};
  const publisher={target,publisherId:"emulator-recovery-publisher",credentialProvider:()=>"owner"};
  const start=(fault:"storage"|"readback"|"none")=>createCoordinatorServer({databasePath:join(root,"coordinator.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,firebasePublisher:publisher,
    ...(fault==="storage"?{publisherTestHooks:{afterStorageUploaded(){throw new Error("TEST_FAULT_AFTER_STORAGE_UPLOAD");}}}:{}),
    ...(fault==="readback"?{publisherTestHooks:{afterFirebaseReadback(){throw new Error("TEST_FAULT_AFTER_FIREBASE_READBACK");}}}:{})});
  let server=start("storage"),base="";
  const listen=async()=>{await new Promise<void>(resolveListen=>server.listen(0,"127.0.0.1",resolveListen));const addr=server.address();assert.ok(addr&&typeof addr!=="string");base=`http://127.0.0.1:${addr.port}`;};
  const close=async()=>new Promise<void>(resolveClose=>server.close(()=>resolveClose()));
  try{
    await listen();
    const flow={workflow_id:`firebase-recovery-${runId}`,version:"1",stages:[{id:"DISCOVERY",required_capabilities:[fixtureCapability]},{id:"FIREBASE_SYNCHRONIZATION",required_capabilities:[fixtureCapability]}]};
    await api(base,"/api/v1/admin/workflows",admin(flow));
    const workerId=`recovery-${runId}`,provision=admin({worker_id:workerId,device_id:workerId,runtime_id:"codepilot-mac",session_id:runId,instance_id:runId,platform:"darwin",capabilities:[fixtureCapability]});
    (provision.headers as Record<string,string>)["idempotency-key"]=workerId;const enrolled=await api(base,"/api/v1/admin/workers",provision),token=String(enrolled.body.token);
    const jobKey=`DemoBbc${Date.now().toString(36).slice(-5)}`,create=worker(token,{jobs:[{job_key:jobKey,title:"Synthetic recovery acceptance",checkpoint:{category:fixtureCategory}}]},{"idempotency-key":runId});
    await api(base,`/api/v1/workflows/${flow.workflow_id}/jobs`,create);
    const first=await api(base,`/api/v1/workflows/${flow.workflow_id}/jobs/claim`,worker(token,{lease_ms:120_000},{"idempotency-key":`${runId}-claim-first`}));
    await api(base,`/api/v1/jobs/${first.body.job.job_id}/checkpoint`,worker(token,{fencing_token:first.body.job.fencing_token,stage:"DISCOVERY",status:"PENDING"},{},"PUT"));
    const claim=await api(base,`/api/v1/workflows/${flow.workflow_id}/jobs/claim`,worker(token,{lease_ms:120_000},{"idempotency-key":`${runId}-claim`})),job=claim.body.job;
    const files=[{type:"media",path:mediaFixturePath},{type:"bilingual_srt",path:join(fixtureDir,"DemoBbc01AA.srt")},{type:"learning_content",path:join(fixtureDir,"DemoBbc01AA.learning.json")}],manifestRows:any[]=[];
    for(const file of files){const bytes=readFileSync(file.path),sha=createHash("sha256").update(bytes).digest("hex");const sent=await fetch(`${base}/api/v1/jobs/${job.job_id}/artifacts/${sha}/content`,{method:"PUT",headers:{"x-maintenance-protocol":String(MAINTENANCE_PROTOCOL),authorization:`Bearer ${token}`,"x-fencing-token":String(job.fencing_token)},body:bytes});assert.equal(sent.status,201);await api(base,`/api/v1/jobs/${job.job_id}/artifacts`,worker(token,{fencing_token:job.fencing_token,sha256:sha,size_bytes:bytes.length,artifact_type:file.type}));manifestRows.push({artifact_type:file.type,sha256:sha,size_bytes:bytes.length,stage:"FIREBASE_SYNCHRONIZATION",dependency_hash:null});}
    const manifest=coordinatorPublicationManifestHash({job_id:job.job_id,job_key:jobKey,title:"Synthetic recovery acceptance",checkpoint:{category:fixtureCategory}},manifestRows),qualityPayload={quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
    await api(base,`/api/v1/jobs/${job.job_id}/quality-receipts`,worker(token,{fencing_token:job.fencing_token,receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(qualityPayload),dependency_hash:manifest,validator_version:"emulator-kit",payload:qualityPayload}));
    const requested=await api(base,`/api/v1/jobs/${job.job_id}/publications/prepare`,worker(token,{fencing_token:job.fencing_token,idempotency_key:`recovery-${runId}`,manifest_hash:manifest},{"idempotency-key":`recovery-${runId}`})),publicationId=String(requested.body.publication_id);assert.equal(requested.response.status,202);
    let state="";for(let i=0;i<40;i++){const status=await api(base,`/api/v1/admin/publications/${publicationId}`,admin());state=status.body.publication?.state??"";if(state==="RECONCILE_REQUIRED")break;await new Promise(resolveWait=>setTimeout(resolveWait,100));}
    assert.equal(state,"RECONCILE_REQUIRED");
    const materialId=`bbc_${jobKey}`,assetPath=`users/${recoveryUid}/mediaAssets/bbc_${jobKey}_${manifestRows[0].sha256.slice(0,20)}`;
    const assetBefore=await api(FIRESTORE,`/v1/projects/${PROJECT}/databases/(default)/documents/${assetPath.split("/").join("/")}`,{headers:{authorization:"Bearer owner"}});assert.equal(assetBefore.response.status,404,"Firestore batch has not exposed partial ELP metadata");
    const objectBefore=await fetch(`${STORAGE}/v0/b/${encodeURIComponent(BUCKET)}/o/${encodeURIComponent(`users/${recoveryUid}/assets/bbc_${jobKey}_${manifestRows[0].sha256.slice(0,20)}/${manifestRows[0].sha256}`)}`,{headers:{authorization:"Bearer owner"}});assert.equal(objectBefore.status,200,"Storage object exists after injected interruption");
    await close();await new Promise(resolveWait=>setTimeout(resolveWait,5_100));server=start("readback");await listen();
    let coordinatorLag:any;for(let i=0;i<80;i++){const response=await api(base,`/api/v1/admin/publications/${publicationId}`,admin());coordinatorLag=response.body.publication;if(coordinatorLag?.state==="RECONCILE_REQUIRED"&&Number(coordinatorLag.execution_attempt)>=2)break;await new Promise(resolveWait=>setTimeout(resolveWait,250));}
    assert.equal(coordinatorLag?.state,"RECONCILE_REQUIRED");assert.ok(Number(coordinatorLag.execution_attempt)>=2);
    const firebaseAlreadyPublished=await api(FIRESTORE,`/v1/projects/${PROJECT}/databases/(default)/documents/users/${recoveryUid}/materials/${materialId}`,{headers:{authorization:"Bearer owner"}});assert.equal(firebaseAlreadyPublished.response.status,200,"Firebase commit exists although Coordinator receipt was not committed");
    await close();await new Promise(resolveWait=>setTimeout(resolveWait,5_100));server=start("none");await listen();
    let result:any;for(let i=0;i<80;i++){const response=await api(base,`/api/v1/admin/publications/${publicationId}`,admin());result=response.body.publication;if(result?.state==="COMPLETED"||result?.state==="PERMANENT_FAILURE")break;await new Promise(resolveWait=>setTimeout(resolveWait,250));}
    assert.equal(result?.state,"COMPLETED",JSON.stringify(result));assert.ok(Number(result.execution_attempt)>=2);
    const completed=await api(base,"/api/v1/admin/jobs?workflow_id="+flow.workflow_id,admin());assert.equal(completed.body.jobs.find((item:any)=>item.job_id===job.job_id).status,"COMPLETED");
  }finally{await close();rmSync(root,{recursive:true,force:true});}
});

test("Firestore generation preconditions, invalid quality receipts, and readback mismatches fail closed",{timeout:120_000},async()=>{
  for(const mode of ["stale-generation","readback-mismatch","invalid-quality","artifact-hash-mismatch"] as const){
    const root=mkdtempSync(join(tmpdir(),`coordinator-${mode}-`)),runId=randomUUID().replaceAll("-","").slice(0,10),owner=`coordinator-${mode}-${runId}`;let assetPath="",generationPath="";
    await seedCategory(owner);
    const hooks=mode==="stale-generation"?{async beforeFirestoreCommit(){const response=await fetch(`${FIRESTORE}/v1/projects/${PROJECT}/databases/(default)/documents/${generationPath}?updateMask.fieldPaths=generation`,{method:"PATCH",headers:{authorization:"Bearer owner","content-type":"application/json"},body:JSON.stringify({fields:{generation:{integerValue:"99"}}})});assert.equal(response.status,200);}}:
      mode==="readback-mismatch"?{async afterFirestoreCommit(){const response=await fetch(`${FIRESTORE}/v1/projects/${PROJECT}/databases/(default)/documents/${assetPath}?updateMask.fieldPaths=sha256`,{method:"PATCH",headers:{authorization:"Bearer owner","content-type":"application/json"},body:JSON.stringify({fields:{sha256:{stringValue:"0".repeat(64)}}})});assert.equal(response.status,200);}}:undefined;
    const server=createCoordinatorServer({databasePath:join(root,"coordinator.sqlite3"),artifactDirectory:join(root,"artifacts"),adminToken:ADMIN,firebasePublisher:{target:{project:PROJECT,bucket:BUCKET,uid:owner,firestoreBase:FIRESTORE,storageBase:STORAGE,storageUploadBase:STORAGE},publisherId:`emulator-${mode}`,credentialProvider:()=>"owner"},...(hooks?{publisherTestHooks:hooks}:{})});
    await new Promise<void>(resolveListen=>server.listen(0,"127.0.0.1",resolveListen));const addr=server.address();assert.ok(addr&&typeof addr!=="string");const base=`http://127.0.0.1:${addr.port}`;
    try{
      const scenario=await seedPublication(base,`${mode}-${runId}`,mode==="invalid-quality"?{quality_review_status:"FAILED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}}:undefined),materialId=`bbc_${scenario.jobKey}`;assetPath=`users/${owner}/mediaAssets/bbc_${scenario.jobKey}_${scenario.rows[0].sha256.slice(0,20)}`;generationPath=`users/${owner}/publicationGenerations/${materialId}`;
      if(mode==="artifact-hash-mismatch"){const sha=String(scenario.rows[0].sha256);writeFileSync(join(root,"artifacts",sha.slice(0,2),sha),"tampered after server-side hash registration");}
      const requested=await api(base,`/api/v1/jobs/${scenario.job.job_id}/publications/prepare`,scenario.request);
      if(mode==="invalid-quality"){
        assert.ok(requested.response.status>=400&&requested.response.status<500);
        const reader=new FirebaseOwnerClient({project:PROJECT,bucket:BUCKET,uid:owner,firestoreBase:FIRESTORE,storageBase:STORAGE},"owner");
        assert.equal(await reader.readDoc(assetPath.split("/")),null,"invalid quality never writes material metadata");
        continue;
      }
      assert.equal(requested.response.status,202);const publicationId=String(requested.body.publication_id);
      let result:any;for(let i=0;i<80;i++){const response=await api(base,`/api/v1/admin/publications/${publicationId}`,admin());result=response.body.publication;if(["PERMANENT_FAILURE","COMPLETED"].includes(result?.state))break;await new Promise(resolveWait=>setTimeout(resolveWait,250));}
      assert.equal(result?.state,"PERMANENT_FAILURE",JSON.stringify(result));
      const job=(await api(base,"/api/v1/admin/jobs?workflow_id="+scenario.workflowId,admin())).body.jobs.find((item:any)=>item.job_id===scenario.job.job_id);assert.equal(job.status,"FAILED");
      const asset=await api(FIRESTORE,`/v1/projects/${PROJECT}/databases/(default)/documents/${assetPath}`,{headers:{authorization:"Bearer owner"}});
      if(mode==="stale-generation"){assert.equal(asset.response.status,404,"atomic Firestore commit wrote no ELP document after marker CAS failed");}
      else if(mode==="artifact-hash-mismatch"){assert.equal(asset.response.status,404,"invalid quality or changed artifact is rejected before any Firebase write");}
      else {assert.equal(asset.response.status,200);assert.equal(asset.body.fields.sha256.stringValue,"0".repeat(64),"the readback mismatch remains visible and no server receipt is issued");}
      assert.equal(result.receipt,null);
    }finally{await new Promise<void>(resolveClose=>server.close(()=>resolveClose()));rmSync(root,{recursive:true,force:true});}
  }
});
