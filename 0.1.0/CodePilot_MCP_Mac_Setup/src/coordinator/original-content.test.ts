import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinatorServer } from "./server.js";
import { planOriginalCanary,activateOriginalCanary,originalCanaryAssignment } from "./store.js";
import { updateOriginalBudget } from "./original-budget.js";
import { contentIdentity,contentWorkflowDefinition } from "./content-core.js";
import { topicSchema,verifyScript,ttsPayload,canonicalHash,TTS_MODEL } from "./original-content-contract.js";
import { openCoordinatorDatabase,registerWorkflow,issueWorker,createJobs,claimNextJob,reportCheckpoint,registerArtifact,submitQualityReceipt,hashCanonical,startOriginalGeneration,finishOriginalGeneration,getJob } from "./store.js";
const topic={topicId:"peru-20261214",title:"Peru studies Antarctica",sources:[{url:"https://example.org/news",publisher:"Test source",publishedAt:"2026-12-14T12:00:00Z",evidence:"Fixture only, not verified news."}],facts:[{id:"fact-1",text:"A ship leaves Peru.",sourceUrls:["https://example.org/news"]}]};
const factSha="a".repeat(64);
const script={level:"A1",title:"A ship",factSha256:factSha,turns:[{speaker:"Alex",text:"A ship left Peru.",factIds:["fact-1"]},{speaker:"Maya",text:"Where is it going?",factIds:[]}]};
test("reviewed fact references, grade limits and native two-speaker request",()=>{
 assert.equal(topicSchema.parse(topic).topicId,topic.topicId);
 assert.throws(()=>topicSchema.parse({...topic,facts:[{...topic.facts[0],sourceUrls:["https://other.example.org"]}]}));
 assert.deepEqual(verifyScript(topic,script,factSha,"A1"),script);
 assert.throws(()=>verifyScript(topic,script,factSha,"A2"),/ORIGINAL_SCRIPT_FACT_MISMATCH/);
 assert.throws(()=>verifyScript(topic,{...script,turns:[{...script.turns[0],factIds:["absent"]},script.turns[1]]},factSha,"A1"),/ORIGINAL_SCRIPT_FACT_MISMATCH/);
 const payload=ttsPayload(script);
 assert.equal(payload.contents[0]!.parts.length,2);
 assert.equal(payload.contents[0]!.parts[1]!.speechMetadata.speaker,"Maya");
 assert.equal(payload.generationConfig.speechConfig.multiSpeakerVoiceConfig.speakerVoiceConfigs.length,2);
 assert.equal(canonicalHash(payload),canonicalHash(ttsPayload(script)));
});
test("central generation is one shot, requires reviewed script, completion hashes and live lease",()=>{
 const dir=mkdtempSync(join(tmpdir(),"original-generation-"));
 const path=join(dir,"state.sqlite");
 const db=openCoordinatorDatabase(path);
 const now=1_800_000_000_000, workflow="original-content-v1";
 try{
  registerWorkflow(db,contentWorkflowDefinition(workflow),now);
  for(const id of ["w1","w2"])issueWorker(db,{worker_id:id,device_id:id,runtime_id:"codepilot",session_id:id,instance_id:id,platform:"win32",capabilities:["workflow."+workflow,"artifact.read","artifact.write","content.discover","content.fact.review","content.script.generate","content.audio.generate","content.align"]},now);
  const i=contentIdentity({schemaVersion:1,sourceId:"elp",productionType:"ai_generated",acquisitionType:"tts",topicId:topic.topicId,languageLevel:"A1",revision:"v1",access:{scope:"private",ownerId:"owner"}});
  const job=createJobs(db,workflow,[{job_key:i.jobKey,title:topic.title,checkpoint:{content_identity:i.identity}}],now).jobs[0]!;
  const artifact=(lease:{worker_id:string;fencing_token:number},role:string,sha:string,time:number)=>registerArtifact(db,job.job_id,lease,{sha256:sha,size_bytes:123,artifact_type:role,storage_key:sha.slice(0,2)+"/"+sha},time);
  const receipt=(lease:{worker_id:string;fencing_token:number},role:string,sha:string,time:number)=>{
   const payload={approved:true,notes:"fixture"};
   return submitQualityReceipt(db,job.job_id,lease,{receipt_type:role,receipt_sha256:hashCanonical(payload),dependency_hash:sha,validator_version:"fixture",payload},time);
  };
  const req={scriptSha256:"b".repeat(64),model:TTS_MODEL,requestSha256:canonicalHash(ttsPayload(script))};
  const claim=(worker:string,time:number)=>claimNextJob(db,worker,workflow,30000,time,job.job_key,1)!;
  let c=claim("w1",now),lease={worker_id:"w1",fencing_token:c.fencing_token};
  assert.throws(()=>startOriginalGeneration(db,job.job_id,lease,req,now+1),/ORIGINAL_GENERATION_STAGE_INVALID/);
  artifact(lease,"source_metadata","c".repeat(64),now+1);
  reportCheckpoint(db,job.job_id,lease,{stage:c.stage,status:"PENDING",patch:{topic_sha256:"c".repeat(64)}},now+2);
  c=claim("w1",now+3);lease={worker_id:"w1",fencing_token:c.fencing_token};
  artifact(lease,"fact_sources",factSha,now+4);receipt(lease,"fact_review",factSha,now+4);
  reportCheckpoint(db,job.job_id,lease,{stage:c.stage,status:"PENDING",patch:{fact_sha256:factSha}},now+5);
  c=claim("w1",now+6);lease={worker_id:"w1",fencing_token:c.fencing_token};
  artifact(lease,"script",req.scriptSha256,now+7);receipt(lease,"script_review",req.scriptSha256,now+7);
  reportCheckpoint(db,job.job_id,lease,{stage:c.stage,status:"PENDING",patch:{script_sha256:req.scriptSha256}},now+8);
  c=claim("w1",now+9);lease={worker_id:"w1",fencing_token:c.fencing_token};
  assert.throws(()=>startOriginalGeneration(db,job.job_id,lease,{...req,scriptSha256:"e".repeat(64)},now+10),/ORIGINAL_SCRIPT_HASH_MISMATCH/);
  assert.equal(startOriginalGeneration(db,job.job_id,lease,req,now+10).granted,true);
  assert.throws(()=>startOriginalGeneration(db,job.job_id,lease,req,now+11),/ORIGINAL_GENERATION_RECONCILE_REQUIRED/);
  const result={requestSha256:req.requestSha256,rawSha256:"d".repeat(64),mediaSha256:"e".repeat(64),usage:{promptTokens:100,audioTokens:150,textTokens:20,totalTokens:270}};
  assert.throws(()=>finishOriginalGeneration(db,job.job_id,lease,result,now+11),/ORIGINAL_GENERATION_ARTIFACTS_REQUIRED/);
  assert.throws(()=>reportCheckpoint(db,job.job_id,lease,{stage:c.stage,status:"PENDING",patch:{hashes:{media:result.mediaSha256}}},now+11),/ORIGINAL_GENERATION_INCOMPLETE/);
  artifact(lease,"generated_audio",result.rawSha256,now+12);artifact(lease,"media",result.mediaSha256,now+12);
  assert.equal(finishOriginalGeneration(db,job.job_id,lease,result,now+13).completed,true);
  assert.equal(finishOriginalGeneration(db,job.job_id,lease,result,now+14).completed,true);
  assert.throws(()=>startOriginalGeneration(db,job.job_id,lease,req,now+15),/ORIGINAL_GENERATION_ALREADY_COMPLETED/);
  receipt(lease,"media_validation",result.mediaSha256,now+15);receipt(lease,"generation_usage",result.mediaSha256,now+15);
  reportCheckpoint(db,job.job_id,lease,{stage:c.stage,status:"PENDING",patch:{hashes:{media:result.mediaSha256}}},now+16);
  assert.equal(getJob(db,job.job_id)!.stage,"ALIGNMENT");
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

const activationInput={workerId:"windows-canary",topicId:"canary-fixture",title:"A science story",revision:"v1"};
const activationTarget={project:"fixture-project",bucket:"fixture-bucket",uid:"fixture-owner"};
const activationIdentity=contentIdentity({schemaVersion:1,sourceId:"elp-original",productionType:"ai_generated",acquisitionType:"tts",topicId:activationInput.topicId,languageLevel:"A1",revision:activationInput.revision,access:{scope:"private",ownerId:activationTarget.uid}});
const activationPolicy={target:activationTarget,materialId:activationIdentity.ref.materialId,generationEnabled:true,publisherConfigured:true,nativeReady:true,projectionConflict:false};
test("activation binds the configured owner, exact release and budget without reserving or charging",()=>{
 const dir=mkdtempSync(join(tmpdir(),"original-activation-")),db=openCoordinatorDatabase(join(dir,"db.sqlite"));
 try{
  issueWorker(db,{worker_id:activationInput.workerId,device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["bbc.pipeline"]});
  const plan=planOriginalCanary(db,activationInput,activationPolicy);
  assert.deepEqual(plan.blockers,[]);
  assert.equal(plan.identity.ref.ownerId,activationTarget.uid);
  assert.equal(plan.budget.monthlyLimitCents,10000);
  assert.equal(plan.budget.reservedCents,0);
  assert.throws(()=>activateOriginalCanary(db,activationInput,{...activationPolicy,generationEnabled:false},plan.requestHash),/GENERATION_DISABLED/);
  assert.throws(()=>activateOriginalCanary(db,activationInput,{...activationPolicy,materialId:"content_"+"f".repeat(64)},plan.requestHash),/MATERIAL_NOT_ENABLED/);
  assert.throws(()=>activateOriginalCanary(db,activationInput,activationPolicy,"0".repeat(64)),/PLAN_MISMATCH/);
  assert.equal(originalCanaryAssignment(db,activationIdentity.ref.materialId,activationInput.workerId),null);
  updateOriginalBudget(db,{expectedRevision:plan.budget.revision,monthlyLimitCents:0});
  assert.throws(()=>activateOriginalCanary(db,activationInput,activationPolicy,plan.requestHash),/BUDGET_EXHAUSTED/);
  updateOriginalBudget(db,{expectedRevision:plan.budget.revision+1,monthlyLimitCents:10000});
  const a=activateOriginalCanary(db,activationInput,activationPolicy,plan.requestHash);
  assert.equal(a.created,true);assert.equal(a.job.stage,"TOPIC_DISCOVERY");
  assert.equal(a.budget.reservedCents,0);
  assert.equal(originalCanaryAssignment(db,activationIdentity.ref.materialId,activationInput.workerId)?.job_id,a.job.job_id);
  assert.equal(originalCanaryAssignment(db,activationIdentity.ref.materialId,"other-worker"),null);
  const again=activateOriginalCanary(db,activationInput,activationPolicy,plan.requestHash);
  assert.equal(again.created,false);assert.equal(again.job.job_id,a.job.job_id);
  const changed={...activationInput,revision:"v2"};
  const next=planOriginalCanary(db,changed,activationPolicy);
  assert.ok(next.blockers.includes("ORIGINAL_CANARY_ACTIVATION_CONFLICT"));
  assert.throws(()=>activateOriginalCanary(db,changed,activationPolicy,next.requestHash),/ACTIVATION_CONFLICT/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_original_canary_activation").get() as {n:number}).n,1);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test("production activation HTTP authorization: no worker self-grant or arbitrary creation or claims",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"original-activation-http-")),path=join(dir,"db.sqlite"),admin="a".repeat(48),publisher="p".repeat(48);
 const server=createCoordinatorServer({databasePath:path,artifactDirectory:join(dir,"artifacts"),adminToken:admin,publisherToken:publisher,publisherBaseUrl:"http://127.0.0.1:1",publisherTarget:activationTarget,originalGenerationEnabled:true,unifiedContentCanaryMaterialId:activationIdentity.ref.materialId,museNativeValidator:{python:"fixture",wrapper:"fixture",bundle:"fixture",dart:"fixture",manifestSha256:"a".repeat(64)}});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port+"/api/v1",ah={"x-coordinator-admin-token":admin};
  const post=async(route:string,body:unknown,headers:Record<string,string>={})=>{
   const r=await fetch(base+route,{method:"POST",headers:{"content-type":"application/json","x-maintenance-protocol":"2","idempotency-key":crypto.randomUUID(),...headers},body:JSON.stringify(body)});
   return {status:r.status,body:await r.json() as any};
  };
  const grant=async(id:string)=>post("/admin/workers",{worker_id:id,device_id:id,runtime_id:"fixture",session_id:id,instance_id:id,platform:"win32",capabilities:["bbc.pipeline"]},ah);
  const w=await grant(activationInput.workerId),other=await grant("other-worker");assert.equal(w.status,201);assert.equal(other.status,201);
  const wh={authorization:"Bearer "+w.body.token},oh={authorization:"Bearer "+other.body.token};
  const planRoute="/admin/original-canary/plan",activateRoute="/admin/original-canary/activate";
  assert.equal((await post(planRoute,activationInput,wh)).status,401);
  const plan=await post(planRoute,activationInput,ah);assert.equal(plan.status,200,JSON.stringify(plan.body));assert.equal(plan.body.activationReady,true);
  assert.equal(plan.body.ref.ownerId,activationTarget.uid);
  assert.equal((await post(activateRoute,{...activationInput,expectedRequestHash:plan.body.requestHash},wh)).status,401);
  const active=await post(activateRoute,{...activationInput,expectedRequestHash:plan.body.requestHash},ah);
  assert.equal(active.status,201,JSON.stringify(active.body));
  const route="/workflows/original-content-v1/jobs";
  assert.equal((await post(route,{jobs:[{job_key:activationIdentity.jobKey,title:"Another",checkpoint:{content_identity:activationIdentity.identity}}]},wh)).status,403);
  assert.equal((await post(route+"/claim",{lease_ms:300000},wh)).status,403);
  assert.equal((await post(route+"/claim",{job_key:activationIdentity.jobKey},oh)).status,403);
  const claim=await post(route+"/claim",{job_key:activationIdentity.jobKey,lease_ms:300000},wh);
  assert.equal(claim.status,200,JSON.stringify(claim.body));assert.equal(claim.body.job.job_id,active.body.job.job_id);
  assert.equal(claim.body.job.checkpoint.content_identity.access.ownerId,activationTarget.uid);
  const db=openCoordinatorDatabase(path);
  try{assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_original_generation").get() as {n:number}).n,0);}
  finally{db.close();}
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
