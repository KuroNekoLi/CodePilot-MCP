import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { AUTONOMOUS_STAGE, openAutonomousRuntime, type AutonomousAuthority, type AutonomousConfig } from "./autonomous-runtime.js";
import { commandDigest, dayWindow, taipeiBusinessDate, type Decision } from "./schedule-policy.js";
import { type SchedulerRoot } from "./scheduler-store.js";
import { claimNextJob, createJobs, executeSchedulerControl, getJob, issueWorker, openCoordinatorDatabase, registerWorkflow } from "./store.js";

const scope = {environment:"synthetic",workflowId:"synthetic-autonomous",target:{project:"demo-wake",database:"default",
  bucket:"demo-wake",ownerUid:"isolated-owner"}};
const contract = {repositoryRevision:"a".repeat(40),contractDigest:commandDigest("fixture"),schemaVersion:6,
  workerContract:"fixture-worker",publisherContract:"fixture-publisher",catalogProtocol:3 as const,qualityPolicyDigest:commandDigest("quality"),
  validatorDigest:commandDigest("validator"),kitDigest:commandDigest("kit")};
const root: SchedulerRoot = {scope,contract,epoch:"autonomous-fixture"};
const time = dayWindow("2026-12-11").dueMs;
const config: AutonomousConfig = {owner:"owner",workerRuntime:"approved-runtime",wakeEnabled:true,executionEnabled:true,
  dailyBudget:{calls:6,tokens:96,currencyMinor:0}};
const authority = (requestId = "operator"): AutonomousAuthority => ({
  actor:{principal:"owner",role:"OWNER",requestId,contract,grantActive:true,
    flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:false},
    resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
    materialLookup:{checked:true,existingVideoIds:[]}},
  modelUsage:{fiveHourRemaining:90,weeklyRemaining:90},
  provider:{id:"synthetic",capability:"AUTONOMOUS_SYNTHETIC"},
});
const worker = (id: string, capabilities = ["autonomous.synthetic"]) => ({worker_id:id,device_id:id,runtime_id:"approved-runtime",
  session_id:id,instance_id:id,platform:"linux",capabilities});
const get = <T>(d:Decision<T>): T => { assert.equal(d.ok,true,JSON.stringify(d)); return d.value; };
const deny = <T>(d:Decision<T>,reason:string) => assert.deepEqual(d,{ok:false,reason});
const source = (i:number, at=time) => ({videoId:"v"+String(i).padStart(10,"0"),channelId:"fixture-channel",
  publishedAtMs:at-1,precision:"ACTUAL",provenanceVerified:true,playback:"VOD"} as const);

function fixture(now=time, opts=config, minute=480) {
  const dir = mkdtempSync(join(tmpdir(),"autonomous-runtime-"));
  const path = join(dir,"scope.db");
  const db = openCoordinatorDatabase(path,{...root,initialize:true});
  registerWorkflow(db,{workflow_id:scope.workflowId,version:"1",stages:[{id:AUTONOMOUS_STAGE,required_capabilities:["autonomous.synthetic"]}]},now);
  issueWorker(db,worker("worker"),now);
  get(executeSchedulerControl(db,authority("create").actor,{type:"CREATE_SCHEDULE",policy:{scheduleId:"daily",scope,revision:1,
    status:"DRAFT",startMinute:minute,targetCount:2,allowedChannelIds:["fixture-channel"],physicalDayCap:5}},now));
  get(executeSchedulerControl(db,authority("activate").actor,{type:"CONTROL_SCHEDULE",scheduleId:"daily",expectedRevision:1,action:"ACTIVATE"},now));
  const runtime = openAutonomousRuntime(db,opts,true);
  return {path,db,runtime,close:()=>{if(db.open)db.close();rmSync(dir,{recursive:true,force:true});}};
}
const armWake = (f:ReturnType<typeof fixture>,now=time) => {
  assert.equal(get(f.runtime.arm(authority(),"daily",now)),"ARMED");
  const id = get(f.runtime.tick(authority(),now));
  assert.match(id,/^wake-/);
  return id;
};
async function kill(child: ChildProcess) {
  if (child.exitCode!==null||child.signalCode!==null) return;
  const exited = once(child,"exit",{signal:AbortSignal.timeout(5_000)});
  child.kill("SIGKILL");
  await exited;
}

if (process.send) {
  const [path,mode,raw] = process.argv.slice(2);
  const db = openCoordinatorDatabase(path!,root);
  const runtime = openAutonomousRuntime(db,config);
  if (mode==="before") db.exec("BEGIN IMMEDIATE");
  const result = runtime.tick(authority(),Number(raw));
  process.send(result);
  setTimeout(()=>db.close(),15_000);
} else {
  test("default-off runtime and immutable component pin", () => {
    const opts = {owner:config.owner,workerRuntime:config.workerRuntime,dailyBudget:config.dailyBudget};
    const f = fixture(time,opts);
    try {
      deny(f.runtime.arm(authority(),"daily",time),"WAKE_DISABLED");
      deny(f.runtime.tick(authority(),time),"WAKE_DISABLED");
      deny(f.runtime.reserve(authority(),"none","worker",time),"AUTONOMOUS_EXECUTION_DISABLED");
      assert.throws(()=>openAutonomousRuntime(f.db,config),/CONTRACT_MISMATCH/);
      assert.equal(f.db.prepare("SELECT count(*) FROM scheduler_runs").pluck().get(),0);
    } finally { f.close(); }
  });

  test("Timer starts on launch and overlapping pollers advance one durable cursor", async () => {
    const now = Date.now();
    const f = fixture(now,config,0);
    const second = openCoordinatorDatabase(f.path,root);
    const reloaded = openAutonomousRuntime(second,config);
    let pollingError: unknown;
    let stop = () => {};
    try {
      get(f.runtime.arm(authority(),"daily",now));
      stop = f.runtime.start(()=>authority(),e=>{pollingError=e;},100);
      for(let tries=0;tries<30 && !f.db.prepare("SELECT 1 FROM scheduler_runs").get();tries++) await delay(30);
      stop();
      assert.equal(pollingError,undefined);
      assert.equal(get(reloaded.tick(authority(),Date.now())),"NO_DUE_TICK");
      assert.equal(second.prepare("SELECT count(*) FROM scheduler_occurrences").pluck().get(),1);
      assert.equal(second.prepare("SELECT count(*) FROM coordinator_events WHERE event_type='AUTONOMOUS_WAKE'").pluck().get(),1);
    } finally { stop(); second.close(); f.close(); }
  });

  test("Kill before and after a wake commit recovers without a duplicate run", {timeout:20_000}, async () => {
    const f = fixture();
    let child: ChildProcess|undefined;
    try {
      get(f.runtime.arm(authority(),"daily",time));
      f.db.close();
      for (const mode of ["before","after"]) {
        child=fork(fileURLToPath(import.meta.url),[f.path,mode,String(time)],{execArgv:[]});
        const [result] = await once(child,"message",{signal:AbortSignal.timeout(8_000)});
        assert.match(get(result as Decision<string>),/^wake-/);
        await kill(child);
        assert.equal(child.signalCode,"SIGKILL");
        const reopened = openCoordinatorDatabase(f.path,root);
        try {
          assert.equal(reopened.prepare("SELECT count(*) FROM scheduler_runs").pluck().get(),mode==="before"?0:1);
          assert.equal(reopened.pragma("quick_check",{simple:true}),"ok");
          if(mode==="after") assert.equal(get(openAutonomousRuntime(reopened,config).tick(authority(),time)),"NO_DUE_TICK");
        } finally { reopened.close(); }
      }
    } finally { if(child)await kill(child); f.close(); }
  });

  test("missed days coalesce, pause and resume use CAS, and cancel fences the existing job", () => {
    const f = fixture();
    try {
      get(f.runtime.arm(authority(),"daily",time));
      const later = time+3*86400000;
      const run = get(f.runtime.tick(authority(),later));
      assert.equal(f.db.prepare("SELECT business_date FROM scheduler_runs").pluck().get(),taipeiBusinessDate(later));
      assert.equal(f.db.prepare("SELECT count(*) FROM coordinator_events WHERE event_type='AUTONOMOUS_MISFIRE'").pluck().get(),1);
      const pause = {type:"CONTROL_SCHEDULE",scheduleId:"daily",expectedRevision:2,action:"PAUSE"} as const;
      get(f.runtime.control(authority("pause"),pause,later));
      deny(f.runtime.enqueue(authority(),run,source(1,later),3,later),"AUTONOMOUS_JOB_NOT_ADMITTED");
      deny(f.runtime.control(authority("stale"),{...pause,action:"RESUME"},later),"REVISION_CONFLICT");
      get(f.runtime.control(authority("resume"),{...pause,expectedRevision:3,action:"RESUME"},later));
      issueWorker(f.db,worker("next"),later);
      const id=get(f.runtime.enqueue(authority(),run,source(2,later),3,later));
      const lease=get(f.runtime.reserve(authority(),run,"next",later));
      get(f.runtime.control(authority("cancel"),{...pause,expectedRevision:4,action:"CANCEL"},later));
      deny(f.runtime.finish(authority(),lease,later),"STALE_FENCE");
      assert.equal(getJob(f.db,id)?.status,"CANCELLED");
      assert.equal(get(f.runtime.tick(authority(),later)),"NO_DUE_TICK");
    } finally { f.close(); }
  });

  test("provider, owner, worker capability, both usage windows and manual priority gate execution", () => {
    const f = fixture();
    try {
      const run=armWake(f), auth=authority();
      for(const capability of ["MCP_TOOLS","INTERACTIVE_AGENT","AUTONOMOUS_PROVIDER"] as const)
        deny(f.runtime.enqueue({...auth,provider:{id:"synthetic",capability}},run,source(3),3,time),"AUTONOMOUS_PROVIDER_UNAVAILABLE");
      deny(f.runtime.enqueue({...auth,actor:{...auth.actor,principal:"other"}},run,source(3),3,time),"AUTONOMOUS_AUTH_DENIED");
      deny(f.runtime.enqueue({...auth,modelUsage:{fiveHourRemaining:90,weeklyRemaining:10}},run,source(3),3,time),"MODEL_STOP_LINE");
      deny(f.runtime.enqueue({...auth,modelUsage:{fiveHourRemaining:19,weeklyRemaining:90}},run,source(3),3,time),"MODEL_CONVERGENCE_ONLY");
      const id=get(f.runtime.enqueue(auth,run,source(3),3,time));
      issueWorker(f.db,worker("no-cap",["workflow."+scope.workflowId]),time);
      deny(f.runtime.reserve(auth,run,"no-cap",time),"AUTONOMOUS_WORKER_UNAVAILABLE");
      const manual = createJobs(f.db,scope.workflowId,[{job_key:"manual-wait",title:"manual"}],time).jobs[0]!;
      deny(f.runtime.reserve(auth,run,"worker",time),"AUTONOMOUS_NO_CLAIM");
      assert.equal(claimNextJob(f.db,"worker",scope.workflowId,30_000,time)?.job_id,manual.job_id);
      assert.equal(getJob(f.db,id)?.status,"PENDING");
    } finally { f.close(); }
  });

  test("expired worker lease reclaims under a new fence, consumes budget and writes one checkpoint", () => {
    const f=fixture(time,{...config,dailyBudget:{calls:2,tokens:32,currencyMinor:0}});
    try {
      const run=armWake(f), auth=authority();
      const id=get(f.runtime.enqueue(auth,run,source(4),2,time));
      const first=get(f.runtime.reserve(auth,run,"worker",time));
      const later=time+31_000;
      issueWorker(f.db,worker("recover"),later);
      deny(f.runtime.reserve(auth,run,"recover",later),"AUTONOMOUS_NO_CLAIM");
      const recovered=get(f.runtime.reserve(auth,run,"recover",later+2_001));
      assert.equal(recovered.fence,first.fence+1);
      deny(f.runtime.finish(auth,first,later+2_001),"STALE_FENCE");
      const match=get(f.runtime.finish(auth,recovered,later+2_001));
      assert.match(match,/^[a-f0-9]{64}$/);
      assert.equal(get(f.runtime.finish(auth,recovered,later+2_002)),match);
      assert.equal(getJob(f.db,id)?.status,"COMPLETED");
      const exhausted=f.runtime.reserve(auth,run,"recover",later+2_003);
      assert.equal(exhausted.ok,false);
      assert.equal(f.db.prepare("SELECT sum(max_calls) FROM autonomous_attempts").pluck().get(),2);
      assert.equal(f.db.prepare("SELECT count(*) FROM autonomous_attempts WHERE status='COMPLETED'").pluck().get(),1);
    } finally { f.close(); }
  });

  test("retry is bounded and no model effect is admitted at or after the deadline", () => {
    const f=fixture();
    try {
      const run=armWake(f), auth=authority();
      const id=get(f.runtime.enqueue(auth,run,source(5),1,time));
      const lease=get(f.runtime.reserve(auth,run,"worker",time));
      assert.equal(get(f.runtime.finish(auth,lease,time,true)),"FAILED");
      assert.equal(getJob(f.db,id)?.status,"FAILED");
      const boundary=dayWindow("2026-12-11").deadlineMs;
      issueWorker(f.db,worker("boundary"),boundary-1);
      const last=get(f.runtime.enqueue(auth,run,source(6,boundary-1),2,boundary-1));
      const inFlight=get(f.runtime.reserve(auth,run,"boundary",boundary-1));
      deny(f.runtime.finish(auth,inFlight,boundary),"AUTONOMOUS_WORK_STOPPED");
      assert.equal(getJob(f.db,last)?.checkpoint.autonomous_attempt,undefined);
      assert.equal(f.db.prepare("SELECT count(*) FROM scheduler_effects").pluck().get(),0);
      assert.equal(f.db.prepare("SELECT count(*) FROM coordinator_publications").pluck().get(),0);
    } finally { f.close(); }
  });
}
