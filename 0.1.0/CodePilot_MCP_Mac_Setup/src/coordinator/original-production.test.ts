import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCoordinatorDatabase, issueWorker, ORIGINAL_PRODUCTION_CAPABILITIES,
  requestOriginalProduction, originalProductionAssignment, originalRequestStatus, claimPublication } from "./store.js";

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
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});
