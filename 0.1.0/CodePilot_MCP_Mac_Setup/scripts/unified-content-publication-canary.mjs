// Explicit local integration rehearsal using the two real Phase 7A canary jobs.
// Does NOT call Gemini or Firebase. Final readback is a synthetic trusted-Publisher
// protocol fixture; real artifact hashes and current ELP Dart receipts are verified.
import assert from "node:assert/strict";
import {randomBytes,createHash} from "node:crypto";
import {readFile,mkdir,writeFile,cp,mkdtemp} from "node:fs/promises";
import {join,resolve} from "node:path";
import {createCoordinatorServer} from "../dist/coordinator/server.js";
import {openCoordinatorDatabase,inspectPrivateContentPublication,getJob} from "../dist/coordinator/store.js";
import Database from "better-sqlite3";
import {contentIdentity} from "../dist/publisher/content-identity.js";
import {coordinatorRequest,listQualityReceiptsRemote} from "../dist/coordinator/bbc-client.js";
const root=process.env.PHASE7_CANARY_BASE,nativePath=process.env.PHASE7_NATIVE_CONFIG;
if(process.argv[2]!=="--local-only"||!root||!nativePath)throw Error("LOCAL_ONLY_EXPLICIT_OPT_IN_REQUIRED");
const base=resolve(root),originalRun=join(base,"phase7-native-6dzmcnzh");
const currentNative=JSON.parse(await readFile(nativePath,"utf8"));
const source=JSON.parse(await readFile(join(base,"phase7-voa-96fduy6p","source-request-reviewed.json"),"utf8"));
const sourceConfig={sourceId:"voa-private-canary",adapter:"direct_video",enabled:true,targetLevels:["B1"],discovery:"evergreen",retentionDays:3,dailyQuota:1,rightsPolicy:"private_only",allowedHosts:source.allowedHosts,attribution:"Voice of America",termsUrl:"https://learningenglish.voanews.com/p/5374.html"};
const jobs=[{track:"original",id:"f593b5bf-8be8-41f8-946f-7392603cba6e"},{track:"authentic",id:"ec691386-e17a-47cf-899f-90238cbbe4a8"}];
const digest=b=>createHash("sha256").update(b).digest("hex");
const results=[];
for(const item of jobs){
 const dir=await mkdtemp(join(base,"phase7b-protocol-"+item.track+"-"));
 const path=join(dir,"db.sqlite"),artifacts=join(dir,"artifacts");
 // SQLite's online backup API gives a consistent isolated copy.
 const original=new Database(join(originalRun,"db.sqlite"),{readonly:true,fileMustExist:true});
 try{await original.backup(path);}finally{original.close();}
 await cp(join(originalRun,"artifacts"),artifacts,{recursive:true,errorOnExist:true});
 const db=openCoordinatorDatabase(path);
 let job,identity,manifest;
 try{
  job=getJob(db,item.id);assert.ok(job);assert.equal(job.stage,"PUBLICATION");
  identity=contentIdentity(job.checkpoint.content_identity);
  manifest=job.checkpoint.content_publication_manifest_sha256;
  assert.throws(()=>inspectPrivateContentPublication(db,item.id,{project:"local-test-project",bucket:"local-test-bucket",uid:"other-owner",material_id:identity.ref.materialId},currentNative.manifestSha256),/TARGET_MISMATCH/);
 }finally{db.close();}
 const target={project:"local-test-project",bucket:"local-test-bucket",uid:"canary-owner"};
 const admin=randomBytes(32).toString("hex"),pub=randomBytes(32).toString("hex");
 const server=createCoordinatorServer({databasePath:path,artifactDirectory:artifacts,adminToken:admin,publisherToken:pub,publisherTarget:target,publisherBaseUrl:"http://127.0.0.1:1",unifiedContentCanaryMaterialId:identity.ref.materialId,museNativeValidator:currentNative,authenticSources:[sourceConfig]});
 await new Promise(r=>server.listen(0,"127.0.0.1",r));
 try{
  const url="http://127.0.0.1:"+server.address().port;
  const ah={"x-coordinator-admin-token":admin},ph={"x-coordinator-publisher-token":pub};
  const post=async(path,body,headers)=>{const r=await fetch(url+"/api/v1"+path,{method:"POST",headers:{"content-type":"application/json","idempotency-key":randomBytes(16).toString("hex"),...headers},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  const args={job_id:item.id,material_id:identity.ref.materialId,release_id:identity.ref.releaseId,manifest_sha256:manifest};
  const approval={...args,category:"Isolated category",review_evidence:"Local protocol fixture only; no authorization for external redistribution."};
  const prepare="/admin/unified-content-canary/prepare",revalidate="/admin/unified-content-canary/revalidate";
  assert.equal((await post(prepare,approval,{})).status,401);
  const stale=await post(prepare,approval,ah);assert.notEqual(stale.status,202);assert.match(JSON.stringify(stale.body),/native_validation/);
  const wrong=await post(revalidate,{...args,release_id:"release_"+"f".repeat(64)},ah);assert.notEqual(wrong.status,200);
  const reset=await post(revalidate,args,ah);assert.equal(reset.status,200,JSON.stringify(reset.body));
  const workerId="phase7b-"+randomBytes(6).toString("hex");
  const w=await post("/admin/workers",{worker_id:workerId,device_id:workerId,runtime_id:"local-canary",session_id:workerId,instance_id:workerId,platform:"win32",capabilities:["workflow."+identity.workflowId,"artifact.read","artifact.write","content.validate"]},ah);
  assert.equal(w.status,201,JSON.stringify(w.body));
  const remote={baseUrl:url,workerId,token:w.body.token,timeoutMs:30000};
  const request=(route,body)=>coordinatorRequest(remote,route,{method:"POST",headers:{"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify(body)});
  const claimed=await request("/workflows/"+identity.workflowId+"/jobs/claim",{job_key:identity.jobKey,lease_ms:300000});
  assert.equal(claimed.job.stage,"CONTENT_VALIDATION");
  const fence=claimed.job.fencing_token,route="/jobs/"+item.id+"/native-validation/",requestId="phase7b-native-"+randomBytes(8).toString("hex");
  let native=await request(route+"start",{fencing_token:fence,request_id:requestId});
  for(let n=0;n<80&&native.state==="RUNNING";n++){await new Promise(r=>setTimeout(r,500));native=await coordinatorRequest(remote,route+"status/"+requestId,{headers:{"x-fencing-token":String(fence)}});}
  assert.equal(native.state,"PASSED",JSON.stringify(native));
  const {receipts}=await listQualityReceiptsRemote(remote,item.id,fence);
  const proof=receipts.find(r=>r.receipt_id===native.receipt_id);
  assert.equal(proof.payload.native_manifest_sha256,currentNative.manifestSha256);
  await request(route+"advance",{fencing_token:fence});
  const approved=await post(prepare,approval,ah);assert.equal(approved.status,202,JSON.stringify(approved.body));
  assert.equal((await post(prepare,approval,ah)).body.publication_id,approved.body.publication_id);
  assert.notEqual((await post(prepare,{...approval,category:"Other category"},ah)).status,202);
  assert.equal((await post("/publisher/claim",{owner:"legacy-publisher"},ph)).status,409);
  const owner="isolated-publisher-"+randomBytes(4).toString("hex");
  const claim=()=>post("/publisher/claim",{owner,unified_content_canary_protocol:1},ph);
  const c=await claim();assert.equal(c.status,200,JSON.stringify(c.body));let work=c.body.publication;
  assert.equal(work.job.job_id,item.id);assert.deepEqual(work.job.content_identity,identity.identity);assert.equal(work.job.video_id,undefined);assert.equal(work.quality_receipt.receipt_id,native.receipt_id);
  assert.equal((await claim()).body.publication,null);
  const pubPath="/publisher/publications/"+work.publication.publication_id;
  for(const a of Object.values(work.artifacts)){
   const r=await fetch(url+"/api/v1"+pubPath+"/artifacts/"+a.sha256,{headers:{...ph,"x-publisher-owner":owner}});
   assert.equal(r.status,200);const bytes=Buffer.from(await r.arrayBuffer());assert.equal(bytes.length,a.size_bytes);assert.equal(digest(bytes),a.sha256);
  }
  const wrongArtifact=await fetch(url+"/api/v1"+pubPath+"/artifacts/"+manifest,{headers:{...ph,"x-publisher-owner":owner}});assert.equal(wrongArtifact.status,404);
  // A test-only readback receipt exercises the central protocol, NOT Firebase.
  // Resolve canonical learning hash from the already reviewed exact manifest.
  const store=openCoordinatorDatabase(path);let descriptor;
  try{const row=store.prepare("SELECT storage_key FROM coordinator_artifacts WHERE sha256=?").get(manifest);descriptor=JSON.parse(await readFile(join(artifacts,row.storage_key),"utf8"));}finally{store.close();}
  const receipt={schema_version:1,source:"coordinator-external-publisher",publication_id:work.publication.publication_id,publication_generation:work.publication.publication_generation,execution_attempt:work.publication.execution_attempt,manifest_hash:manifest,quality_receipt_id:native.receipt_id,verified_at:new Date().toISOString(),result:{owner_uid:target.uid,material_id:identity.ref.materialId,content_ref:identity.ref,firebase_sync_status:"VERIFIED",readback:{media:work.artifacts.media.sha256,subtitle:work.artifacts.subtitle.sha256,reviewed_learning_content:work.artifacts.learning_content.sha256,learning_content:descriptor.artifacts.find(a=>a.kind==="learning").sha256,catalog_projection:digest("synthetic catalog projection fixture"),category:digest("synthetic category fixture")}}};
  const complete=receipt=>post(pubPath+"/complete",{owner,receipt},ph);
  const bad=structuredClone(receipt);bad.result.content_ref.releaseId="release_"+"f".repeat(64);assert.notEqual((await complete(bad)).status,200);
  const missing=structuredClone(receipt);delete missing.result.readback.catalog_projection;assert.notEqual((await complete(missing)).status,200);
  const wrongHash=structuredClone(receipt);wrongHash.result.readback.learning_content="a".repeat(64);assert.notEqual((await complete(wrongHash)).status,200);
  assert.equal((await post(pubPath+"/fail",{owner,error_code:"FIXTURE_TRANSIENT_FAILURE"},ph)).status,200);
  await new Promise(r=>setTimeout(r,5100));
  const retry=await claim();assert.equal(retry.status,200);work=retry.body.publication;assert.equal(work.publication.publication_id,receipt.publication_id);assert.equal(work.publication.execution_attempt,receipt.execution_attempt+1);
  assert.notEqual((await complete(receipt)).status,200);
  receipt.execution_attempt=work.publication.execution_attempt;
  const done=await complete(receipt);assert.equal(done.status,200,JSON.stringify(done.body));assert.equal(done.body.state,"COMPLETED");
  assert.equal((await claim()).body.publication,null);
  const list=await fetch(url+"/api/v1/admin/jobs?workflow_id="+identity.workflowId,{headers:ah}).then(r=>r.json());
  const final=list.jobs.find(j=>j.job_id===item.id);assert.equal(final.stage,"FINAL_VERIFICATION");assert.equal(final.status,"COMPLETED");
  const out={track:item.track,status:"PASS_LOCAL_PROTOCOL",nativeReceiptId:native.receipt_id,stage:final.stage,jobStatus:final.status,executionAttempts:work.publication.execution_attempt,realArtifactReadback:true,firebaseReadback:"SYNTHETIC_LOCAL_ONLY",productionWrites:0,geminiCalls:0};
  await writeFile(join(dir,"protocol-receipt.json"),JSON.stringify(out,null,2));results.push(out);console.log(JSON.stringify(out));
 }finally{await new Promise(r=>server.close(r));}
}
console.log(JSON.stringify({results}));
