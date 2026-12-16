import { minimumApplicable, STOP_REMAINING, type ProviderUsageWindows } from "./codex-usage-policy.js";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { admittedModelProvider, type ExecutionCapability } from "./autonomous-provider.js";
import { isP41Scope, P41_PROVIDER } from "./staging-scope.js";
import {
  accept, budgetAdmission, commandDigest, count, dayWindow, DEFAULT_FLAGS, identifier, instant, reject,
  runtimeAdmission, scheduledFlagsAllow, taipeiBusinessDate, type Budget, type Decision, type SourceEvidence,
} from "./schedule-policy.js";
import type { SchedulePolicy } from "./schedule-reducer.js";
import { observeSchedulerClock, schedulerFlags, schedulerRoot, type SchedulerActor } from "./scheduler-store.js";
import {
  assertWorkerLease, BBC_WORKFLOW_ID, claimNextJob, createScheduledJob, executeSchedulerControl, getJob, reportCheckpoint, schedulerWorkRun,
} from "./store.js";

const DAY_MS = 86_400_000;
const WORKER_FRESH_MS = 120_000;
const LEASE_MS = 30_000;
export const AUTONOMOUS_STAGE = "AUTONOMOUS_MODEL";
const CAPABILITY = "autonomous.synthetic";
const EMPTY_BUDGET = {calls:0,tokens:0,currencyMinor:0};
export interface AutonomousConfig {
  readonly owner: string;
  readonly workerRuntime: string;
  readonly wakeEnabled?: boolean;
  readonly executionEnabled?: boolean;
  readonly bbcWakeOnly?: boolean;
  readonly dailyBudget: Budget;
}
export interface AutonomousAuthority {
  readonly actor: SchedulerActor;
  readonly modelUsage: { readonly fiveHourRemaining: number; readonly weeklyRemaining: number } | { readonly windows: ProviderUsageWindows };
  readonly provider: { readonly id: string; readonly capability: ExecutionCapability };
}
type Control = Extract<Parameters<typeof executeSchedulerControl>[2], {type:"CONTROL_SCHEDULE"|"EDIT_SCHEDULE"}>;
type Timer = {schedule_id:string; next_day:string|null; next_due_ms:number|null};
type RuntimeLease = {readonly jobId:string; readonly runId:string; readonly workerId:string; readonly fence:number; readonly attempt:number};
type Attempt = {worker_id:string; status:"RESERVED"|"COMPLETED"|"RETRYABLE"|"FAILED"; result_digest:string|null};

/** An explicitly installed synthetic extension on the existing Schema 6 Coordinator connection. */
export function openAutonomousRuntime(db: Database.Database, config: AutonomousConfig, initialize = false) {
  const scopeRoot = schedulerRoot(db);
  const staging=!!scopeRoot&&isP41Scope(scopeRoot.scope,scopeRoot.epoch);
  if (!scopeRoot || (scopeRoot.scope.environment !== "synthetic" && !(staging&&config.bbcWakeOnly)) ||
      !identifier(config.owner) || !identifier(config.workerRuntime) ||
      ![config.dailyBudget.calls,config.dailyBudget.tokens,config.dailyBudget.currencyMinor].every(count))
    throw Error("AUTONOMOUS_RUNTIME_CONTRACT_INVALID");
  const root = scopeRoot;
  const settings = structuredClone(config);
  if (settings.bbcWakeOnly && (root.scope.workflowId !== BBC_WORKFLOW_ID || settings.executionEnabled))
    throw Error("AUTONOMOUS_WORKFLOW_REQUIRED");
  const pin = commandDigest([1,root.epoch,settings.owner,settings.workerRuntime,
    settings.wakeEnabled===true,settings.executionEnabled===true,settings.dailyBudget,
    ...(settings.bbcWakeOnly ? ["bbc-wake"] : [])]);
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='autonomous_runtime_meta'").get()) {
      if (!initialize) throw Error("AUTONOMOUS_INITIALIZATION_REQUIRED");
      db.exec(`CREATE TABLE autonomous_runtime_meta(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), contract TEXT NOT NULL CHECK(length(contract)=64)
        ) STRICT;
        CREATE TABLE autonomous_timers(
          schedule_id TEXT PRIMARY KEY REFERENCES scheduler_policies, next_day TEXT, next_due_ms INTEGER,
          CHECK((next_day IS NULL)=(next_due_ms IS NULL))
        ) STRICT;
        CREATE TABLE autonomous_attempts(
          job_id TEXT NOT NULL REFERENCES coordinator_jobs, fence INTEGER NOT NULL CHECK(fence>0),
          worker_id TEXT NOT NULL REFERENCES coordinator_workers, charged_day TEXT NOT NULL,
          max_calls INTEGER NOT NULL CHECK(max_calls>=0), max_tokens INTEGER NOT NULL CHECK(max_tokens>=0),
          max_currency INTEGER NOT NULL CHECK(max_currency>=0),
          status TEXT NOT NULL CHECK(status IN ('RESERVED','COMPLETED','RETRYABLE','FAILED')),
          result_digest TEXT, PRIMARY KEY(job_id,fence)
        ) STRICT;
        CREATE INDEX autonomous_attempts_budget ON autonomous_attempts(charged_day);`);
      db.prepare("INSERT INTO autonomous_runtime_meta VALUES(1,?)").run(pin);
    }
    if (db.prepare("SELECT contract FROM autonomous_runtime_meta WHERE singleton=1").pluck().get() !== pin)
      throw Error("AUTONOMOUS_RUNTIME_CONTRACT_MISMATCH");
    const definition = db.prepare("SELECT stages_json FROM coordinator_workflows WHERE workflow_id=?")
      .pluck().get(root.scope.workflowId);
    if (typeof definition !== "string") throw Error("AUTONOMOUS_WORKFLOW_REQUIRED");
    const stages = JSON.parse(definition) as {id:string; required_capabilities?:string[]}[];
    const last = stages.at(-1);
    if (!settings.bbcWakeOnly && (last?.id !== AUTONOMOUS_STAGE || !last.required_capabilities?.includes(CAPABILITY)))
      throw Error("AUTONOMOUS_WORKFLOW_REQUIRED");
  }).immediate();

  function audit(action: string, result: string, now: number, details: Record<string,unknown> = {}): void {
    db.prepare(`INSERT INTO coordinator_events(event_id,workflow_id,job_id,worker_id,event_type,payload_json,occurred_at_ms)
      VALUES(?,?,NULL,NULL,?,?,?)`).run(randomUUID(),root.scope.workflowId,
      "AUTONOMOUS_"+action,JSON.stringify({result,...details}),now);
  }

  function transact<T>(action: string, auth: AutonomousAuthority, now: number, run: () => Decision<T>,
    details: Record<string,unknown> = {}): Decision<T> {
    return db.transaction(() => {
      if (!instant(now)) return reject("CLOCK_REVIEW");
      let result: Decision<T>;
      if (!observeSchedulerClock(db,now)) result = reject("CLOCK_REVIEW");
      else if (auth.actor.principal !== settings.owner || auth.actor.role !== "OWNER" || auth.actor.grantActive !== true ||
          !runtimeAdmission(root.contract,auth.actor.contract,true).ok) result = reject("AUTONOMOUS_AUTH_DENIED");
      else result = run();
      if (!(action==="TICK" && result.ok && result.value==="NO_DUE_TICK"))
        audit(action,result.ok ? "ACCEPTED" : result.reason,now,details);
      return result;
    }).immediate();
  }

  function remaining(auth: AutonomousAuthority): Decision<number> {
    if ("windows" in auth.modelUsage) {
      const lowest=minimumApplicable(auth.modelUsage.windows);
      if(lowest===undefined) return reject("MODEL_USAGE_UNVERIFIED");
      return lowest<=STOP_REMAINING ? reject("MODEL_STOP_LINE") : accept(lowest);
    }
    const {fiveHourRemaining,weeklyRemaining} = auth.modelUsage;
    if (![fiveHourRemaining,weeklyRemaining].every(value=>Number.isFinite(value) && value>=0 && value<=100))
      return reject("MODEL_USAGE_UNVERIFIED");
    const lowest = Math.min(fiveHourRemaining,weeklyRemaining);
    return lowest <= 10 ? reject("MODEL_STOP_LINE") : accept(lowest);
  }
  const policy = (scheduleId: string) => {
    const row = db.prepare("SELECT body FROM scheduler_policies WHERE schedule_id=?").pluck().get(scheduleId);
    return typeof row === "string" ? JSON.parse(row) as SchedulePolicy : undefined;
  };
  const timerFor = (scheduleId: string) => db.prepare("SELECT * FROM autonomous_timers WHERE schedule_id=?").get(scheduleId) as Timer|undefined;
  const setTimer = (scheduleId: string, day: string|null, due: number|null) =>
    db.prepare("INSERT INTO autonomous_timers VALUES(?,?,?) ON CONFLICT(schedule_id) DO UPDATE SET next_day=excluded.next_day,next_due_ms=excluded.next_due_ms")
      .run(scheduleId,day,due);

  function fenceTasks(scheduleId: string, now: number, expiredBefore?: string) {
    return db.prepare(`UPDATE coordinator_jobs SET status='CANCELLED',lease_owner=NULL,lease_until_ms=NULL,
      fencing_token=fencing_token+1,updated_at_ms=? WHERE lane='SCHEDULED' AND stage=? AND
      status IN ('PENDING','RETRYABLE','RUNNING') AND job_id IN (
        SELECT j.job_id FROM scheduler_run_jobs j JOIN scheduler_occurrences o USING(run_id)
        WHERE o.schedule_id=? AND (? IS NULL OR o.business_date<?))`)
      .run(now,AUTONOMOUS_STAGE,scheduleId,expiredBefore??null,expiredBefore??null).changes;
  }

  function arm(auth: AutonomousAuthority, scheduleId: string, now = Date.now()): Decision<string> {
    return transact("ARM",auth,now,() => {
      if (!settings.wakeEnabled || !scheduledFlagsAllow(schedulerFlags(auth.actor),"OCCURRENCE")) return reject("WAKE_DISABLED");
      const schedule = policy(scheduleId);
      if (schedule?.status !== "ACTIVE") return reject("SCHEDULE_NOT_ACTIVE");
      if (timerFor(scheduleId)) return accept("ALREADY_ARMED");
      const day = taipeiBusinessDate(now);
      setTimer(scheduleId,day,dayWindow(day,schedule.startMinute).dueMs);
      return accept("ARMED");
    },{scheduleId});
  }

  function tick(auth: AutonomousAuthority, now = Date.now()): Decision<string> {
    return transact("TICK",auth,now,() => {
      if (!settings.wakeEnabled || !scheduledFlagsAllow(schedulerFlags(auth.actor),"OCCURRENCE")) return reject("WAKE_DISABLED");
      if(staging&&(auth.provider.id!==P41_PROVIDER||auth.provider.capability!=="AUTONOMOUS_PROVIDER"))
        return reject("AUTONOMOUS_PROVIDER_UNAVAILABLE");
      const metered = remaining(auth);
      if (!metered.ok) return metered;
      const pending = db.prepare(`SELECT t.* FROM autonomous_timers t JOIN scheduler_policies p USING(schedule_id)
         WHERE t.next_day IS NOT NULL AND p.status='ACTIVE' LIMIT 1`).get() as Timer|undefined;
      if (!pending?.next_day) return accept("NO_DUE_TICK");
      const today = taipeiBusinessDate(now);
      if (pending.next_day > today) return accept("NO_DUE_TICK");
      const schedule = policy(pending.schedule_id)!;
      if(staging&&(schedule.targetCount!==1||schedule.startMinute!==480)) return reject("STAGING_SCHEDULE_INVALID");
      const window = dayWindow(today,schedule.startMinute);
      const expired = db.prepare(`SELECT r.run_id FROM scheduler_runs r JOIN scheduler_occurrences o USING(run_id)
         WHERE o.schedule_id=? AND r.business_date<? AND r.status IN ('DUE','ACTIVE','WAITING')`)
        .all(schedule.scheduleId,today) as {run_id:string}[];
      if (expired.length) {
        const jobs = fenceTasks(schedule.scheduleId,now,today);
        for (const run of expired) {
          const closed = executeSchedulerControl(db,{...auth.actor,requestId:"expire-"+commandDigest(run.run_id)},
            {type:"CLOSE_RUN",runId:run.run_id,reason:"DEADLINE"},now);
          audit("EXPIRE",closed.ok?closed.value:closed.reason,now,{runId:run.run_id});
        }
        if (jobs) audit("EXPIRE_JOB","FENCED",now,{scheduleId:schedule.scheduleId,jobs});
      }
      if (pending.next_day < today) {
        audit("MISFIRE","MISSED_RANGE",now,{scheduleId:schedule.scheduleId,from:pending.next_day,until:today});
        setTimer(schedule.scheduleId,today,window.dueMs);
      }
      if (now < window.dueMs) return accept("NO_DUE_TICK");
      const key = commandDigest([schedule.scheduleId,today]);
      const runId = "wake-"+key.slice(0,40);
      const woke = executeSchedulerControl(db,{...auth.actor,requestId:"wake-"+key},
        {type:"OCCUR",scheduleId:schedule.scheduleId,businessDate:today,runId},now);
      if (!woke.ok) return woke;
      const run = db.prepare(`SELECT r.run_id,r.status FROM scheduler_occurrences o JOIN scheduler_runs r USING(run_id)
        WHERE o.schedule_id=? AND o.business_date=?`).get(schedule.scheduleId,today) as {run_id:string;status:string}|undefined;
      if (!run) throw Error("AUTONOMOUS_OCCURRENCE_MISSING");
      if (run.status === "DUE") {
        const started = executeSchedulerControl(db,{...auth.actor,requestId:"start-"+key},
          {type:"TRANSITION_RUN",runId:run.run_id,next:"ACTIVE"},now);
        if (!started.ok) return started;
      }
      if (!instant(window.deadlineMs)) setTimer(schedule.scheduleId,null,null);
      else {
        const next = taipeiBusinessDate(window.deadlineMs);
        setTimer(schedule.scheduleId,next,dayWindow(next,schedule.startMinute).dueMs);
      }
      audit("WAKE",woke.value,now,{scheduleId:schedule.scheduleId,day:today,runId:run.run_id});
      return accept(run.run_id);
    });
  }

  function control(auth: AutonomousAuthority, command: Control, now = Date.now()): Decision<string> {
    return transact("CONTROL",auth,now,() => {
      const result = executeSchedulerControl(db,auth.actor,command,now);
      if (!result.ok) return result;
      const timer = timerFor(command.scheduleId);
      const current = policy(command.scheduleId);
      if (current?.status === "CANCELLED") {
        if (timer) setTimer(command.scheduleId,null,null);
        const jobs = fenceTasks(command.scheduleId,now);
        audit("CANCEL_JOB","FENCED",now,{scheduleId:command.scheduleId,jobs});
      } else if (timer?.next_day && current && command.type === "EDIT_SCHEDULE") {
        setTimer(command.scheduleId,timer.next_day,dayWindow(timer.next_day,current.startMinute).dueMs);
      }
      return result;
    },{scheduleId:command.scheduleId});
  }

  function modelAdmission(auth: AutonomousAuthority, fresh: boolean) {
    if (!settings.executionEnabled || !scheduledFlagsAllow(auth.actor.flags ?? DEFAULT_FLAGS,"EXECUTION"))
      return reject("AUTONOMOUS_EXECUTION_DISABLED");
    const usage = remaining(auth);
    if (!usage.ok) return usage;
    if (fresh && usage.value <= 20) return reject("MODEL_CONVERGENCE_ONLY");
    const provider = admittedModelProvider(auth.provider.id,auth.provider.capability);
    return provider ? accept(provider) : reject("AUTONOMOUS_PROVIDER_UNAVAILABLE");
  }

  function enqueue(auth: AutonomousAuthority, runId: string, source: SourceEvidence, maxAttempts = 3,
    now = Date.now()): Decision<string> {
    return transact("ENQUEUE",auth,now,() => {
      const admitted = modelAdmission(auth,true);
      if (!admitted.ok) return admitted;
      if (!count(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) return reject("AUTONOMOUS_RETRY_LIMIT_INVALID");
      const job = createScheduledJob(db,{actor:auth.actor,runId,source},{
        job_key:source.videoId,title:source.videoId,stage:AUTONOMOUS_STAGE,max_attempts:maxAttempts,
      },now);
      return job?.stage === AUTONOMOUS_STAGE ? accept(job.job_id) : reject("AUTONOMOUS_JOB_NOT_ADMITTED");
    },{runId});
  }

  function workerIsAvailable(workerId: string, now: number): boolean {
    const worker = db.prepare(`SELECT last_seen_ms,capabilities_json FROM coordinator_workers
      WHERE worker_id=? AND platform='linux' AND runtime_id=? AND revoked_at_ms IS NULL`)
      .get(workerId,settings.workerRuntime) as {last_seen_ms:number;capabilities_json:string}|undefined;
    return !!worker && worker.last_seen_ms <= now && now-worker.last_seen_ms <= WORKER_FRESH_MS &&
      (JSON.parse(worker.capabilities_json) as string[]).includes(CAPABILITY);
  }

  function reserve(auth: AutonomousAuthority, runId: string, workerId: string, now = Date.now()): Decision<RuntimeLease> {
    return transact("CLAIM",auth,now,() => {
      const admitted = modelAdmission(auth,true);
      if (!admitted.ok) return admitted;
      if (!workerIsAvailable(workerId,now)) return reject("AUTONOMOUS_WORKER_UNAVAILABLE");
      const day = taipeiBusinessDate(now);
      const spent = db.prepare(`SELECT COALESCE(SUM(max_calls),0) AS calls, COALESCE(SUM(max_tokens),0) AS tokens,
        COALESCE(SUM(max_currency),0) AS currencyMinor FROM autonomous_attempts WHERE charged_day=?`).get(day) as Budget;
      const budget = budgetAdmission(settings.dailyBudget,spent,EMPTY_BUDGET,admitted.value.maximum);
      if (!budget.ok) return budget;
      const job = claimNextJob(db,workerId,root.scope.workflowId,LEASE_MS,now,undefined,1,undefined,undefined,
        false,[AUTONOMOUS_STAGE],false,false,false,{actor:auth.actor,runId});
      if (!job) return reject("AUTONOMOUS_NO_CLAIM");
      const {calls,tokens,currencyMinor} = admitted.value.maximum;
      db.prepare("INSERT INTO autonomous_attempts VALUES(?,?,?,?,?,?,?,'RESERVED',NULL)")
        .run(job.job_id,job.fencing_token,workerId,day,calls,tokens,currencyMinor);
      return accept({jobId:job.job_id,runId,workerId,fence:job.fencing_token,attempt:job.attempt});
    },{runId,workerId});
  }

  function finish(auth: AutonomousAuthority, lease: RuntimeLease, now = Date.now(), transientFailure = false): Decision<string> {
    return transact("CHECKPOINT",auth,now,() => {
      const relation = db.prepare("SELECT run_id FROM scheduler_run_jobs WHERE job_id=?").pluck().get(lease.jobId);
      const prior = db.prepare("SELECT worker_id,status,result_digest FROM autonomous_attempts WHERE job_id=? AND fence=?")
        .get(lease.jobId,lease.fence) as Attempt|undefined;
      const job = getJob(db,lease.jobId);
      if (!prior || !job || relation !== lease.runId || prior.worker_id !== lease.workerId || job.fencing_token !== lease.fence ||
          lease.attempt !== job.attempt || job.stage !== AUTONOMOUS_STAGE || job.lane !== "SCHEDULED") return reject("STALE_FENCE");
      if (prior.status !== "RESERVED") return accept(prior.status === "COMPLETED" ? prior.result_digest! : prior.status);
      const admitted = modelAdmission(auth,false);
      if (!admitted.ok) return admitted;
      if (!workerIsAvailable(lease.workerId,now)) return reject("AUTONOMOUS_WORKER_UNAVAILABLE");
      const fence = {worker_id:lease.workerId,fencing_token:lease.fence};
      try { assertWorkerLease(db,lease.jobId,lease.workerId,lease.fence,now); }
      catch { return reject("STALE_FENCE"); }
      if (!schedulerWorkRun(db,{actor:auth.actor,runId:lease.runId},root.scope.workflowId,now))
        return reject("AUTONOMOUS_WORK_STOPPED");
      const result = transientFailure ? null : admitted.value.execute({jobId:lease.jobId,runId:lease.runId,attempt:lease.attempt});
      const updated = reportCheckpoint(db,lease.jobId,fence,{stage:AUTONOMOUS_STAGE,
        status:result?"COMPLETED":"RETRYABLE",checkpoint:{autonomous_attempt:{attempt:lease.attempt,status:result?"COMPLETED":"TRANSIENT_FAILURE",result}}},now);
      db.prepare("UPDATE autonomous_attempts SET status=?,result_digest=? WHERE job_id=? AND fence=? AND status='RESERVED'")
        .run(updated.status,result?.digest??null,lease.jobId,lease.fence);
      return accept(result?.digest??updated.status);
    },{jobId:lease.jobId,fence:lease.fence});
  }

  function start(readAuthority: () => AutonomousAuthority, onError: (error: unknown) => void, pollMs = 1_000): () => void {
    if (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 60_000) throw Error("AUTONOMOUS_POLL_RANGE_INVALID");
    if (!settings.wakeEnabled) return () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function poll() {
      if (stopped) return;
      try {
        const result = tick(readAuthority());
        if (!result.ok && result.reason === "MODEL_STOP_LINE") { stopped = true; return; }
      } catch (error) { stopped = true; onError(error); return; }
      timer = setTimeout(poll,pollMs);
    }
    timer = setTimeout(poll,0);
    return () => { stopped = true; clearTimeout(timer); };
  }
  return {arm,tick,control,enqueue,reserve,finish,start};
}
