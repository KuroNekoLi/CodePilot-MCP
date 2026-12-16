import type Database from "better-sqlite3";
import { isP41Scope } from "./staging-scope.js";
import {
  commandDigest, DEFAULT_FLAGS, FIRST_SCHEDULER_INSTANT, identifier, instant, occurrenceKey,
  reject, runtimeAdmission, schemaAdmission, scopeKey, taipeiBusinessDate, validBusinessDate,
  type AutomaticScope, type Decision, type FeatureFlags, type PhysicalDebit, type RuntimeContract,
} from "./schedule-policy.js";
import {
  reduceScheduler, type CoreCommand, type OccurrencePolicyBinding, type PolicyContext,
  type ProjectedEffect, type RunProjection, type SchedulePolicy, type SchedulerProjection,
} from "./schedule-reducer.js";

export const SCHEDULER_SCHEMA_VERSION = 6;
export interface SchedulerRoot {
  readonly scope: AutomaticScope;
  readonly epoch: string;
  readonly contract: RuntimeContract;
  readonly initialize?: boolean;
}
interface Metadata {
  identity: string;
  observed_ms: number;
  applied_ms: number;
}
const roots = new WeakMap<Database.Database, SchedulerRoot>();

export function schedulerRoot(db: Database.Database): SchedulerRoot | undefined {
  return roots.get(db);
}

function rootIdentity(root: SchedulerRoot): string {
  return commandDigest([scopeKey(root.scope), root.epoch, root.contract]);
}

export function inspectSchedulerRoot(db: Database.Database, version: number, root: SchedulerRoot): "INITIALIZE" | "OPEN" {
  if ((root.scope.environment !== "synthetic" && !isP41Scope(root.scope,root.epoch)) || root.contract.schemaVersion !== SCHEDULER_SCHEMA_VERSION ||
      !runtimeAdmission(root.contract, root.contract, true).ok) throw Error("SCHEDULER_ROOT_CONTRACT_INVALID");
  const empty = version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get();
  const meta = version === SCHEDULER_SCHEMA_VERSION
    ? db.prepare("SELECT * FROM scheduler_metadata WHERE singleton=1").get() as Metadata | undefined : undefined;
  const expected = {schemaVersion: SCHEDULER_SCHEMA_VERSION, contractDigest: rootIdentity(root), epoch: root.epoch};
  const decision = schemaAdmission(empty ? {kind: "EMPTY"} :
    {kind: "EXISTING", schemaVersion: version, contractDigest: meta?.identity ?? null, epoch: meta ? root.epoch : null},
    expected, root.initialize === true, true);
  if (!decision.ok) throw Error(decision.reason);
  if (decision.value === "OPEN" && (!meta || !instant(meta.observed_ms) || !instant(meta.applied_ms) ||
      meta.observed_ms < meta.applied_ms)) throw Error("SCHEDULER_CLOCK_REVIEW");
  return decision.value;
}

export function attachSchedulerRoot(db: Database.Database, root: SchedulerRoot): void {
  roots.set(db, structuredClone(root));
}

export function initializeSchedulerSchema(db: Database.Database, root: SchedulerRoot): void {
  db.exec(`
    CREATE TABLE scheduler_metadata (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      identity TEXT NOT NULL CHECK(length(identity)=64),
      observed_ms INTEGER NOT NULL, applied_ms INTEGER NOT NULL CHECK(applied_ms<=observed_ms)
    ) STRICT;
    CREATE TABLE scheduler_policies (
      schedule_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0),
      status TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
    ) STRICT;
    CREATE UNIQUE INDEX scheduler_one_active_policy ON scheduler_policies(status) WHERE status='ACTIVE';
    CREATE TABLE scheduler_policy_revisions (
      schedule_id TEXT NOT NULL REFERENCES scheduler_policies, revision INTEGER NOT NULL CHECK(revision>0),
      digest TEXT NOT NULL CHECK(length(digest)=64), body TEXT NOT NULL CHECK(json_valid(body)),
      PRIMARY KEY(schedule_id, revision), UNIQUE(schedule_id, revision, digest)
    ) STRICT;
    CREATE TABLE scheduler_occurrences (
      schedule_id TEXT NOT NULL, business_date TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL, policy_digest TEXT NOT NULL,
      PRIMARY KEY(schedule_id,business_date),
      FOREIGN KEY(schedule_id,revision,policy_digest) REFERENCES scheduler_policy_revisions(schedule_id,revision,digest)
    ) STRICT;
    CREATE TABLE scheduler_runs (
      run_id TEXT PRIMARY KEY REFERENCES scheduler_occurrences(run_id),
      business_date TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
    ) STRICT;
    CREATE INDEX scheduler_runs_by_day ON scheduler_runs(business_date, run_id);
    CREATE INDEX scheduler_runs_open ON scheduler_runs(run_id) WHERE status IN ('DUE','ACTIVE','WAITING');
    ALTER TABLE coordinator_jobs ADD COLUMN lane TEXT NOT NULL DEFAULT 'MANUAL' CHECK(lane IN ('MANUAL','SCHEDULED'));
    CREATE INDEX coordinator_manual_demand ON coordinator_jobs(workflow_id,status,available_at_ms)
      WHERE lane='MANUAL' AND status IN ('PENDING','RETRYABLE');
    CREATE INDEX coordinator_live_expiry ON coordinator_jobs(lease_until_ms) WHERE status='RUNNING';
    CREATE TABLE scheduler_run_jobs (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs,
      run_id TEXT NOT NULL REFERENCES scheduler_runs, source TEXT NOT NULL CHECK(json_valid(source))
    ) STRICT;
    CREATE INDEX scheduler_jobs_by_run ON scheduler_run_jobs(run_id,job_id);
    CREATE TABLE scheduler_reservations (
      publication_id TEXT PRIMARY KEY REFERENCES coordinator_publications,
      video_id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL REFERENCES scheduler_runs
    ) STRICT;
    CREATE TABLE scheduler_effects (
      publication_id TEXT PRIMARY KEY REFERENCES scheduler_reservations,
      run_id TEXT NOT NULL REFERENCES scheduler_runs, effect_date TEXT,
      unresolved INTEGER NOT NULL CHECK(unresolved IN (0,1)), body TEXT NOT NULL CHECK(json_valid(body))
    ) STRICT;
    CREATE INDEX scheduler_effects_by_run ON scheduler_effects(run_id);
    CREATE INDEX scheduler_effects_by_day ON scheduler_effects(effect_date) WHERE effect_date IS NOT NULL;
    CREATE UNIQUE INDEX scheduler_effects_unresolved ON scheduler_effects(unresolved) WHERE unresolved=1;
    CREATE TABLE scheduler_debits (
      publication_id TEXT PRIMARY KEY REFERENCES scheduler_effects,
      effect_date TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
    ) STRICT;
    CREATE INDEX scheduler_debits_by_day ON scheduler_debits(effect_date);
    CREATE TABLE scheduler_commands (
      command_key TEXT PRIMARY KEY, digest TEXT NOT NULL CHECK(length(digest)=64), outcome TEXT NOT NULL
    ) STRICT;
  `);
  for (const table of ["scheduler_occurrences", "scheduler_policy_revisions", "scheduler_reservations",
    "scheduler_debits", "scheduler_commands", "scheduler_run_jobs"]) {
    for (const operation of ["UPDATE", "DELETE"]) {
      db.exec(`CREATE TRIGGER ${table}_no_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
        BEGIN SELECT RAISE(ABORT,'SCHEDULER_IMMUTABLE_ROW'); END`);
    }
  }
  db.prepare("INSERT INTO scheduler_metadata VALUES(1,?,?,?)").run(rootIdentity(root), FIRST_SCHEDULER_INSTANT, FIRST_SCHEDULER_INSTANT);
  db.pragma(`user_version = ${SCHEDULER_SCHEMA_VERSION}`);
}

export interface SchedulerActor {
  readonly principal: string;
  readonly requestId: string;
  readonly contract: unknown;
  readonly role: "OWNER" | "PUBLISHER";
  readonly flags?: FeatureFlags;
  readonly grantActive: boolean;
  readonly resources: PolicyContext["resources"];
  readonly materialLookup: PolicyContext["materialLookup"];
}

export function observeSchedulerClock(db: Database.Database, now: number): boolean {
  if (!db.inTransaction) throw Error("SCHEDULER_TRANSACTION_REQUIRED");
  const current = db.prepare("SELECT observed_ms,applied_ms FROM scheduler_metadata WHERE singleton=1").get() as Metadata | undefined;
  if (!current || !instant(current.observed_ms) || !instant(current.applied_ms) || current.observed_ms < current.applied_ms ||
      !instant(now) || now < current.observed_ms) return false;
  if (now > current.observed_ms) db.prepare("UPDATE scheduler_metadata SET observed_ms=? WHERE singleton=1").run(now);
  return true;
}

export function schedulerManualDemand(db: Database.Database, workflow: string, now: number): boolean {
  return !!db.prepare(`SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND lane='MANUAL'
    AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=? LIMIT 1`).get(workflow, now);
}

export const schedulerFlags = (actor: SchedulerActor): FeatureFlags => actor.flags ?? DEFAULT_FLAGS;

type BodyRow = {body: string};
const body = <T>(row: BodyRow): T => JSON.parse(row.body) as T;
const changed = <T>(after: readonly T[], before: readonly T[], identify: (value: T) => string): T[] => {
  const previous = new Map(before.map(item => [identify(item), commandDigest(item)]));
  return after.filter(item => previous.get(identify(item)) !== commandDigest(item));
};

function loadProjection(db: Database.Database, scope: AutomaticScope, now: number, command: CoreCommand,
  commands: SchedulerProjection["commands"]): {state: SchedulerProjection; bindings: OccurrencePolicyBinding[]} {
  const today = taipeiBusinessDate(now);
  const effectDay = command.type === "OBSERVE_EFFECT" && instant(command.effectAtMs) ? taipeiBusinessDate(command.effectAtMs) : today;
  const requestedDay = command.type === "OCCUR" ? command.businessDate : today;
  const runId = "runId" in command ? command.runId : "";
  // Include every open run, the requested historical run, runs on the touched days,
  // and prior dispatches which can charge a touched day or hold the carry barrier.
  const rows = db.prepare(`WITH ids AS (
    SELECT run_id FROM scheduler_runs WHERE business_date IN (?,?,?)
    UNION SELECT run_id FROM scheduler_runs WHERE run_id=?
    UNION SELECT run_id FROM scheduler_runs WHERE status IN ('DUE','ACTIVE','WAITING')
    UNION SELECT run_id FROM scheduler_effects WHERE effect_date IN (?,?)
    UNION SELECT run_id FROM scheduler_effects WHERE unresolved=1
  )
  SELECT r.body,o.schedule_id,o.business_date,o.run_id,o.revision,o.policy_digest
    FROM ids JOIN scheduler_runs r USING(run_id) JOIN scheduler_occurrences o USING(run_id) ORDER BY r.run_id`)
    .all(today, effectDay, requestedDay, runId, today, effectDay) as Array<BodyRow & {
      schedule_id: string; business_date: string; run_id: string; revision: number; policy_digest: string;
    }>;
  const effectsForRun = db.prepare("SELECT body FROM scheduler_effects WHERE run_id=? ORDER BY publication_id");
  const debitsForRun = db.prepare(`SELECT d.body FROM scheduler_effects e JOIN scheduler_debits d USING(publication_id)
    WHERE e.run_id=? ORDER BY e.publication_id`);
  const commandSchedule = command.type === "CREATE_SCHEDULE" ? command.policy.scheduleId :
    "scheduleId" in command ? command.scheduleId : "";
  const scheduleIds = JSON.stringify([...new Set([commandSchedule, ...rows.map(row => row.schedule_id)])]);
  const schedules = (db.prepare(`SELECT body FROM scheduler_policies WHERE status='ACTIVE'
    UNION SELECT p.body FROM json_each(?) i JOIN scheduler_policies p ON p.schedule_id=i.value`)
    .all(scheduleIds) as BodyRow[]).map(body<SchedulePolicy>);
  const meta = db.prepare("SELECT applied_ms FROM scheduler_metadata WHERE singleton=1").get() as Metadata;
  return {
    state: {scope, schedules, commands, lastNowMs: meta.applied_ms, runs: rows.map(body<RunProjection>),
      effects: rows.flatMap(row => (effectsForRun.all(row.run_id) as BodyRow[]).map(body<ProjectedEffect>)),
      physicalDebits: rows.flatMap(row => (debitsForRun.all(row.run_id) as BodyRow[]).map(body<PhysicalDebit>))},
    bindings: rows.map(row => ({scheduleId: row.schedule_id, businessDate: row.business_date, runId: row.run_id,
      scheduleRevision: row.revision, policyDigest: row.policy_digest})),
  };
}

function saveProjection(db: Database.Database, before: SchedulerProjection, after: SchedulerProjection): void {
  for (const policy of changed(after.schedules, before.schedules, item => item.scheduleId)) {
    const data = JSON.stringify(policy);
    const updated = db.prepare(`INSERT INTO scheduler_policies VALUES(?,?,?,?) ON CONFLICT(schedule_id) DO UPDATE
      SET revision=excluded.revision,status=excluded.status,body=excluded.body WHERE scheduler_policies.revision=excluded.revision-1`)
      .run(policy.scheduleId, policy.revision, policy.status, data);
    if (updated.changes !== 1) throw Error("SCHEDULER_POLICY_CAS_CONFLICT");
    db.prepare("INSERT INTO scheduler_policy_revisions VALUES(?,?,?,?)")
      .run(policy.scheduleId, policy.revision, commandDigest(policy), data);
  }
  const known = new Set(before.runs.map(run => run.runId));
  for (const run of changed(after.runs, before.runs, item => item.runId)) {
    if (!known.has(run.runId)) db.prepare("INSERT INTO scheduler_occurrences VALUES(?,?,?,?,?)")
      .run(run.snapshot.scheduleId, run.businessDate, run.runId, run.snapshot.revision, run.snapshotDigest);
    db.prepare(`INSERT INTO scheduler_runs VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,body=excluded.body`)
      .run(run.runId, run.businessDate, run.status, JSON.stringify(run));
    const insert = db.prepare("INSERT INTO scheduler_reservations VALUES(?,?,?)");
    const previous = new Set(before.runs.find(item => item.runId === run.runId)?.reservations.map(item => item.binding.publicationId));
    const released = new Set(before.runs.find(item => item.runId === run.runId)?.reservations
      .filter(item => item.releaseEvidenceDigest !== undefined).map(item => item.binding.publicationId));
    for (const {binding, releaseEvidenceDigest} of run.reservations) {
      if (!previous.has(binding.publicationId)) insert.run(binding.publicationId, binding.videoId, run.runId);
      if (releaseEvidenceDigest === undefined || released.has(binding.publicationId)) continue;
      const cancelled = db.prepare(`UPDATE coordinator_publications SET state='PERMANENT_FAILURE',
        last_error_code='SCHEDULER_PROVEN_UNSENT',updated_at_ms=? WHERE publication_id=? AND state='REQUESTED' AND execution_attempt=0`)
        .run(after.lastNowMs,binding.publicationId);
      if (cancelled.changes !== 1) throw Error("SCHEDULER_HOLD_PROOF_CONFLICT");
      const cancelledJob = db.prepare(`UPDATE coordinator_jobs SET status='CANCELLED',updated_at_ms=? WHERE status='BLOCKED' AND job_id=
        (SELECT job_id FROM coordinator_publications WHERE publication_id=?)`).run(after.lastNowMs,binding.publicationId);
      if (cancelledJob.changes !== 1) throw Error("SCHEDULER_HOLD_PROOF_CONFLICT");
    }
  }
  for (const effect of changed(after.effects, before.effects, item => item.publicationId)) {
    const unresolved = effect.state === "DISPATCHED" || effect.state === "UNKNOWN" ||
      (effect.state === "VERIFIED" && (effect.effectDate === null || effect.settlementPending === true));
    db.prepare(`INSERT INTO scheduler_effects
      SELECT publication_id,run_id,?,?,? FROM scheduler_reservations WHERE publication_id=?
      ON CONFLICT(publication_id) DO UPDATE SET effect_date=excluded.effect_date,unresolved=excluded.unresolved,body=excluded.body`)
      .run(effect.effectDate, Number(unresolved), JSON.stringify(effect), effect.publicationId);
  }
  for (const debit of changed(after.physicalDebits, before.physicalDebits, item => item.publicationId)) {
    db.prepare("INSERT INTO scheduler_debits VALUES(?,?,?)").run(debit.publicationId, debit.effectDate, JSON.stringify(debit));
  }
  db.prepare("UPDATE scheduler_metadata SET applied_ms=? WHERE singleton=1").run(after.lastNowMs);
}

interface CommandFacts {
  readonly maintenance: boolean;
  readonly provenUnsentHolds?: PolicyContext["provenUnsentHolds"];
}

/** Invoke from the existing Coordinator writer transaction after resolving authority. */
export function applySchedulerCommand(db: Database.Database, command: CoreCommand, actor: SchedulerActor,
  now: number, facts: CommandFacts): Decision<string> {
  const root = schedulerRoot(db);
  if (!root) return reject("SCHEDULER_NOT_ENABLED");
  if (!observeSchedulerClock(db, now)) return reject("CLOCK_REVIEW");
  if (!runtimeAdmission(root.contract, actor.contract, true).ok || !identifier(actor.principal) || !identifier(actor.requestId))
    return reject("UNSUPPORTED_RUNTIME_OR_SCOPE");

  const key = JSON.stringify([actor.principal, scopeKey(root.scope), actor.requestId]);
  const {ownership: _current, ...stable} = command as CoreCommand & {ownership?: unknown};
  let digest: string;
  let dispatchedDigest: string;
  try {
    digest = commandDigest(stable);
    dispatchedDigest = commandDigest(command);
  } catch {
    return reject("INVALID_POLICY_INPUT");
  }
  const prior = db.prepare("SELECT digest,outcome FROM scheduler_commands WHERE command_key=?").get(key) as
    {digest: string; outcome: string} | undefined;
  if (prior && prior.digest !== digest) return reject("REQUEST_CONFLICT");
  if (!prior && command.type === "RESERVE_PUBLICATION" &&
      db.prepare("SELECT 1 FROM scheduler_reservations WHERE video_id=? UNION ALL SELECT 1 FROM scheduler_reservations WHERE publication_id=? LIMIT 1")
        .get(command.binding.videoId, command.binding.publicationId)) return reject("PUBLICATION_OR_VIDEO_EXISTS");
  // The durable request digest excludes a fence. A prior receipt is only presented here
  // after the caller has checked today's authoritative fence; the reducer still rechecks it.
  const receipts = prior ? [{key, digest: dispatchedDigest, outcome: prior.outcome}] : [];
  const {state, bindings} = loadProjection(db, root.scope, now, command, receipts);
  if (command.type === "OCCUR" && identifier(command.scheduleId) && validBusinessDate(command.businessDate) &&
      !prior && !bindings.some(item =>
    occurrenceKey(item.scheduleId, item.businessDate) === occurrenceKey(command.scheduleId, command.businessDate))) {
    const policy = state.schedules.find(item => item.scheduleId === command.scheduleId);
    if (policy) bindings.push({scheduleId: policy.scheduleId, businessDate: command.businessDate, runId: command.runId,
      scheduleRevision: policy.revision, policyDigest: commandDigest(policy)});
  }
  const reconciling = command.type === "OBSERVE_EFFECT" || command.type === "RECORD_RECEIPT";
  if (actor.role !== (reconciling || command.type === "RECORD_DISPATCH" ? "PUBLISHER" : "OWNER"))
    return reject("ACTION_NOT_AUTHORIZED");
  const reduction = reduceScheduler(state, command, {
    scope: root.scope, principal: actor.principal, requestId: actor.requestId, nowMs: now, authorized: true,
    canManage: actor.role === "OWNER", canReconcile: true, runtimeAdmitted: true, grantActive: actor.grantActive,
    maintenance: facts.maintenance, ownerValid: true, clockVerified: true, clock: {observedThroughMs: now},
    occurrencePolicyBindings: bindings, flags: schedulerFlags(actor), manualVideoIds: [],
    resources: {...actor.resources, manualDemand: actor.resources.manualDemand || schedulerManualDemand(db, root.scope.workflowId, now)},
    materialLookup: actor.materialLookup,
    ...(facts.provenUnsentHolds === undefined ? {} : {provenUnsentHolds: facts.provenUnsentHolds}),
  });
  if (reduction.decision.ok && !prior) {
    saveProjection(db, state, reduction.state);
    db.prepare("INSERT INTO scheduler_commands VALUES(?,?,?)").run(key, digest, reduction.decision.value);
  }
  return reduction.decision;
}
