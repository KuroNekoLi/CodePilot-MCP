import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { authority, channel, data, day, deny, fixture, get, otherChannel, owner, scope, sha, source, time } from "./bbc-skill-runtime.fixture.js";
import { BBC_SKILL_DIGEST } from "./bbc-skill-contract.js";
import { commandDigest, dayWindow, type Decision } from "./schedule-policy.js";
import { claimNextJob, createJobs, getJob, listJobArtifacts, reportCheckpoint } from "./store.js";

for(const official of [true,false]) {
  test(official?"official English passes existing sampled caption gates without ASR":"no official caption takes existing full-coverage ASR fallback",async()=>{
    const f=await fixture({official});
    try {
      const run=f.arm();
      const {jobs:[id],shortfall}=get(f.runtime.enqueue(owner(),run,[source(1)]));
      assert.equal(shortfall,1);
      assert.ok(id);
      const early=get(f.runtime.claim(owner(),run,f.a));
      assert.equal(get(await f.runtime.step(owner(),f.a,early)),"DOWNLOAD");
      assert.equal(get(await f.runtime.step(owner(),f.a,early)),"DOWNLOAD");
      await f.reopen();
      for(const stage of ["DOWNLOAD","CLASSIFICATION","TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW",
        "LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION"]){
        assert.equal(getJob(f.db,id)?.stage,stage);
        const lease=get(f.runtime.claim(owner(),run,f.b));
        get(await f.runtime.step(owner(),f.b,lease,{id:"local"}));
      }
      const job=getJob(f.db,id)!;
      assert.equal(job.status,"COMPLETED");
      assert.deepEqual(get(f.runtime.status(owner(),run)),{admitted:1,review_required:0,validated:1,target:2,shortfall:1});
      assert.equal(job.stage,"NATIVE_VALIDATION");
      assert.equal(job.checkpoint.v3_transcript_path,official?"PUBLISHER":"ASR");
      const manifestSha=String(job.checkpoint.validated_elp_artifact);
      const manifest=JSON.parse(readFileSync(join(f.blobs,manifestSha.slice(0,2),manifestSha),"utf8"));
      assert.equal(manifest.skill_digest,BBC_SKILL_DIGEST);
      assert.equal(manifest.video_id,source(1).videoId);
      assert.equal(manifest.quality_scope,"portable-kit-fixture");
      assert.equal(manifest.evidence.length>=6,true);
      for(const hash of [manifest.source_sha256,manifest.elp_kit_plan_sha256,...Object.values(manifest.hashes)] as string[])
        assert.equal(sha(readFileSync(join(f.blobs,hash.slice(0,2),hash))),hash);
      const types=listJobArtifacts(f.db,id).map(row=>data(row).artifact_type);
      assert.equal(types.includes("asr_candidate"),!official);
      assert.equal(types.includes("v3_publisher_sample"),official);
      assert.equal(f.calls(),3);
      assert.equal(f.db.prepare("SELECT COUNT(*) FROM coordinator_publications").pluck().get(),0);
      assert.equal(f.db.prepare("SELECT COUNT(*) FROM bbc_skill_intents WHERE provider IS NOT NULL").pluck().get(),3);
    } finally { f.close(); }
  });
}

test("Today-only actual provenance, conflicting sources, scope cap and cross-worker dedup use the original queue",async()=>{
  const f=await fixture({target:5});
  try{
    const run=f.arm();
    const prev=source(20,channel,dayWindow(day).startMs-1);
    const candidates=[prev,{...source(21),precision:"ESTIMATED" as const},{...source(22),provenanceVerified:false},
      source(23),source(23,otherChannel),...Array.from({length:7},(_,index)=>source(30+index,index%2?channel:otherChannel))];
    const first=get(f.runtime.enqueue(owner(),run,candidates));
    assert.equal(first.jobs.length,5);
    assert.equal(first.shortfall,0);
    assert.deepEqual(get(f.runtime.enqueue(owner("retry"),run,candidates)),{jobs:[],shortfall:0});
    assert.equal(f.db.prepare("SELECT COUNT(*) FROM coordinator_jobs").pluck().get(),5);
    assert.equal(f.db.prepare("SELECT COUNT(*) FROM coordinator_jobs WHERE job_key IN (?,?,?,?)")
      .pluck().get(...[20,21,22,23].map(i=>source(i).videoId)),0);
    deny(f.runtime.claim(owner(),run,f.limited),"BBC_SKILL_WORKER_DENIED");
    const a=get(f.runtime.claim(owner(),run,f.a));
    deny(f.runtime.claim(owner(),run,f.b),"BBC_SKILL_NO_CLAIM");
    deny(await f.runtime.step(owner(),f.b,a),"BBC_SKILL_WORKER_DENIED");
    assert.throws(()=>f.db.prepare("UPDATE bbc_skill_bindings SET contract_digest=?").run(commandDigest("drift")),/BINDING_IMMUTABLE/);
  }finally{f.close();}
});

test("worker loss, pause, manual priority, deadline and cancel preserve the original lease authority",async()=>{
  const f=await fixture();
  try{
    const run=f.arm(), [id]=get(f.runtime.enqueue(owner(),run,[source(1)])).jobs;
    const manual=createJobs(f.db,scope.workflowId,[{job_key:source(10).videoId,title:"manual"}],time).jobs[0]!;
    deny(f.runtime.claim(owner(),run,f.a),"BBC_SKILL_NO_CLAIM");
    assert.equal(claimNextJob(f.db,"first",scope.workflowId,30000,time)?.job_id,manual.job_id);
    const held=getJob(f.db,manual.job_id)!;
    reportCheckpoint(f.db,manual.job_id,{worker_id:"first",fencing_token:held.fencing_token},{stage:"DISCOVERY",status:"CANCELLED"},time);
    const first=get(f.runtime.claim(owner(),run,f.a));
    f.time(time+31000);
    deny(f.runtime.claim(owner(),run,f.b),"BBC_SKILL_NO_CLAIM");
    f.time(time+33001);
    await f.reopen();
    const next=get(f.runtime.claim(owner(),run,f.b));
    assert.equal(next.jobId,first.jobId);
    assert.equal(next.fence,first.fence+1);
    deny(await f.runtime.step(owner(),f.a,first),"BBC_SKILL_STALE_FENCE");
    const command={type:"CONTROL_SCHEDULE",scheduleId:"bbc",expectedRevision:2,action:"PAUSE"} as const;
    get(f.runtime.control(authority("pause"),command));
    deny(await f.runtime.step(owner(),f.b,next),"BBC_SKILL_RUN_STOPPED");
    get(f.runtime.control(authority("resume"),{...command,expectedRevision:3,action:"RESUME"}));
    assert.equal(get(await f.runtime.step(owner(),f.b,next)),"DOWNLOAD");
    const cutoff=dayWindow(day).deadlineMs;
    f.time(cutoff-1);
    const at=get(f.runtime.claim(owner(),run,f.b));
    f.time(cutoff);
    deny(await f.runtime.step(owner(),f.b,at),"BBC_SKILL_RUN_STOPPED");
    get(f.runtime.control(authority("cancel"),{...command,expectedRevision:4,action:"CANCEL"}));
    assert.equal(getJob(f.db,id!)?.status,"CANCELLED");
    deny(await f.runtime.step(owner(),f.b,at),"BBC_SKILL_STALE_FENCE");
    assert.equal(f.calls(),0);
  }finally{f.close();}
});

test("per-provider quotas and a durable intent prevent concurrent execution and lost-ACK reinvocation",async()=>{
  let entered!:()=>void, release!:()=>void;
  const ready=new Promise<void>(r=>{entered=r;}), hold=new Promise<void>(r=>{release=r;});
  const f=await fixture({localCalls:1,providerHook:async()=>{entered();await hold;}});
  try{
    const run=f.arm();
    get(f.runtime.enqueue(owner(),run,[source(1)]));
    for(let n=0;n<4;n++)get(await f.runtime.step(owner(),f.a,get(f.runtime.claim(owner(),run,f.a))));
    const lease=get(f.runtime.claim(owner(),run,f.a));
    deny(await f.runtime.step(owner(),f.a,lease,{id:"paid-fallback"}),"BBC_SKILL_PROVIDER_UNAVAILABLE");
    deny(await f.runtime.step(owner(),f.a,lease,{id:"windowed"}),"BBC_SKILL_USAGE_UNVERIFIED");
    deny(await f.runtime.step(owner(),f.a,lease,{id:"windowed",remaining:{"fixture-window":10}}),"BBC_SKILL_PROVIDER_STOP_LINE");
    const busy=f.runtime.step(owner(),f.a,lease,{id:"local"});
    await ready;
    deny(await f.runtime.step(owner(),f.a,lease,{id:"local"}),"BBC_SKILL_EXECUTION_IN_DOUBT");
    release();
    const next=get(await busy);
    await f.reopen();
    assert.equal(get(await f.runtime.step(owner(),f.a,lease,{id:"local"})),next);
    const nextLease=get(f.runtime.claim(owner(),run,f.b));
    deny(await f.runtime.step(owner(),f.b,nextLease,{id:"local"}),"BUDGET_EXHAUSTED");
    assert.equal(get(await f.runtime.step(owner(),f.b,nextLease,{id:"windowed",remaining:{"fixture-window":11}})),"LEARNING_CONTENT_GENERATION");
    assert.equal(f.calls(),2);
    assert.deepEqual(f.db.prepare("SELECT provider,calls FROM bbc_skill_intents WHERE calls>0 ORDER BY provider").all(),
      [{provider:"local",calls:1},{provider:"windowed",calls:1}]);
  }finally{release();f.close();}
});

test("an in-flight result after lease loss cannot settle and both admitted provider attempts stay charged",async()=>{
  let entered!:()=>void, release!:()=>void;
  const ready=new Promise<void>(r=>{entered=r;}), hold=new Promise<void>(r=>{release=r;});
  const f=await fixture({providerHook:async input=>{if(input.intent.providerId==="local"){entered();await hold;}}});
  try{
    const run=f.arm();
    const [id]=get(f.runtime.enqueue(owner(),run,[source(1)])).jobs;
    for(let n=0;n<4;n++)get(await f.runtime.step(owner(),f.a,get(f.runtime.claim(owner(),run,f.a))));
    const first=get(f.runtime.claim(owner(),run,f.a));
    const abandoned=f.runtime.step(owner(),f.a,first,{id:"local"});
    await ready;
    f.time(time+31000);
    deny(f.runtime.claim(owner(),run,f.b),"BBC_SKILL_NO_CLAIM");
    f.time(time+33001);
    const next=get(f.runtime.claim(owner(),run,f.b));
    assert.equal(next.fence,first.fence+1);
    assert.equal(get(await f.runtime.step(owner(),f.b,next,{id:"windowed",remaining:{"fixture-window":90}})),"SUBTITLE_REVIEW");
    release();
    deny(await abandoned,"BBC_SKILL_RUN_STOPPED");
    assert.equal(getJob(f.db,id!)?.stage,"SUBTITLE_REVIEW");
    assert.deepEqual(f.db.prepare("SELECT state,calls FROM bbc_skill_intents WHERE calls>0 ORDER BY fence").all(),
      [{state:"STARTED",calls:1},{state:"SETTLED",calls:1}]);
    assert.equal(listJobArtifacts(f.db,id!).filter(row=>data(row).artifact_type==="bilingual_srt_candidate").length,1);
  }finally{release();f.close();}
});

test("default-off and workflow digest drift prevent fresh work",async()=>{
  const disabled=await fixture({enabled:false});
  try {
    deny(disabled.runtime.wake.arm(authority(),"bbc",time),"WAKE_DISABLED");
    deny(disabled.runtime.enqueue(owner(),"none",[source(1)]),"BBC_SKILL_NOT_ADMITTED");
  } finally { disabled.close(); }
  const f=await fixture();
  try {
    const run=f.arm();
    f.db.prepare("UPDATE coordinator_workflows SET version='2.0.0' WHERE workflow_id=?").run(scope.workflowId);
    deny(f.runtime.enqueue(owner(),run,[source(1)]),"BBC_SKILL_NOT_ADMITTED");
    assert.equal(f.db.prepare("SELECT COUNT(*) FROM coordinator_jobs").pluck().get(),0);
  } finally { f.close(); }
});

for(const failure of ["media","learning"] as const) {
  test("quality rejection preserves the "+failure+" checkpoint without emitting a Validated Artifact",async()=>{
    const f=await fixture({missingMediaReceipt:failure==="media",invalidLearning:failure==="learning"});
    try{
      const run=f.arm(), [id]=get(f.runtime.enqueue(owner(),run,[source(1)])).jobs;
      let outcome:Decision<string>={ok:true,value:""};
      for(let i=0;i<9&&outcome.ok;i++)outcome=await f.runtime.step(owner(),f.a,get(f.runtime.claim(owner(),run,f.a)),{id:"local"});
      assert.equal(outcome.ok,false);
      assert.equal(getJob(f.db,id!)?.status,"REVIEW_REQUIRED");
      assert.equal(getJob(f.db,id!)?.stage,failure==="media"?"DOWNLOAD":"CONTENT_VALIDATION");
      assert.deepEqual(get(f.runtime.status(owner(),run)),{admitted:1,review_required:1,validated:0,target:2,shortfall:2});
      assert.ok(!listJobArtifacts(f.db,id!).some(row=>data(row).artifact_type==="validated_elp_artifact"));
    }finally{f.close();}
  });
}
