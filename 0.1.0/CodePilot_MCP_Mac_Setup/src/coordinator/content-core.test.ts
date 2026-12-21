import assert from "node:assert/strict";
import test from "node:test";
import { contentIdentity, contentWorkflowDefinition, validateSourceRegistry, assertSourceAdmission, contentPublicationCandidate } from "./content-core.js";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { openCoordinatorDatabase, registerWorkflow, createJobs, issueWorker, claimNextJob, claimFailureReason, getBbcWorkerPool, reportCheckpoint, releaseLease, assertBbcAgentSlot, getJob, preparePublication } from "./store.js";
import { createCoordinatorServer } from "./server.js";
import { claimPublication,inspectPrivateContentPublication,revalidatePrivateContentCanary } from "./store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const raw={schemaVersion:1,sourceId:"elp-news",productionType:"ai_generated",acquisitionType:"tts",topicId:"peru-20261214",languageLevel:"A1",revision:"v1",access:{scope:"private",ownerId:"owner-a"}} as const;
test("identity isolates level, owner, scope, and revision; stable material across revisions",()=>{
  const a=contentIdentity(raw), b=contentIdentity({...raw,revision:"v2"});
  assert.equal(a.ref.materialId,b.ref.materialId);
  assert.notEqual(a.jobKey,b.jobKey);
  assert.notEqual(a.ref.releaseId,b.ref.releaseId);
  assert.notEqual(a.ref.materialId,contentIdentity({...raw,languageLevel:"A2"}).ref.materialId);
  assert.notEqual(a.ref.materialId,contentIdentity({...raw,access:{scope:"private",ownerId:"owner-b"}}).ref.materialId);
  assert.notEqual(a.ref.materialId,contentIdentity({...raw,access:{scope:"platform",ownerId:null}}).ref.materialId);
  assert.throws(()=>contentIdentity({...raw,access:{scope:"platform",ownerId:"owner-a"}}));
  const episode={schemaVersion:1,sourceId:"news-rss",productionType:"authentic",acquisitionType:"rss",externalId:"episode-1",languageLevel:"B1",revision:"v1",access:raw.access};
  assert.notEqual(contentIdentity(episode).jobKey,contentIdentity({...episode,sourceId:"other-rss"}).jobKey);
});
test("source registry validates distinct sources, enabled adapter, level and private policy",()=>{
  const source={sourceId:"elp-news",adapter:"tts",enabled:true,targetLevels:["A1","A2"],discovery:"today",retentionDays:3,dailyQuota:2,rightsPolicy:"private_only"};
  const registry=validateSourceRegistry([source]);
  assertSourceAdmission(registry,contentIdentity(raw).identity);
  assert.throws(()=>validateSourceRegistry([source,source]),/CONTENT_SOURCE_DUPLICATE/);
  assert.throws(()=>assertSourceAdmission(registry,contentIdentity({...raw,languageLevel:"B1"}).identity),/CONTENT_SOURCE_NOT_ADMITTED/);
  assert.throws(()=>assertSourceAdmission(registry,contentIdentity({...raw,access:{scope:"platform",ownerId:null}}).identity),/CONTENT_SOURCE_SCOPE_FORBIDDEN/);
});
test("publication candidate canonicalizes roles and refuses wrong formats or duplicates",()=>{
  const descriptors=[{role:"media",sha256:"a".repeat(64),sizeBytes:100,mediaType:"audio/mp4"},
    {role:"bilingual_srt",sha256:"b".repeat(64),sizeBytes:100,mediaType:"text/plain"},
    {role:"learning_content",sha256:"c".repeat(64),sizeBytes:100,mediaType:"application/json"}];
  const a=contentPublicationCandidate(raw,descriptors),b=contentPublicationCandidate(raw,[...descriptors].reverse());
  assert.equal(a.manifestSha256,b.manifestSha256);
  assert.throws(()=>contentPublicationCandidate(raw,[descriptors[0],descriptors[0],descriptors[2]]),/CONTENT_PUBLICATION_ARTIFACTS_INVALID/);
  assert.throws(()=>contentPublicationCandidate(raw,[{...descriptors[0],mediaType:"text/plain"},...descriptors.slice(1)]),/CONTENT_PUBLICATION_ARTIFACTS_INVALID/);
});
test("opt-in workflow definitions enforce identity, no skipped stages, explicit grants, shared pool and recovery",()=>{
  const dir=mkdtempSync(join(tmpdir(),"content-core-")), db=openCoordinatorDatabase(join(dir,"db.sqlite"));
  const now=1_800_000_000_000;
  try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
    const def=contentWorkflowDefinition("original-content-v1");
    registerWorkflow(db,def,now);
    assert.throws(()=>registerWorkflow(db,{...def,stages:def.stages.slice(1)},now),/CONTENT_WORKFLOW_DEFINITION_INVALID/);
    issueWorker(db,{worker_id:"w",device_id:"d",runtime_id:"r",session_id:"s",instance_id:"i",platform:"win32",
      capabilities:["bbc.pipeline","workflow.original-content-v1","content.discover","artifact.read","artifact.write"]},now);
    issueWorker(db,{worker_id:"legacy",device_id:"d2",runtime_id:"r",session_id:"s",instance_id:"i2",platform:"win32",
      capabilities:["bbc.pipeline","artifact.read","artifact.write"]},now);
    const a=contentIdentity(raw), input={job_key:a.jobKey,title:"Original story",checkpoint:{content_identity:raw}};
    assert.throws(()=>createJobs(db,def.workflow_id,[{...input,job_key:"wrong"}],now),/CONTENT_JOB_IDENTITY_INVALID/);
    assert.throws(()=>createJobs(db,def.workflow_id,[{...input,stage:"PUBLICATION"}],now),/CONTENT_JOB_IDENTITY_INVALID/);
    const created=createJobs(db,def.workflow_id,[input],now).jobs[0]!;
    assert.equal(createJobs(db,def.workflow_id,[input],now).jobs[0]!.job_id,created.job_id);
    assert.throws(()=>claimNextJob(db,"legacy",def.workflow_id,30000,now),/COORDINATOR_WORKFLOW_FORBIDDEN/);
    const old=createJobs(db,"bbc-pipeline-v1",[{job_key:"DemoBbc01AA",title:"Old"}],now).jobs[0]!;
    assert.ok(claimNextJob(db,"w","bbc-pipeline-v1",30000,now,old.job_key,1));
    assert.equal(claimNextJob(db,"w",def.workflow_id,30000,now,a.jobKey,1),null);
    const claim=claimNextJob(db,"w",def.workflow_id,30000,now,a.jobKey,2)!;
    assert.equal(claim.agent_slot,2);
    assert.equal(getBbcWorkerPool(db,"w",now).active_count,2);
    assert.throws(()=>assertBbcAgentSlot(db,claim.job_id,"w",claim.fencing_token,1),/COORDINATOR_AGENT_SLOT_CONFLICT/);
    const lease={worker_id:"w",fencing_token:claim.fencing_token};
    assert.throws(()=>reportCheckpoint(db,claim.job_id,lease,{stage:claim.stage,status:"RUNNING",patch:{content_identity:{...raw,revision:"v2"}}},now+1),/CONTENT_IDENTITY_IMMUTABLE/);
    reportCheckpoint(db,claim.job_id,lease,{stage:claim.stage,status:"REVIEW_REQUIRED"},now+1);
    const recovered=claimNextJob(db,"w",def.workflow_id,30000,now+2,undefined,2,{jobId:claim.job_id,expectedStatus:"REVIEW_REQUIRED"})!;
    assert.ok(recovered.fencing_token>claim.fencing_token);
    assert.throws(()=>reportCheckpoint(db,claim.job_id,lease,{stage:claim.stage,status:"RUNNING"},now+3),/COORDINATOR_LEASE_LOST/);
    releaseLease(db,claim.job_id,{worker_id:"w",fencing_token:recovered.fencing_token},now+3);
    assert.equal(getJob(db,claim.job_id)!.status,"REVIEW_REQUIRED");
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test("three workflow families share five slots and new publication fails closed",()=>{
  const dir=mkdtempSync(join(tmpdir(),"content-pool-")), db=openCoordinatorDatabase(join(dir,"db.sqlite"));
  const now=1_800_000_000_000;
  try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
    registerWorkflow(db,contentWorkflowDefinition("original-content-v1"),now);
    registerWorkflow(db,contentWorkflowDefinition("authentic-content-v1"),now);
    issueWorker(db,{worker_id:"multi",device_id:"d",runtime_id:"r",session_id:"s",instance_id:"i",platform:"win32",
      capabilities:["bbc.pipeline","workflow.original-content-v1","workflow.authentic-content-v1","content.discover","content.publish","artifact.read","artifact.write"]},now);
    const jobs=[{workflow_id:"bbc-pipeline-v1",job_key:"DemoBbc02AA"}];
    createJobs(db,"bbc-pipeline-v1",[{job_key:jobs[0]!.job_key,title:"Legacy"}],now);
    for(let i=0;i<5;i++){
      const identity=i%2===0?{...raw,topicId:"story-"+i}:{schemaVersion:1,sourceId:"news-rss",productionType:"authentic",acquisitionType:"rss",externalId:"episode-"+i,languageLevel:"B1",revision:"v1",access:raw.access};
      const a=contentIdentity(identity);
      createJobs(db,a.workflowId,[{job_key:a.jobKey,title:"Story "+i,checkpoint:{content_identity:identity}}],now);
      jobs.push({workflow_id:a.workflowId,job_key:a.jobKey});
    }
    for(let i=0;i<5;i++){
      const j=jobs[i]!;
      assert.ok(claimNextJob(db,"multi",j.workflow_id,30000,now,j.job_key,i+1));
    }
    assert.equal(getBbcWorkerPool(db,"multi",now).active_count,5);
    const pending=jobs[5]!;
    assert.equal(claimNextJob(db,"multi",pending.workflow_id,30000,now,pending.job_key,1),null);
    const active=getBbcWorkerPool(db,"multi",now).active;
    const victim=active.find(a=>a.agent_slot===3)!;
    const job=getJob(db,victim.job_id)!;
    releaseLease(db,job.job_id,{worker_id:"multi",fencing_token:job.fencing_token},now+1);
    const claim=claimNextJob(db,"multi",pending.workflow_id,30000,now+2,pending.job_key,3)!;
    assert.ok(claim);
    assert.throws(()=>preparePublication(db,claim.job_id,{worker_id:"multi",fencing_token:claim.fencing_token},
      {idempotency_key:"test-publication",manifest_hash:"a".repeat(64),target:{project:"test",bucket:"test",uid:"owner-a",material_id:"fake"},quality_receipt_id:"fake"},now+3),
      /CONTENT_PUBLICATION_NOT_ENABLED/);
    assert.equal(getJob(db,claim.job_id)!.stage,"TOPIC_DISCOVERY");
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test("private canary requires exact owner and keeps publication claims isolated",()=>{
 const dir=mkdtempSync(join(tmpdir(),"private-canary-")),db=openCoordinatorDatabase(join(dir,"db.sqlite"));
 const now=1_800_000_000_000;
 try{
  registerWorkflow(db,contentWorkflowDefinition("original-content-v1"),now);
  const a=contentIdentity(raw),j=createJobs(db,a.workflowId,[{job_key:a.jobKey,title:"Story",checkpoint:{content_identity:a.identity}}],now).jobs[0]!;
  const target={project:"test",bucket:"test",uid:"owner-a",material_id:a.ref.materialId};
  assert.throws(()=>inspectPrivateContentPublication(db,j.job_id,{...target,uid:"wrong"},"a".repeat(64)),/TARGET_MISMATCH/);
  assert.throws(()=>inspectPrivateContentPublication(db,j.job_id,target,"a".repeat(64)),/HASHES_REQUIRED/);
  assert.throws(()=>revalidatePrivateContentCanary(db,j.job_id,target,a.ref.releaseId,"a".repeat(64)),/TARGET_MISMATCH/);
  // Synthetic queue row: test claim selection only, not quality admission.
  db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,target_key,target_json,publication_generation,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'REQUESTED',?,?,?,?,?,?)").run("fixture-publication",j.job_id,"fixture","a".repeat(64),"b".repeat(64),"fixture-target",JSON.stringify(target),1,now,now);
  assert.equal(claimPublication(db,"legacy",now),null);
  assert.equal(claimPublication(db,"other",now,120000,undefined,"content_"+"f".repeat(64)),null);
  assert.equal(claimPublication(db,"canary",now,120000,undefined,a.ref.materialId)?.publication_id,"fixture-publication");
  assert.equal(claimPublication(db,"canary",now,120000,undefined,a.ref.materialId),null);
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test("claim with content publication enabled and unified canary configured does not mismatch parameters",()=>{
 const dir=mkdtempSync(join(tmpdir(),"claim-params-")),db=openCoordinatorDatabase(join(dir,"db.sqlite"));
 const now=1_800_000_000_000;
 try{
  registerWorkflow(db,contentWorkflowDefinition("original-content-v1"),now);
  const a=contentIdentity(raw),j=createJobs(db,a.workflowId,[{job_key:a.jobKey,title:"Story",checkpoint:{content_identity:a.identity}}],now).jobs[0]!;
  const target={project:"test",bucket:"test",uid:"owner-a",material_id:a.ref.materialId};
  db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,target_key,target_json,publication_generation,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'REQUESTED',?,?,?,?,?,?)").run("fixture-publication-2",j.job_id,"fixture-2","a".repeat(64),"b".repeat(64),"fixture-target-2",JSON.stringify(target),1,now,now);
  assert.equal(claimPublication(db,"publisher",now,120000,undefined,a.ref.materialId,undefined,true)?.publication_id,"fixture-publication-2");
 }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
test("unified private publication HTTP endpoint defaults to disabled and rejects conflicting configuration",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"private-canary-http-")),admin="a".repeat(48);
 const opts={databasePath:join(dir,"db.sqlite"),artifactDirectory:join(dir,"artifacts"),adminToken:admin};
 assert.throws(()=>createCoordinatorServer({...opts,unifiedContentCanaryMaterialId:"content_"+"a".repeat(64)}),/CANARY_CONFIG_INVALID/);
 const server=createCoordinatorServer(opts);
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const addr=server.address();assert.ok(addr&&typeof addr!=="string");
  for(const action of ["prepare","revalidate"]){
   const url:string="http://127.0.0.1:"+addr.port+"/api/v1/admin/unified-content-canary/"+action;
   const req=(headers:Record<string,string>):Promise<Response>=>fetch(url,{method:"POST",headers:{"content-type":"application/json",...headers},body:"{}"});
   assert.equal((await req({})).status,401);
   assert.equal((await req({"x-coordinator-admin-token":admin})).status,409);
  }
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});

test("authentic PUBLICATION is claimable by exact job_key for bbc.pipeline agent; generic/original/unauthorized stay blocked with reason",()=>{
  const dir=mkdtempSync(join(tmpdir(),"content-pub-claim-")),db=openCoordinatorDatabase(join(dir,"db.sqlite"));
  const now=1_800_000_000_000;
  try{
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now);
    registerWorkflow(db,contentWorkflowDefinition("authentic-content-v1"),now);
    registerWorkflow(db,contentWorkflowDefinition("original-content-v1"),now);
    // Production muse worker shape: only bbc.pipeline, no content.publish.
    issueWorker(db,{worker_id:"muse",device_id:"d",runtime_id:"r",session_id:"s",instance_id:"i",platform:"win32",capabilities:["bbc.pipeline"]},now);
    issueWorker(db,{worker_id:"stranger",device_id:"d2",runtime_id:"r",session_id:"s",instance_id:"i2",platform:"win32",capabilities:["content.discover"]},now);
    const episode={schemaVersion:1,sourceId:"voa-learning-science-rss",productionType:"authentic",acquisitionType:"rss",externalId:"episode-pub",languageLevel:"B1",revision:"v1",access:raw.access};
    const a=contentIdentity(episode);
    const job=createJobs(db,"authentic-content-v1",[{job_key:a.jobKey,title:"Science episode",checkpoint:{content_identity:episode}}],now).jobs[0]!;
    // Synthetic advance to PUBLICATION (quality gates are covered elsewhere).
    db.prepare("UPDATE coordinator_jobs SET stage='PUBLICATION',status='PENDING',required_capabilities_json=? WHERE job_id=?")
      .run(JSON.stringify(["artifact.read","artifact.write","content.publish"]),job.job_id);
    // Generic untargeted claim must not pick up PUBLICATION.
    assert.equal(claimNextJob(db,"muse","authentic-content-v1",30000,now,undefined,1),null);
    // Unauthorized worker is forbidden outright.
    assert.throws(()=>claimNextJob(db,"stranger","authentic-content-v1",30000,now,a.jobKey,1),/COORDINATOR_WORKFLOW_FORBIDDEN/);
    assert.equal(claimFailureReason(db,"stranger","authentic-content-v1",a.jobKey,["PUBLICATION"],1,now),"COORDINATOR_WORKFLOW_FORBIDDEN");
    // Stage mismatch reports a reason instead of bare null.
    assert.equal(claimNextJob(db,"muse","authentic-content-v1",30000,now,a.jobKey,1,undefined,undefined,false,["ALIGNMENT"]),null);
    assert.equal(claimFailureReason(db,"muse","authentic-content-v1",a.jobKey,["ALIGNMENT"],1,now),"COORDINATOR_STAGE_MISMATCH:PUBLICATION");
    // Targeted claim succeeds for the bbc.pipeline agent (publish itself stays server-owned).
    const claimed=claimNextJob(db,"muse","authentic-content-v1",30000,now,a.jobKey,1,undefined,undefined,false,["PUBLICATION"])!;
    assert.equal(claimed.job_id,job.job_id);assert.equal(claimed.stage,"PUBLICATION");
    releaseLease(db,job.job_id,{worker_id:"muse",fencing_token:claimed.fencing_token},now+1);
    // FINAL_VERIFICATION remains server-completed, not agent-claimable.
    db.prepare("UPDATE coordinator_jobs SET stage='FINAL_VERIFICATION',status='PENDING' WHERE job_id=?").run(job.job_id);
    assert.equal(claimNextJob(db,"muse","authentic-content-v1",30000,now+2,a.jobKey,1),null);
    assert.equal(claimFailureReason(db,"muse","authentic-content-v1",a.jobKey,undefined,1,now+2),"CONTENT_PUBLICATION_NOT_CLAIMABLE:FINAL_VERIFICATION");
    // Original-content PUBLICATION keeps its production-worker-only path.
    const orig=contentIdentity(raw);
    const ojob=createJobs(db,"original-content-v1",[{job_key:orig.jobKey,title:"Original",checkpoint:{content_identity:raw}}],now).jobs[0]!;
    db.prepare("UPDATE coordinator_jobs SET stage='PUBLICATION',status='PENDING' WHERE job_id=?").run(ojob.job_id);
    issueWorker(db,{worker_id:"origw",device_id:"d3",runtime_id:"r",session_id:"s",instance_id:"i3",platform:"linux",capabilities:["workflow.original-content-v1","content.publish","artifact.read","artifact.write"]},now);
    assert.equal(claimNextJob(db,"origw","original-content-v1",30000,now,orig.jobKey,1),null);
    assert.equal(claimFailureReason(db,"origw","original-content-v1",orig.jobKey,undefined,1,now),"CONTENT_PUBLICATION_NOT_CLAIMABLE:PUBLICATION");
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
