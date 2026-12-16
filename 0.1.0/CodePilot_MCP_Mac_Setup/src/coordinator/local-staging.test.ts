import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as signBytes, randomBytes } from "node:crypto";
import { initializePrivatePublicationStaging } from "../publisher/private-publication-staging.js";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { BBC_SKILL_CAPABILITY, BBC_SKILL_CONTRACT, BBC_SKILL_DIGEST } from "./bbc-skill-contract.js";
import { day, deny, fixtureDriver, get, owner, source, time } from "./bbc-skill-runtime.fixture.js";
import { openBbcSkillRuntime, type BbcSkillConfig } from "./bbc-skill-runtime.js";
import {
  codexAccountFingerprint, codexUsageAccountFingerprint, openCodexStagingAdapter, verifyCodexUsage, codexMonitoringBudget, P415_BUDGET,
  type CodexQualificationApproval, type CodexQualificationTransport,
} from "./codex-staging-provider.js";
import { createLocalStagingCoordinator, localStagingManifest, localStagingRoot } from "./local-staging.js";
import { createP41WorkerCycle, startP41LiveWorker, verifyP41LiveGrant, P415_GRANT_DOMAIN, type P41LiveGrant } from "./p41-live-worker.js";
import { openFixturePublisherEffects } from "./publisher-effect.js";
import { commandDigest, dayWindow } from "./schedule-policy.js";
import { stagePrivateMaterial } from "./staging-private-artifact.js";
import { P41_COORDINATOR_PORT, P41_PROVIDER } from "./staging-scope.js";
import { executeSchedulerControl, getJob, issueWorker, openCoordinatorDatabase, registerWorkflow } from "./store.js";

const windowsPython=process.env.CODEPILOT_TEST_PYTHON;
if(process.platform==="win32"&&(!windowsPython||!isAbsolute(windowsPython)))throw Error("CODEPILOT_TEST_PYTHON_REQUIRED");
const account="qualification@example.invalid";
const userId="p41-user-fixture",usageAccountId="p41-usage-account-fixture";
function approval(instanceId:string,dailyCalls=3,plan:"plus"|"pro"="plus"):CodexQualificationApproval {
  return {reference:"p41-test-owner-grant",instanceId,businessDate:day,validUntilMs:dayWindow(day).deadlineMs-1,
    accountSha256:codexAccountFingerprint(account,userId,null),usageAccountSha256:codexUsageAccountFingerprint(usageAccountId),
    plan,model:"fixture-staging-model",limitId:"codex",dailyCalls,tokensPerAttempt:6000,headroomPercent:0};
}
const sample=(now:number,five=60,week=60,email=account,plan:"plus"|"pro"="plus")=>{
  const window=(windowDurationMins:number,remaining:number)=>({windowDurationMins,usedPercent:100-remaining,
    resetsAt:Math.floor((now+windowDurationMins*15_000)/1000)});
  return {observedAtMs:now,account:{userId,account:{type:"chatgpt",email,planType:plan}},limits:{accountId:usageAccountId,
    ordinaryUsageAllowed:true,rateLimitsByLimitId:{codex:{
    limitId:"codex",planType:plan,primary:plan==="pro"?window(10_080,week):window(300,five),
    secondary:plan==="pro"?null:window(10_080,week),credits:{hasCredits:false,unlimited:false,balance:"0"},
  }}}};
};

async function setup(calls=3,plan:"plus"|"pro"="plus",tokens=75,nativeValidate?:BbcSkillConfig["nativeValidate"],approvedShort=false,shortNativeProfile=false) {
  const scratch=mkdtempSync(join(tmpdir(),"codepilot-p41-test-")),id="p41-local-"+randomBytes(6).toString("hex");
  const directory=join(scratch,id);
  mkdirSync(directory,{mode:0o700});
  const manifest=localStagingManifest(id),root=localStagingRoot(id);
  mkdirSync(join(directory,manifest.artifacts),{mode:0o700});
  initializePrivatePublicationStaging(join(directory,manifest.privateStaging),windowsPython);
  const {server,listen}=createLocalStagingCoordinator(manifest,directory,randomBytes(32).toString("base64url"));
  const database=join(directory,manifest.database);
  let db=openCoordinatorDatabase(database,root),now=time-1000,completedCalls=0,runFault=false,five=60,week=60,stale=false;
  const tokenTargetExpected=approvedShort?P415_BUDGET.perAttempt:6000;
  const baseApproval=approval(id,calls,plan);
  const approved=approvedShort?{...baseApproval,tokensPerAttempt:P415_BUDGET.perAttempt,
    approvedBudget:{reference:P415_BUDGET.reference,tokensPerVideo:P415_BUDGET.perVideo}}:baseApproval;
  const transport:CodexQualificationTransport={
    kind:"qualification-double",
    async readUsage(){assert.equal(db.inTransaction,false);return sample(stale?now-16_000:now,five,week,account,plan);},
    async run({intentId,prompt,model,tokenTarget,deadlineMs}) {
      assert.equal(db.inTransaction,false);
      assert.equal(db.prepare("SELECT state FROM bbc_skill_intents WHERE intent_digest=?").pluck().get(intentId),"STARTED");
      assert.deepEqual(db.prepare("SELECT provider,calls,tokens,currency FROM bbc_skill_intents WHERE intent_digest=?").get(intentId),
        {provider:P41_PROVIDER,calls:1,tokens:tokenTargetExpected,currency:0});
      assert.match(prompt,/candidate content only/);
      assert.equal(tokenTarget,tokenTargetExpected);
      assert.ok(deadlineMs>now);
      completedCalls++;
      if(runFault)throw Error("BBC_CODEX_TIMEOUT");
      return {model,inputTokens:tokens-25,outputTokens:25,cachedInputTokens:Math.max(0,tokens-40),text:"bounded candidate"};
    },
  };
  const stages=fixtureDriver(true,{});
  const driver:typeof stages=async input=>{
    const result=await stages(input);
    return shortNativeProfile&&input.intent.stage==="CLASSIFICATION"?
      {...result,checkpoint:{...result.checkpoint,p415_transcript_route:"PUBLISHER"}}:result;
  };
  const adapter=openCodexStagingAdapter(approved,transport,async(input,text)=>{
    assert.equal(text,"bounded candidate");
    return driver(input);
  },()=>now);
  const config:BbcSkillConfig={owner:manifest.scope.target.ownerUid,workerRuntime:manifest.workerRuntime,enabled:true,stagingOnly:true,
    artifactDirectory:join(directory,manifest.artifacts),providers:[{id:P41_PROVIDER,capability:"CHATGPT_CODEPILOT",daily:adapter.qualification!.daily}],
    adapters:[adapter],nativeFixture:driver,clock:()=>now,...(nativeValidate?{nativeValidate}:{}),
    ...(windowsPython?{nativePython:{executable:windowsPython,environment:process.env}}:{}),
    ...(shortNativeProfile?{shortNativeProfile:true,checkLiveGrant:()=>{}}:{})};
  const actor={...owner(),principal:config.owner,contract:root.contract};
  const request={id:P41_PROVIDER};
  try {
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,time-1000);
    const worker=(id:string,platform:"win32"|"linux")=>issueWorker(db,{worker_id:id,device_id:id,instance_id:id,session_id:id,platform,
      runtime_id:config.workerRuntime,capabilities:["bbc.pipeline",BBC_SKILL_CAPABILITY]},time-1000).token;
    const workerToken=worker("p41-test-worker","win32"),badToken=worker("wrong-platform","linux");
    let runtime=await openBbcSkillRuntime(db,config,true);
    get(executeSchedulerControl(db,{...actor,requestId:"create-p41"},
      {type:"CREATE_SCHEDULE",policy:{scheduleId:"p41",scope:root.scope,revision:1,status:"DRAFT",
        startMinute:480,targetCount:1,physicalDayCap:5,allowedChannelIds:[source(1).channelId]}},now));
    get(executeSchedulerControl(db,{...actor,requestId:"arm-p41"},
      {type:"CONTROL_SCHEDULE",scheduleId:"p41",expectedRevision:1,action:"ACTIVATE"},now));
    get(runtime.wake.arm({actor,modelUsage:{fiveHourRemaining:60,weeklyRemaining:60},
      provider:{id:P41_PROVIDER,capability:"AUTONOMOUS_PROVIDER"}},"p41",now));
    async function wakeOne() {
      now=time;
      const run=get(await runtime.stagingTick(actor));
      assert.equal(get(await runtime.stagingTick(actor)),"NO_DUE_TICK");
      assert.equal(db.prepare("SELECT count(*) FROM scheduler_occurrences").pluck().get(),1);
      const {jobs}=get(runtime.enqueue(actor,run,[source(1),source(2)]));
      assert.equal(jobs.length,1);
      return {run,job:jobs[0]!};
    }
    return {get db(){return db;},get runtime(){return runtime;},directory,manifest,config,adapter,server,listen,actor,workerToken,badToken,
      request,wakeOne,clock:()=>now,calls:()=>completedCalls,fail:()=>{runFault=true;},setTime:(value:number)=>{now=value;},
      usage:(a:number,b:number,old=false)=>{five=a;week=b;stale=old;},
      async reopen(){db.close();db=openCoordinatorDatabase(database,root);runtime=await openBbcSkillRuntime(db,config);},
      async close(){
        db.close();
        if(server.listening){server.close();await once(server,"close");}
        else await new Promise<void>(resolveClose=>server.close(()=>resolveClose()));
        rmSync(scratch,{recursive:true,force:true});
      }};
  } catch(error) {
    db.close();server.close();rmSync(scratch,{recursive:true,force:true});throw error;
  }
}

test("P4.1 pinned ChatGPT account, exact buckets, verified reset times and both 10% stop lines",async()=>{
  const grant=approval("p41-local-123456789abc");
  assert.deepEqual(verifyCodexUsage(sample(time),grant,time).weekly,{status:"APPLICABLE",remaining:60,resetsAtMs:time+10_080*15_000});
  assert.throws(()=>verifyCodexUsage(sample(time,60,60,"other@example.invalid"),grant,time),/ACCOUNT_MISMATCH/);
  assert.throws(()=>verifyCodexUsage(sample(time-15_001),grant,time),/USAGE_STALE/);
  const correct=sample(time);
  assert.throws(()=>verifyCodexUsage({...correct,limits:{...correct.limits,ordinaryUsageAllowed:null}},grant,time),/USAGE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage({...correct,limits:{...correct.limits,accountId:"wrong"}},grant,time),/ACCOUNT_MISMATCH/);
  assert.throws(()=>verifyCodexUsage({...correct,limits:{accountId:usageAccountId,ordinaryUsageAllowed:true,
    rateLimits:{limitId:"codex",credits:correct.limits.rateLimitsByLimitId.codex.credits}}},grant,time),/USAGE_UNVERIFIED/);
  const h=await setup();
  try {
    assert.equal(get(await h.runtime.stagingTick(h.actor)),"NO_DUE_TICK");
    h.setTime(time);
    for(const [a,b] of [[10,70],[70,10],[9,70],[70,9]] as const) {
      h.usage(a,b);
      deny(await h.runtime.stagingTick(h.actor),"BBC_CODEX_STOP_LINE");
    }
    h.usage(60,60,true);
    deny(await h.runtime.stagingTick(h.actor),"BBC_CODEX_USAGE_STALE");
    assert.equal(h.db.prepare("SELECT count(*) FROM scheduler_occurrences").pluck().get(),0);
    assert.equal(h.calls(),0);
  } finally {await h.close();}
});

test("P4.1 local Coordinator loopback, isolated scope and real-official capability stays fail-closed",async()=>{
  const h=await setup();
  try {
    assert.throws(()=>createLocalStagingCoordinator({...h.manifest,endpoint:"https://other.example.invalid"} as never,
      h.directory,randomBytes(32).toString("base64url")),/STAGING_SCOPE_MISMATCH/);
    h.listen();
    await once(h.server,"listening");
    const health=await fetch(`http://127.0.0.1:${P41_COORDINATOR_PORT}/readyz`);
    assert.equal(health.status,200);
    assert.match(JSON.stringify(h.server.address()),/127\.0\.0\.1/);
    assert.equal((await fetch(`http://127.0.0.1:${P41_COORDINATOR_PORT}/api/v1/publisher/claim`,{method:"POST"})).status,401);
    assert.throws(()=>openFixturePublisherEffects(h.db,{enabled:true,authority:"synthetic-sequenced-v1",clock:()=>time,
      targetDir:join(h.directory,h.manifest.privateStaging),artifactDir:join(h.directory,h.manifest.artifacts),
      owner:{name:"owner",token:"o".repeat(43)},writer:{name:"writer",token:"w".repeat(43)},reader:{name:"reader",token:"r".repeat(43)}}),
      /PUBLISHER_ATOMIC_AUTHORITY_UNSUPPORTED/);
    const official=openCodexStagingAdapter(approval(h.manifest.instanceId),{
      kind:"official-account-only",async readUsage(){assert.fail("No unapproved account probe");},
      async run(){assert.fail("No unqualified model request");},
    },async()=>{assert.fail("No model output");},()=>time);
    await assert.rejects(official.admit!(),/BBC_CODEX_INCLUDED_ONLY_UNPROVEN/);
  } finally {await h.close();}
});

test("P4.1 one 08:00 occurrence, Windows enrollment, durable checkpoint recovery and private validated bytes",async()=>{
  const h=await setup();
  try {
    const {run,job}=await h.wakeOne();
    deny(h.runtime.claim(h.actor,run,h.badToken),"BBC_SKILL_WORKER_DENIED");
    const first=get(h.runtime.claim(h.actor,run,h.workerToken));
    assert.equal(get(await h.runtime.step(h.actor,h.workerToken,first,h.request)),"DOWNLOAD");
    await h.reopen();
    assert.equal(get(await h.runtime.step(h.actor,h.workerToken,first,h.request)),"DOWNLOAD");
    for(let i=0;i<8;i++) {
      const lease=get(h.runtime.claim(h.actor,run,h.workerToken));
      get(await h.runtime.step(h.actor,h.workerToken,lease,h.request));
    }
    assert.equal(getJob(h.db,job)?.status,"COMPLETED");
    assert.equal(h.calls(),3);
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_events WHERE event_type='BBC_CODEX_ATTEMPT_COMPLETED'").pluck().get(),3);
    assert.match(BBC_SKILL_DIGEST,/^[a-f0-9]{64}$/);
    const privateReceipt=await stagePrivateMaterial(h.db,h.directory,h.actor,job,windowsPython);
    assert.equal(privateReceipt.receipt.objects.length,5);
    assert.ok(privateReceipt.receipt.objects.every(item=>item.generation===1&&item.sizeBytes>0));
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_publications").pluck().get(),0);
    assert.equal(h.db.prepare("SELECT count(*) FROM scheduler_debits").pluck().get(),0);
    await h.reopen();
    assert.deepEqual(await stagePrivateMaterial(h.db,h.directory,h.actor,job,windowsPython),privateReceipt);
    console.log(JSON.stringify({kind:"p41-qualification",occurrences:1,modelAttempts:h.calls(),skillDigest:BBC_SKILL_DIGEST,
      privateObjects:privateReceipt.receipt.objects.map(({role,sha256,sizeBytes})=>({role,sha256,sizeBytes})),receipt:privateReceipt.receiptDigest}));
  } finally {await h.close();}
});

for(const mode of ["budget","timeout"] as const) {
  test(`P4.1 ${mode} keeps a durable metered attempt with no fallback or duplicate model call`,async()=>{
    const h=await setup(1);
    try {
      const {run,job}=await h.wakeOne();
      if(mode==="timeout")h.fail();
      for(let i=0;i<4;i++)get(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request));
      const lease=get(h.runtime.claim(h.actor,run,h.workerToken));
      const result=await h.runtime.step(h.actor,h.workerToken,lease,h.request);
      if(mode==="timeout") {
        deny(result,"BBC_CODEX_TIMEOUT");
        assert.deepEqual(h.db.prepare("SELECT state,tokens FROM bbc_skill_intents WHERE provider=?").get(P41_PROVIDER),
          {state:"STARTED",tokens:6000});
      } else {
        get(result);
        deny(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request),"BUDGET_EXHAUSTED");
      }
      await h.reopen();
      h.setTime(time+33_001);
      deny(h.runtime.claim(h.actor,run,h.workerToken),"BBC_SKILL_NO_CLAIM");
      h.setTime(time+45_001);
      const resumed=get(h.runtime.claim(h.actor,run,h.workerToken));
      assert.equal(resumed.jobId,job);
      deny(await h.runtime.step(h.actor,h.workerToken,resumed,h.request),
        mode==="timeout"?"BBC_SKILL_EXECUTION_IN_DOUBT":"BUDGET_EXHAUSTED");
      assert.equal(h.calls(),1);
      assert.equal(h.db.prepare("SELECT SUM(calls) FROM bbc_skill_intents WHERE provider=?").pluck().get(P41_PROVIDER),1);
    } finally {await h.close();}
  });
}

test("P4.1.1 confirmed Pro uses weekly quota, while plan drift, missing windows and paid routes fail closed",async()=>{
  const id="p41-local-123456789abc";
  const approved=approval(id,3,"pro");
  const pro=sample(time,0,20,account,"pro");
  const bucket=pro.limits.rateLimitsByLimitId.codex;
  const replace=(changes:Partial<Omit<typeof bucket,"primary"|"credits">> & {primary?:typeof bucket.primary|null;credits?:typeof bucket.credits|null})=>({...pro,limits:{...pro.limits,rateLimitsByLimitId:{codex:{...bucket,...changes}}}});
  assert.equal(verifyCodexUsage(pro,approved,time).fiveHour.status,"NOT_APPLICABLE");
  assert.throws(()=>verifyCodexUsage(pro,approval(id),time),/PLAN_CHANGED/);
  assert.throws(()=>verifyCodexUsage(replace({primary:null}),approved,time),/USAGE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage(replace({credits:{...bucket.credits,balance:"1"}}),approved,time),/PAID_ROUTE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage(replace({credits:{...bucket.credits,unlimited:true}}),approved,time),/PAID_ROUTE_UNVERIFIED/);
  assert.throws(()=>verifyCodexUsage(replace({credits:null}),approved,time),/PAID_ROUTE_UNVERIFIED/);
  const plus=sample(time);
  const plusBucket={...plus.limits.rateLimitsByLimitId.codex,primary:null};
  assert.throws(()=>verifyCodexUsage({...plus,limits:{...plus.limits,rateLimitsByLimitId:{codex:plusBucket}}},approval(id),time),/USAGE_UNVERIFIED/);
});

test("P4.1.1 first wake needs 20% and a metered token excess stops new work through reopen",async()=>{
  const h=await setup(3,"pro",6025);
  try {
    h.setTime(time);
    h.usage(0,19);
    deny(await h.runtime.stagingTick(h.actor),"BBC_CODEX_INITIAL_HEADROOM");
    h.usage(0,20);
    const {run}=await h.wakeOne();
    for(let i=0;i<5;i++)get(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request));
    assert.equal(h.db.prepare("SELECT tokens FROM bbc_skill_intents WHERE provider=?").pluck().get(P41_PROVIDER),6025);
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_events WHERE event_type='BBC_CODEX_TOKENS_OBSERVED'").pluck().get(),1);
    await h.reopen();
    deny(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request),"BBC_CODEX_TOKEN_TARGET_REACHED");
    assert.equal(h.calls(),1);
  } finally {await h.close();}
});

test("P4.1.4 default-off worker refuses unsigned, out-of-scope and unapproved-budget activation",async()=>{
  const h=await setup();
  try{
    const {privateKey,publicKey}=generateKeyPairSync("ed25519");
    const publicKeyPem=publicKey.export({format:"pem",type:"spki"}).toString();
    const key={candidateCommit:"a".repeat(40),publicKeyPem,publicKeySha256:createHash("sha256").update(publicKeyPem).digest("hex"),
      runtimeManifestSha256:"7".repeat(64),runtimeVerifierSha256:"a".repeat(64)};
    assert.equal(await startP41LiveWorker(h.manifest,h.directory,()=>assert.fail("worker must stay off")),undefined);
    const base=approval(h.manifest.instanceId);
    const spending={
      ownerApprovedSingleVideo:true,accountSha256:base.accountSha256,usageAccountSha256:base.usageAccountSha256,
      approvalReference:base.reference,zeroCredits:true,autoReloadDisabled:true,paidResetDisabled:true,settingsFixedUntilMs:base.validUntilMs,
    } as const;
    const qualified:CodexQualificationApproval={...base,tokensPerAttempt:P415_BUDGET.perAttempt,
      approvedBudget:{reference:P415_BUDGET.reference,tokensPerVideo:P415_BUDGET.perVideo},
      ownerBinding:{schema:"workspace-route-v2",profileSha256:"3".repeat(64),scope:{kind:"personal"}},liveAuthorization:spending};
    const body:P41LiveGrant={instanceId:h.manifest.instanceId,ownerPrincipal:h.actor.principal,scheduleId:"p41",businessDate:day,
      notBeforeMs:time,expiresAtMs:base.validUntilMs,nativeReceiptSha256:"1".repeat(64),driverSha256:"2".repeat(64),
      candidateCommit:key.candidateCommit,cliSha256:"4".repeat(64),nodeSha256:"8".repeat(64),skillDigest:BBC_SKILL_DIGEST,kitDigest:BBC_SKILL_CONTRACT.kitManifestSha256,
      qualityDriverSha256:"5".repeat(64),downloadDriverSha256:"6".repeat(64),runtimeManifestSha256:"7".repeat(64),
      nativeFiles:{},codexPinSha256:"3".repeat(64),approval:qualified};
    const sign=(body:P41LiveGrant)=>({body,signature:signBytes(null,Buffer.from(P415_GRANT_DOMAIN+commandDigest(body)),privateKey).toString("hex")});
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,body,time),/OWNER_GRANT_REQUIRED/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign({...body,ownerPrincipal:"other"}),time),/OWNER_GRANT_REQUIRED/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign({...body,approval:base}),time),/BUDGET_NOT_APPROVED/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign(body),body.expiresAtMs),/OWNER_GRANT_REQUIRED/);
    assert.equal(verifyP41LiveGrant(h.manifest,key,sign(body),time).scheduleId,"p41");
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,{...sign(body),body:{...body,driverSha256:"9".repeat(64)}},time),/OWNER_GRANT_REQUIRED/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign({...body,candidateCommit:"b".repeat(40)}),time),/ACTIVATION_PIN_MISMATCH/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,{...key,publicKeySha256:"0".repeat(64)},sign(body),time),/OWNER_GRANT_REQUIRED/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign({...body,skillDigest:"0".repeat(64)}),time),/ACTIVATION_PIN_MISMATCH/);
    assert.deepEqual(codexMonitoringBudget(qualified),{perAttempt:24_000,perVideo:72_000});
    assert.throws(()=>codexMonitoringBudget({...qualified,tokensPerAttempt:24_001}),/APPROVAL_INVALID/);
    assert.throws(()=>codexMonitoringBudget({...qualified,approvedBudget:{reference:P415_BUDGET.reference,tokensPerVideo:72_001}}),/APPROVAL_INVALID/);
    assert.throws(()=>verifyP41LiveGrant(h.manifest,key,sign({...body,approval:{...qualified,tokensPerAttempt:6000,
      approvedBudget:{reference:"p414-fixture-budget",tokensPerVideo:18_000}}}),time),/BUDGET_NOT_APPROVED/);
  }finally{await h.close();}
});

test("P4.1.4 Worker cycle wakes once, resumes on reopen and stages native-validated custody",async()=>{
  const hash=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
  let validated=0,discoveries=0;
  const h=await setup(3,"plus",75,(srt,learning)=>{
    validated++;
    return {status:"PASSED",engine:"ELP Dart VM",subtitle_sha256:hash(srt),learning_content_sha256:hash(learning),report:{fixture:true}};
  });
  try{
    let granted=true;
    function cycle(){
      return createP41WorkerCycle({db:h.db,runtime:h.runtime,directory:h.directory,actor:h.actor,scheduleId:"p41",clock:h.clock,windowsPython,
        workerCredential:h.workerToken,discover:async()=>{discoveries++;return [source(1),source(2)];},
        checkGrant:()=>{if(!granted)throw Error("BBC_STAGING_OWNER_GRANT_CHANGED");}});
    }
    const start=cycle();
    assert.equal(await start(),"NO_DUE_TICK");
    h.setTime(time);
    const first=start();
    assert.equal(await start(),"IN_PROGRESS");
    assert.equal(await first,"CHECKPOINTED");
    await h.reopen();
    const recover=cycle();
    granted=false;
    await assert.rejects(recover(),/OWNER_GRANT_CHANGED/);
    granted=true;
    for(let index=0;index<7;index++)assert.equal(await recover(),"CHECKPOINTED");
    assert.equal(await recover(),"PRIVATE_STAGED");
    assert.equal(h.calls(),3);
    assert.equal(validated,1);
    assert.equal(discoveries,1);
    assert.equal(h.db.prepare("SELECT count(*) FROM scheduler_occurrences").pluck().get(),1);
    assert.equal(h.db.prepare("SELECT count(*) FROM scheduler_debits").pluck().get(),0);
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_publications").pluck().get(),0);
    const payload=h.db.prepare("SELECT payload_json FROM coordinator_quality_receipts WHERE receipt_type='native_validation'").pluck().get() as string;
    assert.equal(JSON.parse(payload).validation_scope,"windows-dart-vm");
  }finally{await h.close();}
});

test("P4.1.5 approved short-film budget reserves 24k, settles raw tokens including cache and stops excess across reopen",async()=>{
  const h=await setup(3,"plus",24_001,undefined,true);
  try {
    const {run}=await h.wakeOne();
    for(let i=0;i<5;i++)get(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request));
    assert.equal(h.calls(),1);
    assert.equal(h.db.prepare("SELECT tokens FROM bbc_skill_intents WHERE provider=?").pluck().get(P41_PROVIDER),24_001);
    await h.reopen();
    deny(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request),"BBC_CODEX_TOKEN_TARGET_REACHED");
    assert.equal(h.calls(),1);
  } finally {await h.close();}
});
test("P4.1.5 approved short-film budget supports three raw-token reservations at the approved target",async()=>{
  const h=await setup(3,"plus",24_000,undefined,true);
  try {
    const {run,job}=await h.wakeOne();
    for(let i=0;i<9;i++)get(await h.runtime.step(h.actor,h.workerToken,get(h.runtime.claim(h.actor,run,h.workerToken)),h.request));
    assert.equal(h.calls(),3);
    assert.equal(h.db.prepare("SELECT SUM(tokens) FROM bbc_skill_intents WHERE provider=?").pluck().get(P41_PROVIDER),72_000);
    assert.equal(getJob(h.db,job)?.status,"COMPLETED");
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_publications").pluck().get(),0);
  } finally {await h.close();}
});

test("P415 short native cycle meters transcription, subtitle review and learning across reopen",async()=>{
  const hash=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
  const native=(srt:string,learning:string)=>({status:"PASSED",engine:"ELP Dart VM",
    subtitle_sha256:hash(srt),learning_content_sha256:hash(learning),report:{fixture:true}});
  const h=await setup(3,"plus",23_850,native,true,true);
  try{
    function cycle(){
      return createP41WorkerCycle({db:h.db,runtime:h.runtime,directory:h.directory,actor:h.actor,scheduleId:"p41",clock:h.clock,windowsPython,
        workerCredential:h.workerToken,discover:async()=>[source(1)],checkGrant:()=>{}});
    }
    h.setTime(time);
    const first=cycle();
    for(let i=0;i<4;i++)assert.equal(await first(),"CHECKPOINTED");
    assert.equal(h.calls(),1);
    await h.reopen();
    const resume=cycle();
    for(let i=0;i<4;i++)assert.equal(await resume(),"CHECKPOINTED");
    assert.equal(await resume(),"PRIVATE_STAGED");
    assert.equal(h.calls(),3);
    assert.deepEqual(h.db.prepare("SELECT stage, tokens FROM bbc_skill_intents WHERE provider=? ORDER BY fence").all(P41_PROVIDER),[
      {stage:"TRANSCRIPTION",tokens:23850},{stage:"SUBTITLE_REVIEW",tokens:23850},{stage:"LEARNING_CONTENT_GENERATION",tokens:23850}
    ]);
    assert.equal(h.db.prepare("SELECT count(*) FROM coordinator_publications").pluck().get(),0);
  }finally{await h.close();}
});
