/** Offline Coordinator harness. Media tools are genuine; model responses and discovery are fixtures. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BBC_COORDINATOR_WORKFLOW } from "../dist/coordinator/bbc-client.js";
import { BBC_SKILL_CAPABILITY } from "../dist/coordinator/bbc-skill-contract.js";
import { openBbcSkillRuntime } from "../dist/coordinator/bbc-skill-runtime.js";
import { codexAccountFingerprint,codexUsageAccountFingerprint,openCodexStagingAdapter,P415_BUDGET } from "../dist/coordinator/codex-staging-provider.js";
import { createLocalStagingCoordinator,localStagingManifest,localStagingRoot } from "../dist/coordinator/local-staging.js";
import { createP41WorkerCycle } from "../dist/coordinator/p41-live-worker.js";
import { dayWindow,taipeiBusinessDate } from "../dist/coordinator/schedule-policy.js";
import { completedBbcSkillEvidence,executeSchedulerControl,getJob,issueWorker,openCoordinatorDatabase,registerWorkflow } from "../dist/coordinator/store.js";
import { stagePrivateMaterial } from "../dist/coordinator/staging-private-artifact.js";
import { openStagingWorkerChannel } from "../dist/coordinator/staging-worker-channel.js";
import { workerCredential as enrolledCredential } from "../dist/coordinator/staging-worker-boundary.js";
import { readQualificationSpec,startQualifiedTask,stopQualifiedTask,taskAction,taskState } from "./p417-qualify-principal.mjs";
import { P41_PROVIDER } from "../dist/coordinator/staging-scope.js";
import { validateNativeArtifacts } from "../dist/workflows/bbc-bootstrap.js";
import { initializePrivatePublicationStaging,openPrivatePublicationStaging } from "../dist/publisher/private-publication-staging.js";

export async function verifyCoordinatorNative(localDriver,source,route,stageRoot,env,answer,fixture,checkPrivateCandidate){
  const profile=process.env.CODEPILOT_P417_QUALIFICATION?await readQualificationSpec(process.env.CODEPILOT_P417_QUALIFICATION):undefined;
  const instance=profile?.spec.instanceId??"p41-local-"+randomBytes(6).toString("hex");
  const dir=join(stageRoot,instance),manifest=localStagingManifest(instance),root=localStagingRoot(instance);
  await mkdir(dir);
  const vaultDir=join(dir,manifest.privateStaging);
  initializePrivatePublicationStaging(vaultDir,env.PYTHON_PATH);
  const {server}=createLocalStagingCoordinator(manifest,dir,randomBytes(32).toString("base64url"));
  const listening=once(server,"listening");
  server.listen(profile?18741:0,"127.0.0.1");
  await listening;
  const database=join(dir,manifest.database);
  let db=openCoordinatorDatabase(database,root);
  let channel;
  let firstWorker,reopenedWorker;
  const driver={
    discover:signal=>channel?channel.call("discover",null,signal):localDriver.discover(signal),
    execute:input=>channel?channel.stage("native",input):localDriver.execute(input),
    modelInput:input=>channel?channel.stage("prompt",input):localDriver.modelInput(input),
    validateCandidate:(input,text)=>channel?channel.stage("candidate",input,text):localDriver.validateCandidate(input,text),
  };
  try{
  const date=taipeiBusinessDate(Date.now()),window=dayWindow(date);
  const now=Math.min(window.deadlineMs-120_000,Math.max(Date.now(),window.dueMs+1000));
  const clock=()=>now,owner=manifest.scope.target.ownerUid;
  const actor={principal:owner,role:"OWNER",grantActive:true,requestId:"p416-native-offline",contract:root.contract,
    flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:false},
    resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
    materialLookup:{checked:true,existingVideoIds:[]}};
  const account="p416-offline@example.invalid",userId="p416-offline-owner",usageAccountId="p416-offline-usage";
  const approval={reference:"p41-p416-offline-fixture",instanceId:instance,businessDate:date,validUntilMs:window.deadlineMs-1,
    accountSha256:codexAccountFingerprint(account,userId,null),usageAccountSha256:codexUsageAccountFingerprint(usageAccountId),
    plan:"plus",model:"p416-offline-only",limitId:"codex",dailyCalls:3,tokensPerAttempt:P415_BUDGET.perAttempt,headroomPercent:0,
    approvedBudget:{reference:P415_BUDGET.reference,tokensPerVideo:P415_BUDGET.perVideo}};
  let response;
  const modelStages=[],bucket=duration=>({windowDurationMins:duration,usedPercent:40,
    resetsAt:Math.floor((now+duration*15000)/1000)});
  const transport={kind:"qualification-double",async readUsage(){
    assert.equal(db.inTransaction,false);
    return {observedAtMs:now,account:{userId,account:{type:"chatgpt",email:account,planType:"plus"}},
      limits:{accountId:usageAccountId,ordinaryUsageAllowed:true,rateLimitsByLimitId:{codex:{limitId:"codex",planType:"plus",
        primary:bucket(300),secondary:bucket(10080),credits:{hasCredits:false,unlimited:false,balance:"0"}}}}};
  },async run({intentId,model,tokenTarget}){
    assert.equal(db.inTransaction,false);
    assert.equal(db.prepare("SELECT state FROM bbc_skill_intents WHERE intent_digest=?").pluck().get(intentId),"STARTED");
    assert.equal(tokenTarget,24000);
    assert.ok(response);
    const text=JSON.stringify(response);
    response=undefined;
    return {model,text,inputTokens:14800,cachedInputTokens:12000,outputTokens:400};
  }};
  const adapter=openCodexStagingAdapter(approval,transport,(input,text)=>driver.validateCandidate(input,text),clock,async input=>{
    const prompt=await driver.modelInput(input);
    modelStages.push(input.intent.stage);
    response=await answer(input,prompt);
    return prompt;
  });
  let dart;
  const config={owner,workerRuntime:manifest.workerRuntime,stagingOnly:true,enabled:true,clock,
    artifactDirectory:join(dir,manifest.artifacts),providers:[{id:P41_PROVIDER,capability:"CHATGPT_CODEPILOT",daily:adapter.qualification.daily}],
    adapters:[adapter],nativeFixture:input=>driver.execute(input),shortNativeProfile:true,checkLiveGrant:()=>{},
    nativeScratch:env.BBC_STAGE_SCRATCH,nativePython:{executable:env.PYTHON_PATH,environment:env},
    nativeValidate:(subtitle,learning)=>(dart=validateNativeArtifacts(env,subtitle,learning))};
  const get=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,now-1000);
    const worker=profile?.spec.workerId??"p416-fixture";
    const workerCredential=issueWorker(db,{worker_id:worker,device_id:"p416-fixture",runtime_id:manifest.workerRuntime,
      session_id:"p416-fixture",instance_id:"p416-fixture",platform:"win32",capabilities:["bbc.pipeline",BBC_SKILL_CAPABILITY]},now-1000,profile?enrolledCredential(profile.binding):undefined).token;
    if(profile){
      channel=await openStagingWorkerChannel(instance,workerCredential,profile.binding.workerSid);
      firstWorker=await startQualifiedTask(channel,profile.binding.manifestPath);
      assert.equal(await channel.call("fixture",fixture,AbortSignal.timeout(5000)),true);
    }
    let runtime=await openBbcSkillRuntime(db,config,true);
    get(executeSchedulerControl(db,{...actor,requestId:"p416-create"},{type:"CREATE_SCHEDULE",policy:{
      scheduleId:"p416",scope:root.scope,revision:1,status:"DRAFT",startMinute:480,targetCount:1,physicalDayCap:5,
      allowedChannelIds:[source.channelId]}},now-1000));
    get(executeSchedulerControl(db,{...actor,requestId:"p416-activate"},
      {type:"CONTROL_SCHEDULE",scheduleId:"p416",expectedRevision:1,action:"ACTIVATE"},now-1000));
    get(runtime.wake.arm({actor,modelUsage:{fiveHourRemaining:60,weeklyRemaining:60},
      provider:{id:P41_PROVIDER,capability:"AUTONOMOUS_PROVIDER"}},"p416",now-1000));
    const cycle=()=>createP41WorkerCycle({db,runtime,directory:dir,actor,scheduleId:"p416",clock,
      workerCredential,discover:signal=>driver.discover(signal),checkGrant:()=>{},windowsPython:env.PYTHON_PATH});
    let run=cycle();
    for(let i=0;i<4;i++)assert.equal(await run(),"CHECKPOINTED","pre-reopen cycle "+i);
    const jobId=db.prepare("SELECT job_id FROM bbc_skill_bindings").pluck().get();
    assert.equal(getJob(db,jobId).checkpoint.v3_transcript_path,route);
    assert.deepEqual(modelStages,["TRANSCRIPTION"]);
    if(channel)await stopQualifiedTask(channel,true);
    db.close();
    db=openCoordinatorDatabase(database,root);
    runtime=await openBbcSkillRuntime(db,config);
    if(channel){
      reopenedWorker=await startQualifiedTask(channel,profile.binding.manifestPath);
      assert.notEqual(reopenedWorker.pid,firstWorker.pid);
      assert.equal(await channel.call("fixture",fixture,AbortSignal.timeout(5000)),true);
    }
    run=cycle();
    for(let i=0;i<4;i++)assert.equal(await run(),"CHECKPOINTED","post-reopen cycle "+i);
    assert.equal(await run(),"PRIVATE_STAGED");
    assert.deepEqual(modelStages,["TRANSCRIPTION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"]);
    const job=getJob(db,jobId),hashes=job.checkpoint.hashes;
    assert.equal(job.status,"COMPLETED");
    assert.equal(hashes.subtitle,dart.subtitle_sha256);
    assert.equal(hashes.learning_content,dart.learning_content_sha256);
    const privateResult=await stagePrivateMaterial(db,dir,actor,jobId,env.PYTHON_PATH);
    const vault=openPrivatePublicationStaging(vaultDir,8*1024*1024,env.PYTHON_PATH);
    assert.deepEqual(JSON.parse(vault.read(privateResult.key)),privateResult.receipt);
    for(const object of privateResult.receipt.objects)
      assert.equal(createHash("sha256").update(vault.read(object.key)).digest("hex"),object.sha256);
    const candidateCheck=checkPrivateCandidate && await checkPrivateCandidate({
      privateResult,vault,sourceEpoch:instance,jobId,videoId:source.videoId,
      quality:completedBbcSkillEvidence(db,jobId,privateResult.receipt.manifestSha),
      publisherContract:root.contract.publisherContract,
    });
    for(const table of ["coordinator_publications","scheduler_debits"])
      assert.equal(db.prepare("SELECT count(*) FROM "+table).pluck().get(),0);
    const calls=db.prepare("SELECT stage,tokens FROM bbc_skill_intents WHERE provider=? ORDER BY fence").all(P41_PROVIDER);
    assert.equal(calls.length,3);
    assert.ok(calls.every(call=>call.tokens===15200));
    if(channel){await stopQualifiedTask(channel,false);channel=undefined;}
    return {jobId,modelStages,calls,reopened:true,...(candidateCheck?{candidateCheck}:{}),...(firstWorker?{workerSid:firstWorker.sid,workerPid:firstWorker.pid,reopenedWorkerPid:reopenedWorker.pid}:{}),privateReceiptSha256:privateResult.key,privateObjects:privateResult.receipt.objects,
      validationHashes:hashes,publicationCount:0,debitCount:0};
  }catch(error){
    console.error("P416 native Coordinator",error);
    throw error;
  }finally{
    if(channel){await channel.close();if(taskState()==="Running")taskAction("/End");}
    db.close();
    await new Promise(resolve=>server.close(()=>resolve()));
  }
}
