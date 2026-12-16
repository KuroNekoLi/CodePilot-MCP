import test from "node:test";
import { resolveOriginalDraft } from "./original-catalog.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCoordinatorDatabase, issueWorker, ORIGINAL_PRODUCTION_CAPABILITIES,
  requestOriginalProduction, originalProductionAssignment, originalRequestStatus, claimPublication, claimNextJob, startOriginalText } from "./store.js";

test("on-demand requests require a scoped requester and Linux worker, deduplicate and remain private",()=>{
  const dir=mkdtempSync(join(tmpdir(),"original-production-test-"));
  const db=openCoordinatorDatabase(join(dir,"db.sqlite"));
  const identity=(id:string,platform:"linux"|"win32",capabilities:string[])=>({
    worker_id:id,device_id:id,runtime_id:id,session_id:id,instance_id:id,platform,capabilities
  });
  try{
    issueWorker(db,identity("requester","win32",["content.request"]));
    issueWorker(db,identity("other","win32",["bbc.pipeline"]));
    issueWorker(db,identity("linux-original","linux",[...ORIGINAL_PRODUCTION_CAPABILITIES]));
    const policy={enabled:true,workerId:"linux-original",ownerId:"owner-123"};
    const input={title:"The water cycle",level:"A1" as const};
    assert.throws(()=>requestOriginalProduction(db,"other","r1",input,policy),/FORBIDDEN/);
    assert.throws(()=>requestOriginalProduction(db,"requester","r1",input,{...policy,workerId:"other"}),/WORKER_REQUIRED/);
    assert.throws(()=>requestOriginalProduction(db,"requester","r1",input,{...policy,enabled:false}),/DISABLED/);
    const first=requestOriginalProduction(db,"requester","r1",input,policy);
    assert.equal(claimPublication(db,"publisher",Date.now(),120000,undefined,
      "content_"+ "a".repeat(64),"linux-original"),null);
    assert.equal(first.created,true);
    const again=requestOriginalProduction(db,"requester","r1",input,policy);
    const duplicate=requestOriginalProduction(db,"requester","r2",{...input,title:"the  water cycle"},policy);
    assert.equal(again.job.job_id,first.job.job_id);
    assert.equal(duplicate.job.job_id,first.job.job_id);
    assert.equal(duplicate.created,false);
    assert.throws(()=>requestOriginalProduction(db,"requester","r1",{...input,level:"A2"},policy),/CONFLICT/);
    assert.equal(originalProductionAssignment(db,"linux-original",first.job.job_key)?.job_id,first.job.job_id);
    assert.equal(originalProductionAssignment(db,"other",first.job.job_key),undefined);
    assert.equal(originalRequestStatus(db,"requester","r1").job_id,first.job.job_id);
    assert.throws(()=>originalRequestStatus(db,"other","r1"),/NOT_FOUND/);
    assert.equal(first.job.checkpoint.content_identity && (first.job.checkpoint.content_identity as {access:{ownerId:string}}).access.ownerId,"owner-123");
    const custom=requestOriginalProduction(db,"requester","custom",{title:"How plants grow",level:"A2"},policy);
    assert.equal(custom.created,true);
    assert.equal(custom.job.checkpoint.original_draft,undefined);
    const lease=claimNextJob(db,"linux-original","original-content-v1",300000,Date.now(),custom.job.job_key)!;
    const ownership={worker_id:"linux-original",fencing_token:lease.fencing_token};
    assert.throws(()=>startOriginalText(db,custom.job.job_id,ownership,0),/BUDGET_NOT_CONFIGURED/);
    assert.throws(()=>startOriginalText(db,custom.job.job_id,ownership,100000000),/BUDGET_EXHAUSTED/);
    assert.equal(startOriginalText(db,custom.job.job_id,ownership,100).granted,true);
    assert.throws(()=>startOriginalText(db,custom.job.job_id,ownership,100),/RECONCILE_REQUIRED/);

  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test("dynamic Gemini draft validates grounded facts and source-anchored learning words",()=>{
  const draft={category:"Science",
    sources:[{url:"https://example.org/plants",publisher:"Synthetic test",retrievedAt:"2026-12-16T00:00:00Z",evidence:"Plants need water and light."}],
    facts:[{id:"f",text:"Plants need water and light.",sourceUrls:["https://example.org/plants"]}],
    turns:[{speaker:"Alex",text:"Plants need water.",factIds:["f"],zhTw:"植物需要水。"},
      {speaker:"Maya",text:"They need light too.",factIds:["f"],zhTw:"它們也需要光。"}],
    vocabulary:[{word:"water",meaning:"水",explanation:"植物需要水。",partOfSpeech:"noun",exampleEnglish:"Plants need water.",exampleZhTw:"植物需要水。"}],
    reviewNotes:"Synthetic fixture only, not actual provider evidence."};
  const lesson=resolveOriginalDraft("How plants grow","A2",draft);
  assert.equal(lesson.script.level,"A2");
  assert.equal(lesson.review.reviewer,"gemini-grounded-self-review-v1");
  assert.equal(lesson.translations.length,2);
  assert.throws(()=>resolveOriginalDraft("How plants grow","A2",{...draft,vocabulary:[{...draft.vocabulary[0],word:"unrelated"}]}),/ORIGINAL_VOCABULARY_SOURCE_MISMATCH/);
  assert.throws(()=>resolveOriginalDraft("How plants grow","A2",undefined),/ORIGINAL_DRAFT_REQUIRED/);
});
