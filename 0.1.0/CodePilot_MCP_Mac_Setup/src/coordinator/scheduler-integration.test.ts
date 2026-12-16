import { strict as assert } from "node:assert";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { commandDigest, dayWindow, type Decision, type PublicationBinding } from "./schedule-policy.js";
import type { RunProjection } from "./schedule-reducer.js";
import { createCoordinatorServer } from "./server.js";
import {
  applyScheduledPublisherCommand, assertWorkerLease, BBC_WORKFLOW_ID, claimNextJob, claimPublication, claimScheduledPublication,
  createJobs, createScheduledJob, executeSchedulerControl, finishPublication, getJob, openCoordinatorDatabase, prepareScheduledPublication,
} from "./store.js";
import { activation, actor, claim, create, date, fixture, nextDate, nextTime, occur, prepareArguments, ready, reserve, root,
  scheduledJob, start, startRun, time, video, type Db } from "./scheduler-store.fixture.js";

const readRun = (db: Db, id: string): RunProjection => {
  const row = db.prepare("SELECT body FROM scheduler_runs WHERE run_id=?").get(id) as {body:string};
  return JSON.parse(row.body) as RunProjection;
};
function overwriteRun(db: Db, run: RunProjection) {
  db.prepare("UPDATE scheduler_runs SET body=? WHERE run_id=?").run(JSON.stringify(run),run.runId);
}
const count = (db: Db, table: "coordinator_publications" | "scheduler_reservations" | "scheduler_debits") =>
  (db.prepare("SELECT COUNT(*) AS count FROM " + table).get() as {count:number}).count;
const publisher = (request: string) => actor(request,"publisher","PUBLISHER");
const outcome = (result: Decision<string>, value: string) => assert.deepEqual(result,{ok:true,value});
const denied = <T>(result: Decision<T>, reason: string) => assert.deepEqual(result,{ok:false,reason});
const childScript = fileURLToPath(new URL("./scheduler-store.child.js",import.meta.url));

type Message = {phase:string;result?:Decision<string | PublicationBinding>};
async function message(child: ChildProcess): Promise<Message> {
  const [data] = await once(child,"message",{signal:AbortSignal.timeout(8_000)});
  return data as Message;
}
async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child,"exit",{signal:AbortSignal.timeout(5_000)});
  child.kill("SIGKILL");
  await exited;
}

test("occurrence remains bound to the original policy after a real historical substitution and reopen", () => {
  const f = fixture();
  try {
    start(f.db);
    const original = readRun(f.db,date);
    outcome(executeSchedulerControl(f.db,actor("edit-3"),{type:"EDIT_SCHEDULE",scheduleId:"fixture",
      expectedRevision:2,startMinute:480,targetCount:3},time),"APPLIED");
    const revision = f.db.prepare("SELECT body,digest FROM scheduler_policy_revisions WHERE revision=3").get() as {body:string;digest:string};
    outcome(executeSchedulerControl(f.db,actor("edit-4"),{type:"EDIT_SCHEDULE",scheduleId:"fixture",
      expectedRevision:3,startMinute:480,targetCount:4},time),"APPLIED");
    overwriteRun(f.db,{...original,snapshot:JSON.parse(revision.body) as RunProjection["snapshot"],snapshotDigest:revision.digest});
    const reopened = openCoordinatorDatabase(f.path,root);
    try {
      denied(executeSchedulerControl(reopened,actor("occur-"+date),occur(date),time),"INVALID_PROJECTION");
      overwriteRun(reopened,original);
      outcome(executeSchedulerControl(reopened,actor("occur-"+date),occur(date),time),"REPLAY:OCCURRENCE_CREATED");
      assert.equal(readRun(reopened,date).snapshot.revision,2);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test("two Linux processes race for the fifth physical reservation in the original Coordinator writer", {timeout:20_000}, async () => {
  const f = fixture();
  const children: ChildProcess[] = [];
  try {
    start(f.db);
    for (let i=0;i<4;i++) reserve(f.db,i,date,time+i);
    const a = ready(f.db,10,date,time+5);
    const competing = scheduledJob(f.db,11,date,time+5);
    // A recovery fixture with two existing live worker fences. The normal claim path
    // admits one automated lease; this isolates contention at publication admission.
    assert.equal(f.db.prepare(`UPDATE coordinator_jobs SET status='RUNNING',lease_owner='automated-worker',
      lease_until_ms=?,fencing_token=1 WHERE job_id=? AND status='PENDING'`).run(time+30_005,competing.job_id).changes,1);
    const b = prepareArguments(f.db,competing.job_id,competing.job_key,date,1,time+5);
    const attempts = [a,b];
    for (const params of attempts) assertWorkerLease(f.db,params[0],params[1].worker_id,params[1].fencing_token,time+5);
    children.push(...attempts.map(() => fork(childScript,[f.path,"prepare"],{execArgv:[]})));
    for (const value of await Promise.all(children.map(message))) assert.equal(value.phase,"READY");
    const results = children.map(message);
    children.forEach((child,index) => child.send({args:attempts[index]}));
    const finished = await Promise.all(results);
    assert.equal(finished.filter(item => item.result?.ok).length,1);
    assert.deepEqual(finished.find(item => !item.result?.ok)?.result,{ok:false,reason:"CAPACITY_EXHAUSTED"});
    assert.equal(count(f.db,"scheduler_reservations"),5);
    assert.equal(count(f.db,"coordinator_publications"),5);
    const lost = attempts[finished.findIndex(item => !item.result?.ok)]!;
    assert.equal(getJob(f.db,lost[0])?.status,"RUNNING");
    assert.equal(getJob(f.db,lost[0])?.fencing_token,lost[1].fencing_token);
    assert.equal(f.db.pragma("quick_check",{simple:true}),"ok");
  } finally {
    await Promise.all(children.map(stopChild));
    f.close();
  }
});

test("process kill before COMMIT rolls back, and kill before ACK after COMMIT replays after reopen", {timeout:20_000}, async () => {
  const f = fixture();
  let child: ChildProcess | undefined;
  try {
    outcome(executeSchedulerControl(f.db,actor("create"),create,time),"APPLIED");
    outcome(executeSchedulerControl(f.db,actor("activate"),activation,time),"APPLIED");
    outcome(executeSchedulerControl(f.db,actor("occur-"+date),occur(date),time),"OCCURRENCE_CREATED");
    f.db.close();
    for (const mode of ["before-commit","after-commit"]) {
      child = fork(childScript,[f.path,mode],{execArgv:[]});
      assert.equal((await message(child)).phase,"READY");
      const pending = message(child);
      child.send({day:date,now:time+3});
      const boundary = await pending;
      assert.equal(boundary.phase,"KILL_READY");
      assert.deepEqual(boundary.result,{ok:true,value:"APPLIED"});
      await stopChild(child);
      assert.equal(child.signalCode,"SIGKILL");
      const db = openCoordinatorDatabase(f.path,root);
      try {
        assert.equal(db.pragma("quick_check",{simple:true}),"ok");
        const recorded = !!db.prepare("SELECT 1 FROM scheduler_commands WHERE command_key LIKE '%kill-start%'").get();
        assert.equal(recorded,mode==="after-commit");
        assert.equal(readRun(db,date).status,mode==="after-commit"?"ACTIVE":"DUE");
        assert.deepEqual(db.prepare("SELECT observed_ms FROM scheduler_metadata").get(),
          {observed_ms:mode==="after-commit"?time+3:time});
        if (mode==="after-commit") {
          const command = {type:"TRANSITION_RUN",runId:date,next:"ACTIVE"} as const;
          denied(executeSchedulerControl(db,actor("kill-start"),command,time+2),"CLOCK_REVIEW");
          outcome(executeSchedulerControl(db,actor("kill-start"),command,time+5),"REPLAY:APPLIED");
          denied(executeSchedulerControl(db,actor("kill-start"),{...command,next:"WAITING"},time+6),"REQUEST_CONFLICT");
        }
      } finally { db.close(); }
    }
  } finally {
    if (child) await stopChild(child);
    f.close();
  }
});

test("scheduled and manual creation and all claim selectors preserve ownership and manual priority", () => {
  const f = fixture();
  try {
    start(f.db);
    const auto = scheduledJob(f.db,20,date,time);
    assert.equal(claimNextJob(f.db,"manual-worker",BBC_WORKFLOW_ID,30_000,time),null);
    assert.equal(claimNextJob(f.db,"manual-worker",BBC_WORKFLOW_ID,30_000,time,auto.job_key),null);
    assert.throws(() => createJobs(f.db,BBC_WORKFLOW_ID,[{job_key:auto.job_key,title:"manual collision"}],time),/LANE_CONFLICT/);
    const manual = createJobs(f.db,BBC_WORKFLOW_ID,[{job_key:video(21),title:"manual first"}],time).jobs[0]!;
    assert.equal(claim(f.db,date,time,auto.job_key),null);
    assert.equal(claimNextJob(f.db,"manual-worker",BBC_WORKFLOW_ID,30_000,time)?.job_id,manual.job_id);
    assert.equal(createScheduledJob(f.db,{runId:date,actor:actor("manual-collision"),
      source:{videoId:manual.job_key,channelId:"channel",publishedAtMs:dayWindow(date).startMs,precision:"ACTUAL",
        provenanceVerified:true,playback:"VOD"}},{job_key:manual.job_key,title:"automatic collision"},time),null);
    assert.equal(claim(f.db,date,time,manual.job_key),null);
    const setReview = f.db.prepare("UPDATE coordinator_jobs SET status='REVIEW_REQUIRED',lease_owner=NULL,lease_until_ms=NULL WHERE job_id=?");
    setReview.run(auto.job_id);
    setReview.run(manual.job_id);
    assert.equal(claimNextJob(f.db,"manual-worker",BBC_WORKFLOW_ID,30_000,time,undefined,1,
      {jobId:auto.job_id,expectedStatus:"REVIEW_REQUIRED"}),null);
    assert.equal(claimNextJob(f.db,"automated-worker",BBC_WORKFLOW_ID,30_000,time,undefined,1,
      {jobId:manual.job_id,expectedStatus:"REVIEW_REQUIRED"},undefined,false,undefined,false,false,false,
      {runId:date,actor:actor("cross-recovery")}),null);
    assert.equal(claimNextJob(f.db,"manual-worker",BBC_WORKFLOW_ID,30_000,time,undefined,1,
      {jobId:manual.job_id,expectedStatus:"REVIEW_REQUIRED"})?.job_id,manual.job_id);
    assert.equal(claimNextJob(f.db,"automated-worker",BBC_WORKFLOW_ID,30_000,time,undefined,1,
      {jobId:auto.job_id,expectedStatus:"REVIEW_REQUIRED"},undefined,false,undefined,false,false,false,
      {runId:date,actor:actor("scheduled-recovery")})?.job_id,auto.job_id);
  } finally { f.close(); }
});

test("schema 6 uses the existing Coordinator listener and rejects legacy Worker actions on the scheduled lane", async () => {
  const f = fixture();
  const server = createCoordinatorServer({databasePath:f.path,schedulerRoot:root,artifactDirectory:f.dir,
    adminToken:crypto.randomUUID()});
  try {
    start(f.db);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const workerId = "automated-worker";
    const job = scheduledJob(f.db,25,date,time);
    // The synthetic clock must also satisfy the ordinary listener's lease comparison.
    const live = Date.now()+30_000;
    const scheduledLease = claim(f.db,date,time,job.job_key)!;
    assert.ok(scheduledLease);
    f.db.prepare("UPDATE coordinator_jobs SET lease_until_ms=? WHERE job_id=?").run(live,job.job_id);
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const request = (id: string, fence: number, slot: number) => fetch(`http://127.0.0.1:${addr.port}/api/v1/jobs/${id}`,{headers:{
      authorization:"Bearer "+f.automatedToken, "x-fencing-token":String(fence),"x-bbc-agent-slot":String(slot)}});
    const legacy = await request(job.job_id,scheduledLease.fencing_token,1);
    assert.notEqual(legacy.status,200);
    assert.match(await legacy.text(),/COORDINATOR_JOB_LANE_CONFLICT/);
    const manual = createJobs(f.db,BBC_WORKFLOW_ID,[{job_key:video(26),title:"manual HTTP fixture"}]).jobs[0]!;
    const manualLease = claimNextJob(f.db,workerId,BBC_WORKFLOW_ID,30_000,Date.now(),manual.job_key,2)!;
    assert.ok(manualLease);
    const allowed = await request(manual.job_id,manualLease.fencing_token,2);
    assert.equal(allowed.status,200,await allowed.text());
    assert.throws(() => createCoordinatorServer({databasePath:f.path,schedulerRoot:root,artifactDirectory:f.dir,
      adminToken:crypto.randomUUID(),publisherBaseUrl:"http://127.0.0.1:1"}),/SCHEDULER_SYNTHETIC_ONLY/);
  } finally {
    if (server.listening) await new Promise<void>((resolve,reject) => server.close(error=>error?reject(error):resolve()));
    f.close();
  }
});

test("cross-day UNKNOWN, stale fence, I05 minimum release and one matched debit are durable and atomic", () => {
  const f = fixture();
  try {
    start(f.db);
    const old = reserve(f.db,50,date,time);
    assert.equal(claimPublication(f.db,"legacy-publisher",time),null);
    const first = claimScheduledPublication(f.db,publisher("claim"),old.publicationId,time,1_000)!;
    assert.ok(first);
    assert.throws(() => finishPublication(f.db,{...first,job_id:"wrong"},"publisher",{},time),/LANE_CONFLICT/);
    const ids = {runId:date,publicationId:old.publicationId};
    outcome(applyScheduledPublisherCommand(f.db,publisher("dispatch"),first.execution_attempt,
      {...ids,type:"RECORD_DISPATCH",qualityVerified:true},time),"ELIGIBLE_FOR_CENTRAL_DISPATCH");
    const unknown = {...ids,type:"OBSERVE_EFFECT",state:"UNKNOWN",effectAtMs:null,evidenceDigest:null} as const;
    assert.equal(applyScheduledPublisherCommand(f.db,publisher("unknown"),first.execution_attempt,unknown,time+1).ok,true);
    const oldRun = readRun(f.db,date);
    const unknownRow = f.db.prepare("SELECT body FROM scheduler_effects WHERE publication_id=?").get(old.publicationId) as {body:string};
    startRun(f.db,nextDate,nextTime);
    const candidate = ready(f.db,51,nextDate,nextTime);
    denied(prepareScheduledPublication(f.db,...candidate),"CARRY_BARRIER");
    assert.equal(count(f.db,"scheduler_reservations"),1);

    // Import a recovery fixture whose next-day holds were accepted before the
    // older unresolved evidence was restored. Originals retain their IDs.
    overwriteRun(f.db,{...oldRun,reservations:oldRun.reservations.map(hold=>({...hold,status:"PROVEN_NO_EFFECT"}))});
    f.db.prepare("UPDATE scheduler_effects SET unresolved=0,body=? WHERE publication_id=?").run(JSON.stringify({
      ...JSON.parse(unknownRow.body),state:"PROVEN_NO_EFFECT",evidenceDigest:commandDigest("fixture-only-recovery-snapshot"),
    }),old.publicationId);
    const firstHold = prepareScheduledPublication(f.db,...candidate);
    assert.ok(firstHold.ok);
    const holds = [firstHold.value];
    for (let i=52;i<=55;i++) holds.push(reserve(f.db,i,nextDate,nextTime));
    overwriteRun(f.db,oldRun);
    f.db.prepare("UPDATE scheduler_effects SET unresolved=1,body=? WHERE publication_id=?").run(unknownRow.body,old.publicationId);
    const current = claimScheduledPublication(f.db,publisher("reclaim"),old.publicationId,nextTime)!;
    assert.equal(current.execution_attempt,first.execution_attempt+1);
    denied(applyScheduledPublisherCommand(f.db,publisher("unknown"),first.execution_attempt,unknown,nextTime),"STALE_FENCE");
    outcome(applyScheduledPublisherCommand(f.db,publisher("unknown"),current.execution_attempt,unknown,nextTime),"REPLAY:EFFECT_OBSERVED");
    const observe = {...ids,type:"OBSERVE_EFFECT",state:"VERIFIED",effectAtMs:nextTime,evidenceDigest:commandDigest("readback")} as const;
    const receipt = {...ids,type:"RECORD_RECEIPT",binding:old,qualityVerified:true,catalogMatched:true} as const;
    const release = [holds[0]!.publicationId];
    outcome(applyScheduledPublisherCommand(f.db,publisher("observe"),current.execution_attempt,observe,nextTime),"RECONCILIATION_PENDING");
    outcome(applyScheduledPublisherCommand(f.db,publisher("observe"),current.execution_attempt,observe,nextTime,release),"REPLAY:RECONCILIATION_PENDING");
    denied(applyScheduledPublisherCommand(f.db,publisher("receipt"),current.execution_attempt,receipt,nextTime),"EFFECT_NOT_VERIFIED");
    assert.equal(count(f.db,"scheduler_debits"),0);
    const settle = () => applyScheduledPublisherCommand(f.db,publisher("settle"),current.execution_attempt,observe,nextTime,release);
    assert.throws(f.db.transaction(() => {
      outcome(settle(),"EFFECT_OBSERVED");
      throw Error("FIXTURE_SETTLEMENT_ROLLBACK");
    }).immediate,/FIXTURE_SETTLEMENT_ROLLBACK/);
    assert.equal(count(f.db,"scheduler_debits"),0);
    assert.equal(readRun(f.db,nextDate).reservations.filter(hold=>hold.status==="RESERVED").length,5);
    outcome(settle(),"EFFECT_OBSERVED");
    const debit = f.db.prepare("SELECT publication_id,effect_date FROM scheduler_debits").get();
    assert.deepEqual(debit,{publication_id:old.publicationId,effect_date:nextDate});
    assert.equal(readRun(f.db,nextDate).reservations.filter(hold=>hold.status==="RESERVED").length,4);
    assert.equal(f.db.prepare("SELECT state FROM coordinator_publications WHERE publication_id=?").pluck().get(release[0]),"PERMANENT_FAILURE");
    assert.throws(() => f.db.prepare("UPDATE scheduler_debits SET effect_date=?").run(date),/SCHEDULER_IMMUTABLE_ROW/);
    assert.throws(() => f.db.prepare("INSERT INTO scheduler_debits SELECT * FROM scheduler_debits").run(),/UNIQUE constraint/);
    for (const fault of ["missing","wrong-date","wrong-proof"]) {
      assert.throws(f.db.transaction(() => {
        // Model storage damage in a disposable savepoint; normal writes are blocked by the guards above.
        f.db.exec("DROP TRIGGER scheduler_debits_no_update; DROP TRIGGER scheduler_debits_no_delete");
        if (fault==="missing") f.db.prepare("DELETE FROM scheduler_debits").run();
        else if (fault==="wrong-date") f.db.prepare("UPDATE scheduler_debits SET body=json_set(body,'$.effectDate',?)").run(date);
        else f.db.prepare("UPDATE scheduler_debits SET body=json_set(body,'$.evidenceDigest',?)").run(commandDigest("wrong"));
        denied(applyScheduledPublisherCommand(f.db,publisher("receipt"),current.execution_attempt,receipt,nextTime),
          fault==="missing"?"PHYSICAL_DEBIT_REQUIRED":"INVALID_PROJECTION");
        if (fault==="missing") {
          outcome(applyScheduledPublisherCommand(f.db,publisher("settle"),current.execution_attempt,observe,nextTime),"REPLAY:EFFECT_OBSERVED");
          assert.equal(count(f.db,"scheduler_debits"),0);
          outcome(applyScheduledPublisherCommand(f.db,publisher("repair-debit"),current.execution_attempt,observe,nextTime),"EFFECT_OBSERVED");
          assert.equal(count(f.db,"scheduler_debits"),1);
        }
        throw Error("FIXTURE_FAULT_ROLLBACK");
      }).immediate,/FIXTURE_FAULT_ROLLBACK/);
    }
    outcome(applyScheduledPublisherCommand(f.db,publisher("receipt"),current.execution_attempt,receipt,nextTime),"LATE_RECORDED");
    assert.throws(f.db.transaction(() => {
      f.db.exec("DROP TRIGGER scheduler_debits_no_delete; DELETE FROM scheduler_debits");
      denied(applyScheduledPublisherCommand(f.db,publisher("receipt"),current.execution_attempt,receipt,nextTime),"PHYSICAL_DEBIT_REQUIRED");
      denied(applyScheduledPublisherCommand(f.db,publisher("receipt-new"),current.execution_attempt,receipt,nextTime),"PHYSICAL_DEBIT_REQUIRED");
      throw Error("FIXTURE_FAULT_ROLLBACK");
    }).immediate,/FIXTURE_FAULT_ROLLBACK/);
    outcome(applyScheduledPublisherCommand(f.db,publisher("receipt"),current.execution_attempt,receipt,nextTime+1),"REPLAY:LATE_RECORDED");
    outcome(applyScheduledPublisherCommand(f.db,publisher("receipt-new"),current.execution_attempt,receipt,nextTime+1),"RECEIPT_REPLAY");
    assert.equal(count(f.db,"scheduler_debits"),1);
    assert.equal(readRun(f.db,date).late.length,1);
  } finally { f.close(); }
});
