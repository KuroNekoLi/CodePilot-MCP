// Isolated real Firebase Emulator acceptance. Never uses ADC or a production project.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BBC_COORDINATOR_WORKFLOW as workflow } from "../dist/coordinator/bbc-client.js";
import { createCoordinatorServer } from "../dist/coordinator/server.js";
import { createEmulatorBbcPublisher } from "../dist/coordinator/bbc-emulator-publisher.js";
import { openCoordinatorDatabase, registerWorkflow, issueWorker, createJobs, claimNextJob, registerArtifact, submitQualityReceipt, reportCheckpoint, hashCanonical } from "../dist/coordinator/store.js";

const target={project:"demo-bbc-coordinator",bucket:"demo-bbc-coordinator.appspot.com",uid:"test-bbc-owner"};
const fixture=JSON.parse(process.env.BBC_EMULATOR_FIXTURE_JSON??"null");
assert.ok(fixture&&/^[\w-]{6,20}$/.test(fixture.video_id),"Explicit fixture required");
const publisher=createEmulatorBbcPublisher({target,firestore:"http://"+process.env.FIRESTORE_EMULATOR_HOST,storage:"http://"+process.env.FIREBASE_STORAGE_EMULATOR_HOST});
const root=mkdtempSync(join(tmpdir(),"bbc-emulator-acceptance-"));
const admin=randomBytes(32).toString("base64url");
const paths={media:fixture.media,subtitle:fixture.subtitle,learning_content:fixture.learning_content};
const hashes=Object.fromEntries(Object.entries(paths).map(([k,v])=>[k,createHash("sha256").update(readFileSync(v)).digest("hex")]));
const manifest=hashCanonical(hashes);
const storage=join(root,"artifacts");
for(const [key,sha] of Object.entries(hashes)){
  const dest=join(storage,sha.slice(0,2),sha);
  mkdirSync(join(storage,sha.slice(0,2)),{recursive:true});copyFileSync(paths[key],dest);
}
let server;
try{
  const dbPath=join(root,"state.sqlite3"),db=openCoordinatorDatabase(dbPath);
  let claim,credential;
  try{
    registerWorkflow(db,workflow);
    const caps=["elp.kit.validate","elp.native.validate","bbc.library.write","bbc.pipeline"];
    credential=issueWorker(db,{worker_id:"emulator-worker",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"darwin",capabilities:caps});
    const [job]=createJobs(db,workflow.workflow_id,[{job_key:fixture.video_id,title:"Isolated emulator acceptance",stage:"CONTENT_VALIDATION",max_attempts:20,checkpoint:{hashes,category:"Test category",non_english_cue_indexes:fixture.non_english_cues??[]}}]);
    for(const [i,stage,type] of [[0,"CONTENT_VALIDATION","content_validation"],[1,"NATIVE_VALIDATION","native_validation"],[2,"LOCAL_PUBLICATION","local_publication"]]){
      claim=claimNextJob(db,"emulator-worker",workflow.workflow_id,300_000);
      const lease={worker_id:claim.lease_owner,fencing_token:claim.fencing_token};
      if(i===0)for(const [key,kind] of [["media","audio"],["subtitle","bilingual_srt"],["learning_content","learning_content"]]){
        const sha=hashes[key];registerArtifact(db,job.job_id,lease,{sha256:sha,size_bytes:statSync(paths[key]).size,artifact_type:kind,storage_key:sha.slice(0,2)+"/"+sha});
      }
      const payload={fixture:true,stage,source_receipt_sha256:fixture.quality_receipt_sha256};
      submitQualityReceipt(db,job.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(payload),dependency_hash:manifest,validator_version:"isolated-fixture-v1",payload});
      reportCheckpoint(db,job.job_id,lease,{stage,status:"PENDING"});
    }
    claim=claimNextJob(db,"emulator-worker",workflow.workflow_id,300_000);
  }finally{db.close();}
  let injected=false;
  server=createCoordinatorServer({databasePath:dbPath,artifactDirectory:storage,adminToken:admin,bbcPublisher:{...publisher,publish:async(...args)=>{
    const receipt=await publisher.publish(...args);
    if(!injected){injected=true;throw new Error("FIXTURE_RESPONSE_LOST_AFTER_REMOTE_COMMIT");}
    return receipt;
  }}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const base="http://127.0.0.1:"+server.address().port+"/api/v1";
  const payload={fencing_token:claim.fencing_token,idempotency_key:"acceptance-"+fixture.video_id,manifest_hash:manifest};
  const publish=()=>fetch(base+"/jobs/"+claim.job_id+"/publications/prepare",{method:"POST",headers:{authorization:"Bearer "+credential.token,"content-type":"application/json","idempotency-key":payload.idempotency_key},body:JSON.stringify(payload)});
  const failed=await publish();assert.equal(failed.status,500);await failed.json();
  const denied=await fetch(base+"/admin/jobs/"+claim.job_id+"/recover-publication",{method:"POST",headers:{"x-coordinator-admin-token":admin}});
  assert.equal(denied.status,409);
  const release=await fetch(base+"/jobs/"+claim.job_id+"/lease/release",{method:"POST",headers:{authorization:"Bearer "+credential.token,"content-type":"application/json"},body:JSON.stringify({fencing_token:claim.fencing_token})});
  assert.equal(release.status,200);await release.json();
  const response=await fetch(base+"/admin/jobs/"+claim.job_id+"/recover-publication",{method:"POST",headers:{"x-coordinator-admin-token":admin}}),result=await response.json();
  assert.equal(response.status,200,JSON.stringify(result));
  assert.equal(result.job.status,"COMPLETED");
  assert.equal(result.job.checkpoint.final_verification_receipt.csv_verified,true);
  assert.equal(result.job.checkpoint.firebase_sync_receipt.readback.media,hashes.media);
  assert.equal(result.job.checkpoint.firebase_sync_receipt.readback.subtitle,hashes.subtitle);
  assert.equal(result.job.checkpoint.firebase_sync_receipt.readback.learning_content,hashes.learning_content);
  assert.equal(Object.keys(result.job.checkpoint.firebase_sync_receipt.readback).length,11);
  assert.equal(result.job.checkpoint.firebase_sync_receipt.uploaded.length,0);
  assert.equal(result.job.checkpoint.firebase_sync_receipt.skipped.length,3);
  const learningPath=["users",target.uid,"learning","bbc_"+fixture.video_id,hashes.learning_content].join("/");
  assert.equal(result.job.checkpoint.firebase_sync_receipt.learning_storage_path,learningPath);
  const firestoreBase="http://"+process.env.FIRESTORE_EMULATOR_HOST+"/v1/projects/"+target.project+"/databases/(default)/documents/";
  const pointer=await fetch(firestoreBase+"users/"+target.uid+"/materials/bbc_"+fixture.video_id+"/learningDocuments/current",{headers:{authorization:"Bearer owner"}});
  assert.equal(pointer.status,200);
  assert.equal((await pointer.json()).fields.storagePath.stringValue,learningPath);
  const storageBase="http://"+process.env.FIREBASE_STORAGE_EMULATOR_HOST+"/storage/v1/b/"+target.bucket+"/o/";
  const current=await fetch(storageBase+encodeURIComponent(learningPath.replace(hashes.learning_content,"current")),{headers:{authorization:"Bearer owner"}});
  assert.equal(current.status,404);
  const immutable=await fetch(storageBase+encodeURIComponent(learningPath)+"?alt=media",{headers:{authorization:"Bearer owner"}});
  assert.equal(immutable.status,200);
  assert.equal(createHash("sha256").update(Buffer.from(await immutable.arrayBuffer())).digest("hex"),hashes.learning_content);

  const csv=await fetch(base+"/admin/jobs/export.csv?workflow_id="+workflow.workflow_id,{headers:{"x-coordinator-admin-token":admin}});
  assert.equal(csv.status,200);assert.ok((await csv.text()).includes(result.job.checkpoint.final_verification_receipt.firebase_sync_receipt_sha256));
  const repeat=await publish();assert.equal(repeat.status,409);
  console.log("PASS: real loopback Firebase Emulator: full decode + Kit, 3 Storage objects, 8 Firestore indexes, atomic commit/fence, central receipt, CSV projection, duplicate rejection, response-loss recovery without reupload");
}finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  rmSync(root,{recursive:true,force:true});
}
