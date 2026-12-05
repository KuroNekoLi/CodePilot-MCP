// Isolated real Firebase Emulator acceptance. Never uses ADC or a production project.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {execFileSync} from "node:child_process";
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
    const caps=["youtube.download","bbc.classify","asr","subtitle.generate","subtitle.review","learning.content","elp.kit.validate","elp.native.validate","bbc.library.write","bbc.pipeline"];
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
  // A second valid version and an independent competing version use the same
  // subtitle/anchor content, with different generation metadata.
  const originalLearning=JSON.parse(readFileSync(paths.learning_content,"utf8"));
  const revisionArtifact=(timestamp)=>{
    const obj=structuredClone(originalLearning);obj.generation.generatedAt=timestamp;
    const bytes=Buffer.from(JSON.stringify(obj,null,2)+"\n"),sha=createHash("sha256").update(bytes).digest("hex");
    const dir=join(storage,sha.slice(0,2));mkdirSync(dir,{recursive:true});
    const path=join(dir,sha);writeFileSync(path,bytes);
    return {path,sha,size:bytes.length};
  };
  const v2=revisionArtifact("2026-12-05T03:00:00Z"),rival=revisionArtifact("2026-12-05T04:00:00Z");
  const secondHashes={...hashes,learning_content:v2.sha},secondManifest=hashCanonical(secondHashes);
  const rivalHashes={...hashes,learning_content:rival.sha},rivalManifest=hashCanonical(rivalHashes);
  const injected=new Set();
  let firstIntent,firstArtifacts,racePassed=false;

  server=createCoordinatorServer({databasePath:dbPath,artifactDirectory:storage,adminToken:admin,bbcPublisher:{...publisher,publish:async(...args)=>{
    const [intent,artifacts,owned]=args;
    if(intent.generation===1&&!firstIntent){firstIntent=intent;firstArtifacts=new Map(artifacts);}
    let receipt;
    if(intent.generation===2&&!racePassed){
      // Both publishers read generation 1 and stage their writes before either
      // commit is sent. Deliver primary first, then the stale rival CAS.
      const realFetch=globalThis.fetch;
      let primaryDone,releasePrimary;
      primaryDone=new Promise(resolve=>{releasePrimary=resolve;});
      let rivalReady,releaseRival;
      rivalReady=new Promise(resolve=>{releaseRival=resolve;});
      const wait=(promise)=>Promise.race([promise,new Promise((_,reject)=>{const t=setTimeout(()=>reject(new Error("FIXTURE_COMMIT_BARRIER_TIMEOUT")),30_000);t.unref();})]);
      globalThis.fetch=async(url,init)=>{
        if(String(url).endsWith("/documents:commit")&&init?.body){
          const body=JSON.parse(init.body);
          const fence=body.writes.find(w=>w.update?.name.includes("/coordinatorPublicationFences/"));
          const digest=fence?.update?.fields?.manifestHash?.stringValue;
          if(digest===secondManifest){await wait(rivalReady);try{return await realFetch(url,init);}finally{releasePrimary();}}
          if(digest===rivalManifest){releaseRival();await wait(primaryDone);return realFetch(url,init);}
        }
        return realFetch(url,init);
      };
      try{
        const rivalArtifacts=new Map(artifacts);rivalArtifacts.delete(v2.sha);rivalArtifacts.set(rival.sha,rival.path);
        const competitor={...intent,publication_id:"rival-"+intent.publication_id,hashes:rivalHashes,manifest_hash:rivalManifest};
        const results=await Promise.allSettled([publisher.publish(intent,artifacts,owned),publisher.publish(competitor,rivalArtifacts,()=>{})]);
        assert.equal(results[0].status,"fulfilled",String(results[0].reason));
        assert.equal(results[1].status,"rejected");
        assert.match(String(results[1].reason),/COORDINATOR_FIREBASE_HTTP_/);
        receipt=results[0].value;racePassed=true;
      }finally{globalThis.fetch=realFetch;}
    }else receipt=await publisher.publish(...args);
    if(intent.generation<=2&&!injected.has(intent.generation)){injected.add(intent.generation);throw new Error("FIXTURE_RESPONSE_LOST_AFTER_REMOTE_COMMIT");}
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
  const repeat=await publish();assert.equal(repeat.status,200);
  assert.equal((await repeat.json()).historical,false);
  if(process.env.BBC_VERSIONED_ACCEPTANCE==="1"){
  const firstReceipt=result.job.checkpoint.firebase_sync_receipt;
  const revisionBody={expected_generation:1,hashes:secondHashes};
  const revisionUrl=base+"/admin/jobs/"+claim.job_id+"/request-revision";
  const revision=await fetch(revisionUrl,{method:"POST",headers:{"x-coordinator-admin-token":admin,"content-type":"application/json","idempotency-key":"revision-2"},body:JSON.stringify(revisionBody)});
  assert.equal(revision.status,200,await revision.clone().text());
  assert.equal((await revision.json()).job.stage,"LEARNING_CONTENT_GENERATION");
  const repeatRevision=await fetch(revisionUrl,{method:"POST",headers:{"x-coordinator-admin-token":admin,"content-type":"application/json","idempotency-key":"revision-2"},body:JSON.stringify(revisionBody)});
  assert.equal(repeatRevision.status,200);
  const conflictingRevision=await fetch(revisionUrl,{method:"POST",headers:{"x-coordinator-admin-token":admin,"content-type":"application/json","idempotency-key":"revision-rival"},body:JSON.stringify({expected_generation:1,hashes:rivalHashes})});
  assert.equal(conflictingRevision.status,409);
  let secondClaim;
  const revisionDb=openCoordinatorDatabase(dbPath);
  try{
    for(const [stage,type] of [["LEARNING_CONTENT_GENERATION","learning_review"],["CONTENT_VALIDATION","content_validation"],["NATIVE_VALIDATION","native_validation"],["LOCAL_PUBLICATION","local_publication"]]){
      const c=claimNextJob(revisionDb,"emulator-worker",workflow.workflow_id,300_000);
      assert.equal(c.stage,stage);
      const lease={worker_id:c.lease_owner,fencing_token:c.fencing_token};
      if(stage==="LEARNING_CONTENT_GENERATION"){
        registerArtifact(revisionDb,c.job_id,lease,{sha256:v2.sha,size_bytes:v2.size,artifact_type:"learning_content_candidate",storage_key:v2.sha.slice(0,2)+"/"+v2.sha});
        assert.throws(()=>reportCheckpoint(revisionDb,c.job_id,lease,{stage,status:"RUNNING",checkpoint:{hashes:rivalHashes}}),/REVISION_MANIFEST_CONFLICT/);
      }
      if(stage==="CONTENT_VALIDATION")registerArtifact(revisionDb,c.job_id,lease,{sha256:v2.sha,size_bytes:v2.size,artifact_type:"learning_content",storage_key:v2.sha.slice(0,2)+"/"+v2.sha});
      const evidence={fixture:true,stage,manifest:secondManifest};
      const dependency=type==="learning_review"?v2.sha:secondManifest;
      submitQualityReceipt(revisionDb,c.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(evidence),dependency_hash:dependency,validator_version:"isolated-fixture-v2",payload:evidence});
      reportCheckpoint(revisionDb,c.job_id,lease,{stage,status:"PENDING"});
    }
    secondClaim=claimNextJob(revisionDb,"emulator-worker",workflow.workflow_id,300_000);
    assert.equal(secondClaim.stage,"FIREBASE_SYNCHRONIZATION");
    assert.equal(claimNextJob(revisionDb,"emulator-worker",workflow.workflow_id,300_000),null);
  }finally{revisionDb.close();}
  const newPayload={fencing_token:secondClaim.fencing_token,idempotency_key:"acceptance-v2-"+fixture.video_id,manifest_hash:secondManifest};
  const secondPublish=()=>fetch(base+"/jobs/"+secondClaim.job_id+"/publications/prepare",{method:"POST",headers:{authorization:"Bearer "+credential.token,"content-type":"application/json","idempotency-key":newPayload.idempotency_key},body:JSON.stringify(newPayload)});
  const failedV2=await secondPublish();assert.equal(failedV2.status,500,await failedV2.clone().text());assert.equal(racePassed,true);
  const releaseV2=await fetch(base+"/jobs/"+secondClaim.job_id+"/lease/release",{method:"POST",headers:{authorization:"Bearer "+credential.token,"content-type":"application/json"},body:JSON.stringify({fencing_token:secondClaim.fencing_token})});
  assert.equal(releaseV2.status,200);
  const recoveryV2=await fetch(base+"/admin/jobs/"+secondClaim.job_id+"/recover-publication",{method:"POST",headers:{"x-coordinator-admin-token":admin}});
  assert.equal(recoveryV2.status,200,await recoveryV2.clone().text());
  const final=await recoveryV2.json(),finalReceipt=final.job.checkpoint.firebase_sync_receipt;
  assert.equal(finalReceipt.publication_generation,2);
  assert.equal(finalReceipt.readback.learning_content,v2.sha);
  assert.equal(finalReceipt.uploaded.length,0);
  assert.equal(finalReceipt.skipped.length,3);
  const pointer2=await fetch(firestoreBase+"users/"+target.uid+"/materials/bbc_"+fixture.video_id+"/learningDocuments/current",{headers:{authorization:"Bearer owner"}});
  assert.equal((await pointer2.json()).fields.storagePath.stringValue,learningPath.replace(hashes.learning_content,v2.sha));
  const oldObject=await fetch(storageBase+encodeURIComponent(learningPath)+"?alt=media",{headers:{authorization:"Bearer owner"}});
  assert.equal(createHash("sha256").update(Buffer.from(await oldObject.arrayBuffer())).digest("hex"),hashes.learning_content);
  await assert.rejects(publisher.publish(firstIntent,firstArtifacts,()=>{}),/REMOTE_FENCE_CONFLICT/);
  const historical=await publish();assert.equal(historical.status,200);
  const historicalBody=await historical.json();assert.equal(historicalBody.historical,true);assert.equal(historicalBody.job,undefined);
  assert.equal(historicalBody.receipt.readback.learning_content,firstReceipt.readback.learning_content);
  const currentCsv=await fetch(base+"/admin/jobs/export.csv?workflow_id="+workflow.workflow_id,{headers:{"x-coordinator-admin-token":admin}});
  assert.ok((await currentCsv.text()).includes(final.job.checkpoint.final_verification_receipt.firebase_sync_receipt_sha256));
  const checkDb=openCoordinatorDatabase(dbPath);
  try{
    const rows=checkDb.prepare("SELECT publication_generation,state,manifest_hash FROM coordinator_publications ORDER BY publication_generation").all();
    assert.deepEqual(rows.map(r=>[r.publication_generation,r.state,r.manifest_hash]),[[1,"COMPLETED",manifest],[2,"COMPLETED",secondManifest]]);
  }finally{checkDb.close();}
  console.log("PASS: generation 1 -> 2, competing remote CAS rejected, historical replay, old content preserved, same intent recovery, latest CSV");
  // A third revision changes every transport hash, preserving the reviewed
  // speech and cue semantics. This exercises material and subtitle CAS, not
  // merely a learning pointer change. Fixture receipts are test-only.
  const storeFixture=(bytes)=>{
    const sha=createHash("sha256").update(bytes).digest("hex"),dir=join(storage,sha.slice(0,2));
    mkdirSync(dir,{recursive:true});const path=join(dir,sha);writeFileSync(path,bytes);
    return {sha,path,size:bytes.length};
  };
  const remux=join(root,"remux.m4a");
  execFileSync(process.env.FFMPEG_PATH??"ffmpeg",["-v","error","-y","-i",paths.media,"-map","0:a:0","-c","copy","-metadata","comment=isolated-version-three",remux],{timeout:60000,stdio:"ignore"});
  const media3=storeFixture(readFileSync(remux));
  const srt3=storeFixture(Buffer.from(readFileSync(paths.subtitle,"utf8").replace(/\r?\n/g,"\r\n")));
  const doc3=structuredClone(originalLearning);doc3.generation.generatedAt="2026-12-05T05:00:00Z";doc3.source.originalBytesHash=srt3.sha;
  const learning3=storeFixture(Buffer.from(JSON.stringify(doc3,null,2)+"\n"));
  const asr3=storeFixture(Buffer.from(JSON.stringify({testFixture:true,source:"remux preserves the reviewed audio stream"})));
  const thirdHashes={media:media3.sha,subtitle:srt3.sha,learning_content:learning3.sha},thirdManifest=hashCanonical(thirdHashes);
  assert.notEqual(media3.sha,hashes.media);assert.notEqual(srt3.sha,hashes.subtitle);
  const revision3=await fetch(revisionUrl,{method:"POST",headers:{"x-coordinator-admin-token":admin,"content-type":"application/json","idempotency-key":"revision-3"},body:JSON.stringify({expected_generation:2,hashes:thirdHashes})});
  assert.equal(revision3.status,200,await revision3.clone().text());assert.equal((await revision3.json()).job.stage,"DOWNLOAD");
  const fixtureStages=[
    ["DOWNLOAD","media_validation",media3.sha,[[media3,"audio"]]],
    ["CLASSIFICATION",null,null,[]],
    ["TRANSCRIPTION","asr_review",media3.sha,[[asr3,"asr_candidate"]]],
    ["SUBTITLE_GENERATION","translation_review",srt3.sha,[[srt3,"bilingual_srt_candidate"]]],
    ["SUBTITLE_REVIEW","subtitle_review",srt3.sha,[[srt3,"bilingual_srt"]]],
    ["LEARNING_CONTENT_GENERATION","learning_review",learning3.sha,[[learning3,"learning_content_candidate"]]],
    ["CONTENT_VALIDATION","content_validation",thirdManifest,[[learning3,"learning_content"]]],
    ["NATIVE_VALIDATION","native_validation",thirdManifest,[]],
    ["LOCAL_PUBLICATION","local_publication",thirdManifest,[]],
  ];
  let thirdClaim;
  const db3=openCoordinatorDatabase(dbPath);
  try{
    for(const [stage,type,dependency,artifacts] of fixtureStages){
      const c=claimNextJob(db3,"emulator-worker",workflow.workflow_id,300_000);assert.equal(c.stage,stage);
      const lease={worker_id:c.lease_owner,fencing_token:c.fencing_token};
      for(const [f,kind] of artifacts)registerArtifact(db3,c.job_id,lease,{sha256:f.sha,size_bytes:f.size,artifact_type:kind,storage_key:f.sha.slice(0,2)+"/"+f.sha});
      if(type){
        const evidence={fixture:true,stage,manifest:thirdManifest};
        submitQualityReceipt(db3,c.job_id,lease,{receipt_type:type,receipt_sha256:hashCanonical(evidence),dependency_hash:dependency,validator_version:"isolated-fixture-v3",payload:evidence});
      }
      reportCheckpoint(db3,c.job_id,lease,{stage,status:"PENDING"});
    }
    thirdClaim=claimNextJob(db3,"emulator-worker",workflow.workflow_id,300_000);assert.equal(thirdClaim.stage,"FIREBASE_SYNCHRONIZATION");
  }finally{db3.close();}
  const thirdPayload={fencing_token:thirdClaim.fencing_token,idempotency_key:"acceptance-v3-"+fixture.video_id,manifest_hash:thirdManifest};
  const thirdResponse=await fetch(base+"/jobs/"+thirdClaim.job_id+"/publications/prepare",{method:"POST",headers:{authorization:"Bearer "+credential.token,"content-type":"application/json","idempotency-key":thirdPayload.idempotency_key},body:JSON.stringify(thirdPayload)});
  assert.equal(thirdResponse.status,200,await thirdResponse.clone().text());
  const third=await thirdResponse.json(),thirdReceipt=third.job.checkpoint.firebase_sync_receipt;
  assert.equal(thirdReceipt.publication_generation,3);
  assert.deepEqual(Object.fromEntries(Object.keys(thirdHashes).map(k=>[k,thirdReceipt.readback[k]])),thirdHashes);
  assert.equal(thirdReceipt.uploaded.length,3);
  const materialBase=firestoreBase+"users/"+target.uid+"/materials/bbc_"+fixture.video_id;
  const readFields=async(url)=>{const r=await fetch(url,{headers:{authorization:"Bearer owner"}});assert.equal(r.status,200);return (await r.json()).fields;};
  assert.equal((await readFields(materialBase)).assetSha256.stringValue,media3.sha);
  for(const lang of ["en","zh"]){const track=await readFields(materialBase+"/subtitleTracks/"+lang);assert.equal(track.sha256.stringValue,srt3.sha);assert.equal(Number(track.revision.integerValue),2);}
  assert.equal((await readFields(materialBase+"/learningDocuments/current")).sha256.stringValue,learning3.sha);
  console.log("PASS: generation 2 -> 3 changed media, subtitle and learning hashes; material/subtitle/pointer CAS and readback");

  }

  console.log("PASS: real loopback Firebase Emulator: full decode + Kit, 3 Storage objects, 8 Firestore indexes, atomic commit/fence, central receipt, CSV projection, duplicate rejection, response-loss recovery without reupload");
}finally{
  if(server)await new Promise(resolve=>server.close(resolve));
  rmSync(root,{recursive:true,force:true});
}
