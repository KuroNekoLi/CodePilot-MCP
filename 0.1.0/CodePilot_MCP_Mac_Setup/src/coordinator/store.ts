import { resolveOriginalDraft } from "./original-catalog.js";
import { getSession, type Principal } from "./maintenance.js";
import { ADMIN, activeSession, assertAdmission, beginMaintenance, drainCounts, effectiveSession, globalMaintenanceProjection, initializeMaintenance, transitionMaintenance } from "./maintenance.js";
import { isYoutubeDiscoveryInRange, resolveYoutubeDateRange, youtubeDateBounds, type YoutubeDateRange, isRecentBbcDiscovery, youtubeDiscoveryPolicy, YOUTUBE_CHANNELS } from "./bbc-retention.js";
import { BBC_PUBLICATION_MAX_TITLE_LENGTH } from "../workflows/bbc-publication-limits.js";
import { BBC_WORKER_POOL, poolSlotAvailable, saturatedPoolStages, validateAgentSlot, type LiveAgentLease, type WorkerPoolSnapshot } from "./worker-pool.js";
import { JOB_KEY_PATTERN, bbcVideoId, isOriginalJob, originalBusinessDateInWindow, originalMaterialId, taipeiDateString } from "./job-key.js";
import { CONTENT_WORKFLOWS, contentIdentity, contentWorkflowDefinition, isContentWorkflow } from "./content-core.js";
import { validateAuthenticCandidate, type AuthenticSource } from "./content-source.js";
import { generationRequestSchema, generationResultSchema,generationCaptureSchema } from "./original-content-contract.js";
import { initOriginalBudget,reserveOriginalBudget,settleOriginalBudget,originalBudgetStatus,reserveOriginalTextBudget } from "./original-budget.js";
import {initDiscoveryRegistry} from "./discovery-registry.js";
import {initYoutubeAdmission,productionYoutubeChannels,youtubeCandidateAllowed,reserveYoutubeAdmission,youtubeJobAdmissionAllowed} from "./youtube-admission.js";
import {
  admitAutonomousRunCandidates,
  claimDueAutonomousRun,
  controlDynamicSchedule,
  createDynamicSchedule,
  editDynamicSchedule,
  initDynamicScheduler,
  listAutonomousJobs,
  listDynamicSchedules,
  reconcileScheduleStopConditions,
  tickDynamicSchedules,
  type AutonomousJobRecordView,
  type CandidateVideoInput,
  type CreateDynamicScheduleInput,
  type DynamicControlAction,
  type EditDynamicScheduleInput,
} from "./dynamic-scheduler.js";
import { migrateBbcJobIdentity } from "./bbc-job-dedup.js";
import { applySchedulerCommand, attachSchedulerRoot, initializeSchedulerSchema, inspectSchedulerRoot,
  observeSchedulerClock, schedulerFlags, schedulerManualDemand, schedulerRoot,
  type SchedulerActor, type SchedulerRoot } from "./scheduler-store.js";
import { accept, commandDigest, dayWindow, instant, occurrenceKey, reject, resourceAdmission, runtimeAdmission, scheduledFlagsAllow, sourceAdmission, taipeiBusinessDate,
  type Decision, type PublicationBinding, type SourceEvidence } from "./schedule-policy.js";
import type { CoreCommand, RunProjection } from "./schedule-reducer.js";
import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const COORDINATOR_STATUSES = ["PENDING", "RUNNING", "RETRYABLE", "BLOCKED", "REVIEW_REQUIRED", "FAILED", "CANCELLED", "COMPLETED"] as const;
export type CoordinatorStatus = typeof COORDINATOR_STATUSES[number];
export type RecoveryStatus = "REVIEW_REQUIRED"|"FAILED"|"BLOCKED";
export type RecoveryClaim = {jobId:string;expectedStatus:RecoveryStatus};
export type StageDefinition = { id: string; required_capabilities?: string[]; completion_artifacts?: string[]; completion_receipts?: string[] };
export type WorkflowDefinition = { workflow_id: string; version: string; stages: StageDefinition[] };
export type WorkerIdentity = { worker_id: string; device_id: string; runtime_id: string; session_id: string; instance_id: string; platform: string; capabilities: string[] };
export type CoordinatorJob = {
  job_id: string; workflow_id: string; job_key: string; title: string; stage: string; status: CoordinatorStatus; agent_slot?: number;
  lane?: "MANUAL" | "SCHEDULED";
  priority: number; attempt: number; max_attempts: number; required_capabilities: string[];
  lease_owner: string | null; lease_until_ms: number | null; fencing_token: number;
  available_at_ms: number; checkpoint: Record<string, unknown>; created_at_ms: number; updated_at_ms: number;
};
export type Lease = { worker_id: string; fencing_token: number };
export type PublicationState = "REQUESTED"|"VALIDATING"|"READY_TO_PUBLISH"|"PUBLISHING"|"VERIFYING"|"RECONCILE_REQUIRED"|"RETRYABLE_FAILURE"|"PERMANENT_FAILURE"|"COMPLETED";
export type PublicationTarget = { project:string; bucket:string; uid:string; material_id:string };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const HASH = /^[a-f0-9]{64}$/;
const capabilityPattern = /^[a-z][a-z0-9._-]{0,79}$/;
export const BBC_WORKFLOW_ID = "bbc-pipeline-v1";
const pooledWorkflow=(id:string)=>id===BBC_WORKFLOW_ID||isContentWorkflow(id);
export const BBC_WORKFLOW_AUTHORIZATION = "bbc.pipeline";
export const BBC_WORKER_TOOL_CAPABILITIES = new Set([
  "youtube.download", "bbc.classify", "asr", "subtitle.generate", "subtitle.review",
  "learning.content", "elp.kit.validate", "elp.native.validate", "bbc.library.write",
  "media.decode", "media.transcode", "asr.transcribe", "asr.targeted", "asr.semantic_review", "asr.correction",
  "subtitle.translate", "learning.generate", "learning.validate", "elp.native_validate", "artifact.read", "artifact.write", "publication.execute",
]);
const BBC_STAGE_CAPABILITIES:Record<string,string[][]>={
  DOWNLOAD:[["artifact.read"],["artifact.write"],["youtube.download","media.decode","media.transcode"]],CLASSIFICATION:[["artifact.read"],["artifact.write"],["bbc.classify"]],
  TRANSCRIPTION:[["artifact.read"],["artifact.write"],["asr","asr.transcribe","asr.semantic_review","asr.correction"]],
  SUBTITLE_GENERATION:[["artifact.read"],["artifact.write"],["subtitle.generate","subtitle.translate"]],SUBTITLE_REVIEW:[["artifact.read"],["artifact.write"],["subtitle.review"]],
  LEARNING_CONTENT_GENERATION:[["artifact.read"],["artifact.write"],["learning.content","learning.generate"]],CONTENT_VALIDATION:[["artifact.read"],["artifact.write"],["elp.kit.validate","learning.validate"]],
  NATIVE_VALIDATION:[["artifact.read"],["artifact.write"],["elp.native.validate","elp.native_validate"]],LOCAL_PUBLICATION:[["artifact.read"],["artifact.write"],["bbc.library.write","publication.execute"]],
  FIREBASE_SYNCHRONIZATION:[["artifact.read"],["artifact.write"],["bbc.library.write","publication.execute"]],FINAL_VERIFICATION:[["artifact.read"],["artifact.write"],["bbc.library.write","publication.execute"]],
};
const BBC_GRANULAR_CAPABILITIES=new Set(["media.decode","media.transcode","asr.transcribe","asr.targeted","asr.semantic_review","asr.correction","subtitle.translate","learning.generate","learning.validate","elp.native_validate","artifact.read","artifact.write","publication.execute"]);

export function hasBbcWorkflowAccess(capabilities: string[]): boolean {
  return capabilities.includes(BBC_WORKFLOW_AUTHORIZATION) || capabilities.some(capability=>BBC_WORKER_TOOL_CAPABILITIES.has(capability));
}

export function canUpdateWorkerCapabilities(current: string[], requested: string[]): boolean {
  if (!hasBbcWorkflowAccess(current)) return requested.every(capability=>current.includes(capability));
  const currentOther=current.filter(capability=>capability!==BBC_WORKFLOW_AUTHORIZATION&&!BBC_WORKER_TOOL_CAPABILITIES.has(capability)).sort();
  const requestedOther=requested.filter(capability=>capability!==BBC_WORKFLOW_AUTHORIZATION&&!BBC_WORKER_TOOL_CAPABILITIES.has(capability)).sort();
  return JSON.stringify(currentOther)===JSON.stringify(requestedOther) &&
    requested.every(capability=>capability===BBC_WORKFLOW_AUTHORIZATION||BBC_WORKER_TOOL_CAPABILITIES.has(capability)||current.includes(capability)) &&
    current.includes(BBC_WORKFLOW_AUTHORIZATION)===requested.includes(BBC_WORKFLOW_AUTHORIZATION);
}

export const getCoordinatorMaintenance = globalMaintenanceProjection;
// Internal test/manual bridge only; the HTTP V1 write route is retired.
export function setCoordinatorMaintenance(db:Database.Database,enabled:boolean,generation?:string,now=Date.now()){
 return db.transaction(()=>{
  const current=activeSession(db,{type:"GLOBAL",id:"GLOBAL"});
  if(enabled){if(!current)beginMaintenance(db,ADMIN,{scope:{type:"GLOBAL",id:"GLOBAL"},operation_kind:"MANUAL",reason_code:"MANUAL"},now);}
  else if(current){
   if(generation!==current.generation)throw Error("COORDINATOR_MAINTENANCE_GENERATION_MISMATCH");
   if(!drainCounts(db,{type:"GLOBAL",id:"GLOBAL"},now).drained)throw Error("COORDINATOR_MAINTENANCE_NOT_DRAINED");
   const drained=current.state==="DRAINED"?current:transitionMaintenance(db,ADMIN,current.session_id,{generation:current.generation,expected_state_version:current.state_version,action:"observe-drain"},now);
   transitionMaintenance(db,ADMIN,drained.session_id,{generation:drained.generation,expected_state_version:drained.state_version,action:"complete",evidence:{kind:"NO_SIDE_EFFECTS"}},now);
  }
  return getCoordinatorMaintenance(db,now);
 }).immediate();
}

export function openCoordinatorDatabase(path: string, scheduler?: SchedulerRoot): Database.Database {
  const target = resolve(path);
  if (!scheduler || scheduler.initialize === true) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    try { closeSync(openSync(target, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  for (const file of [target, `${target}-wal`, `${target}-shm`]) {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("COORDINATOR_DATABASE_PATH_UNSAFE");
    } catch (error) { if (file === target || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const db = new Database(target, { timeout: 5000, fileMustExist: true });
  try {
    const version = Number(db.pragma("user_version", {simple:true}));
    if (scheduler) inspectSchedulerRoot(db, version, scheduler);
    else if (version > 5) throw Error("COORDINATOR_DATABASE_VERSION_UNSUPPORTED");
    if (process.platform !== "win32") {
      for (const file of [target, `${target}-wal`, `${target}-shm`]) {
        try { if ((lstatSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    if (scheduler) db.pragma("synchronous = FULL");
    db.transaction(() => {
      const current = Number(db.pragma("user_version", {simple:true}));
      if (scheduler) {
        if (inspectSchedulerRoot(db, current, scheduler) === "OPEN") return;
        initializeCoordinatorSchema(db, 0);
        initializeSchedulerSchema(db, scheduler);
      } else {
        if (current > 5) throw Error("COORDINATOR_DATABASE_VERSION_UNSUPPORTED");
        initializeCoordinatorSchema(db, current);
      }
    }).immediate();
    if (scheduler) attachSchedulerRoot(db, scheduler);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initializeCoordinatorSchema(db: Database.Database, schemaVersion: number): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_workflows (
      workflow_id TEXT PRIMARY KEY, version TEXT NOT NULL, stages_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_workers (
      worker_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, runtime_id TEXT NOT NULL,
      session_id TEXT NOT NULL, instance_id TEXT NOT NULL, platform TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, tool_capabilities_json TEXT NOT NULL DEFAULT '[]', token_hash TEXT NOT NULL UNIQUE,
      last_seen_ms INTEGER NOT NULL, revoked_at_ms INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_jobs (
      job_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES coordinator_workflows(workflow_id),
      job_key TEXT NOT NULL, title TEXT NOT NULL, stage TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN (${COORDINATOR_STATUSES.map(x => `'${x}'`).join(",")})),
      priority INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 4, required_capabilities_json TEXT NOT NULL DEFAULT '[]',
      lease_owner TEXT REFERENCES coordinator_workers(worker_id), lease_until_ms INTEGER,
      fencing_token INTEGER NOT NULL DEFAULT 0, available_at_ms INTEGER NOT NULL,
      checkpoint_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      UNIQUE(workflow_id, job_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_bbc_batch_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      phase TEXT NOT NULL CHECK(phase IN ('DRAIN_STARTED_AND_NEW','BACKLOG')),
      baseline_cutoff_ms INTEGER NOT NULL,
      discovery_sweep_id TEXT,
      discovery_worker_id TEXT,
      discovery_agent_slot INTEGER CHECK(discovery_agent_slot IS NULL OR discovery_agent_slot BETWEEN 1 AND 5),
      discovery_lease_until_ms INTEGER,
      discovery_created_count INTEGER NOT NULL DEFAULT 0 CHECK(discovery_created_count>=0),
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_bbc_deferred_jobs (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coordinator_jobs_claim ON coordinator_jobs(workflow_id, status, available_at_ms, priority DESC, created_at_ms);
    CREATE TABLE IF NOT EXISTS coordinator_bbc_agent_slots (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id),
      worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id),
      agent_slot INTEGER NOT NULL CHECK(agent_slot BETWEEN 1 AND 5),
      fencing_token INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_bbc_recovery_leases (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id) ON DELETE CASCADE,
      fencing_token INTEGER NOT NULL,
      original_status TEXT NOT NULL CHECK(original_status IN ('REVIEW_REQUIRED','FAILED','BLOCKED'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coordinator_jobs_worker_live ON coordinator_jobs(workflow_id,lease_owner,status,lease_until_ms);
    CREATE TABLE IF NOT EXISTS coordinator_artifacts (
      sha256 TEXT PRIMARY KEY CHECK(length(sha256)=64), size_bytes INTEGER NOT NULL,
      storage_key TEXT NOT NULL, created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_artifact_refs (
      sha256 TEXT NOT NULL REFERENCES coordinator_artifacts(sha256),
      workflow_id TEXT NOT NULL REFERENCES coordinator_workflows(workflow_id),
      job_id TEXT NOT NULL REFERENCES coordinator_jobs(job_id), stage TEXT NOT NULL,
      artifact_type TEXT NOT NULL, producer_worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id),
      created_at_ms INTEGER NOT NULL, schema_version TEXT, validator_version TEXT,
      dependency_hash TEXT, PRIMARY KEY(job_id,stage,artifact_type,sha256)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coordinator_artifacts_job ON coordinator_artifact_refs(job_id, stage, artifact_type);
    CREATE TABLE IF NOT EXISTS coordinator_quality_receipts (
      receipt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coordinator_jobs(job_id),
      stage TEXT NOT NULL, receipt_type TEXT NOT NULL, receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
      dependency_hash TEXT NOT NULL CHECK(length(dependency_hash)=64), validator_version TEXT NOT NULL,
      payload_json TEXT NOT NULL, producer_worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id),
      fencing_token INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
      UNIQUE(job_id, stage, receipt_type, receipt_sha256)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_original_generation (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id),
      request_sha256 TEXT NOT NULL, script_sha256 TEXT NOT NULL, model TEXT NOT NULL,
      worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id), fencing_token INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('STARTED','COMPLETED')),
      result_json TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_publications (
      publication_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coordinator_jobs(job_id),
      idempotency_key TEXT NOT NULL, manifest_hash TEXT NOT NULL CHECK(length(manifest_hash)=64),
      state TEXT NOT NULL CHECK(state IN ('REQUESTED','VALIDATING','READY_TO_PUBLISH','PUBLISHING','VERIFYING','RECONCILE_REQUIRED','RETRYABLE_FAILURE','PERMANENT_FAILURE','COMPLETED')),
      request_hash TEXT NOT NULL CHECK(length(request_hash)=64), receipt_json TEXT,
      target_key TEXT, target_json TEXT,
      publication_generation INTEGER CHECK(publication_generation IS NULL OR publication_generation>0),
      authorized_fencing_token INTEGER CHECK(authorized_fencing_token IS NULL OR authorized_fencing_token>0),
      quality_receipt_id TEXT REFERENCES coordinator_quality_receipts(receipt_id),
      request_worker_id TEXT REFERENCES coordinator_workers(worker_id),
      execution_attempt INTEGER NOT NULL DEFAULT 0 CHECK(execution_attempt>=0),
      publisher_owner TEXT, publisher_lease_until_ms INTEGER, last_error_code TEXT,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      UNIQUE(job_id, idempotency_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_events (
      event_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, job_id TEXT,
      worker_id TEXT, event_type TEXT NOT NULL, fencing_token INTEGER,
      payload_json TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coordinator_events_job ON coordinator_events(job_id, occurred_at_ms);
    CREATE TABLE IF NOT EXISTS coordinator_idempotency (
      scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      request_hash TEXT NOT NULL CHECK(length(request_hash)=64), response_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, PRIMARY KEY(scope, idempotency_key)
    ) STRICT;
  `);
  if(schemaVersion<4)db.exec(`CREATE TABLE IF NOT EXISTS coordinator_maintenance (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      generation TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO coordinator_maintenance VALUES(1,0,'initial',0);`);
  if (schemaVersion === 1) migratePublicationV1ToV2(db);
  const workerColumns=db.prepare("PRAGMA table_info(coordinator_workers)").all() as Array<{name:string}>;
  if(!workerColumns.some(column=>column.name==="tool_capabilities_json")){
    db.exec("ALTER TABLE coordinator_workers ADD COLUMN tool_capabilities_json TEXT NOT NULL DEFAULT '[]'");
    const workers=db.prepare("SELECT worker_id,capabilities_json FROM coordinator_workers").all() as Array<{worker_id:string;capabilities_json:string}>;
    const update=db.prepare("UPDATE coordinator_workers SET tool_capabilities_json=? WHERE worker_id=?");
    db.transaction(()=>{for(const worker of workers){const capabilities=JSON.parse(worker.capabilities_json) as string[];update.run(JSON.stringify(capabilities.filter(capability=>BBC_WORKER_TOOL_CAPABILITIES.has(capability))),worker.worker_id);}})();
  }
  const initializeBbcBatch=db.transaction(()=>{
    const now=Date.now();
    const inserted=db.prepare(`INSERT OR IGNORE INTO coordinator_bbc_batch_state(id,phase,baseline_cutoff_ms,updated_at_ms)
      VALUES(1,'DRAIN_STARTED_AND_NEW',?,?)`).run(now,now).changes;
    if(inserted){
      db.prepare(`INSERT OR IGNORE INTO coordinator_bbc_deferred_jobs(job_id)
        SELECT job_id FROM coordinator_jobs WHERE workflow_id=? AND stage='DISCOVERY' AND attempt=0 AND status IN ('PENDING','RETRYABLE')`)
        .run(BBC_WORKFLOW_ID);
      event(db,{workflow_id:BBC_WORKFLOW_ID,event_type:"BBC_BATCH_PHASE_INITIALIZED",payload:{phase:"DRAIN_STARTED_AND_NEW",deferred_count:Number((db.prepare("SELECT COUNT(*) AS count FROM coordinator_bbc_deferred_jobs").get() as {count:number}).count)},now});
    }
  });
  initializeBbcBatch.immediate();
  db.exec(`CREATE INDEX IF NOT EXISTS coordinator_publications_queue ON coordinator_publications(state,publisher_lease_until_ms,created_at_ms);
    CREATE INDEX IF NOT EXISTS coordinator_publications_target ON coordinator_publications(target_key,publication_generation);`);
  const needsBbcIdentityMigration=!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='coordinator_bbc_video_identity'").get();
  if(schemaVersion>0&&schemaVersion<4&&!drainCounts(db,{type:"GLOBAL",id:"GLOBAL"}).drained)throw Error("COORDINATOR_MAINTENANCE_NOT_DRAINED");
  initializeMaintenance(db,schemaVersion);
  if(schemaVersion===4){
    db.transaction(()=>{
      db.exec(`DROP INDEX IF EXISTS maintenance_active_scope;
        CREATE TABLE maintenance_sessions_v5(
          session_id TEXT PRIMARY KEY,scope_type TEXT NOT NULL CHECK(scope_type IN ('GLOBAL','WORKER','PUBLISHER')),scope_id TEXT NOT NULL,
          owner_type TEXT NOT NULL CHECK(owner_type IN ('ADMIN','WORKER')),owner_id TEXT NOT NULL,generation TEXT NOT NULL,
          operation_kind TEXT NOT NULL CHECK(operation_kind IN ('MANUAL','DEPLOY','CUTOVER')),reason_code TEXT NOT NULL,reason TEXT,
          deployment_id TEXT UNIQUE,target_revision TEXT,previous_revision TEXT,
          state TEXT NOT NULL CHECK(state IN ('DRAINING','DRAINED','DEPLOYING','VERIFYING','RECOVERY_REQUIRED','ROLLING_BACK','COMPLETED','ROLLED_BACK','CANCELLED')),
          state_version INTEGER NOT NULL CHECK(state_version>0),created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL,
          heartbeat_at_ms INTEGER NOT NULL,deadline_at_ms INTEGER NOT NULL,terminal_at_ms INTEGER,last_error_code TEXT,evidence_json TEXT,
          CHECK(scope_type<>'GLOBAL' OR scope_id='GLOBAL'),CHECK(scope_type<>'PUBLISHER' OR scope_id='PUBLISHER')) STRICT;
        INSERT INTO maintenance_sessions_v5 SELECT * FROM maintenance_sessions;
        DROP TABLE maintenance_sessions;
        ALTER TABLE maintenance_sessions_v5 RENAME TO maintenance_sessions;
        CREATE UNIQUE INDEX maintenance_active_scope ON maintenance_sessions(scope_type,scope_id) WHERE state NOT IN ('COMPLETED','ROLLED_BACK','CANCELLED');`);
    }).immediate();
  }
  if(needsBbcIdentityMigration){
    migrateBbcJobIdentity(db,()=>{if(schemaVersion>0&&!getCoordinatorMaintenance(db).drained)throw new Error("COORDINATOR_MAINTENANCE_NOT_DRAINED");});
  }
  initOriginalBudget(db);
  initDiscoveryRegistry(db);
  initYoutubeAdmission(db);
  initDynamicScheduler(db);
  db.exec("CREATE TABLE IF NOT EXISTS coordinator_original_canary_activation (material_id TEXT PRIMARY KEY,release_id TEXT NOT NULL,job_id TEXT NOT NULL UNIQUE REFERENCES coordinator_jobs(job_id),worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id),request_hash TEXT NOT NULL,created_at_ms INTEGER NOT NULL) STRICT;");
  db.exec(`CREATE TABLE IF NOT EXISTS coordinator_original_production (
    material_id TEXT PRIMARY KEY, release_id TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE REFERENCES coordinator_jobs(job_id),
    worker_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id), created_at_ms INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS coordinator_original_requests (
    requester_id TEXT NOT NULL REFERENCES coordinator_workers(worker_id), request_id TEXT NOT NULL,
    request_hash TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES coordinator_jobs(job_id), created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(requester_id,request_id)
  ) STRICT;`);
  db.pragma("user_version = 5");
}

function migratePublicationV1ToV2(db:Database.Database) {
  const migrate=db.transaction(()=>{
    db.exec(`ALTER TABLE coordinator_publications RENAME TO coordinator_publications_v1;
      CREATE TABLE coordinator_publications (
        publication_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES coordinator_jobs(job_id),
        idempotency_key TEXT NOT NULL, manifest_hash TEXT NOT NULL CHECK(length(manifest_hash)=64),
        state TEXT NOT NULL CHECK(state IN ('REQUESTED','VALIDATING','READY_TO_PUBLISH','PUBLISHING','VERIFYING','RECONCILE_REQUIRED','RETRYABLE_FAILURE','PERMANENT_FAILURE','COMPLETED')),
        request_hash TEXT NOT NULL CHECK(length(request_hash)=64), receipt_json TEXT,
        target_key TEXT, target_json TEXT,
        publication_generation INTEGER CHECK(publication_generation IS NULL OR publication_generation>0),
        authorized_fencing_token INTEGER CHECK(authorized_fencing_token IS NULL OR authorized_fencing_token>0),
        quality_receipt_id TEXT REFERENCES coordinator_quality_receipts(receipt_id),
        request_worker_id TEXT REFERENCES coordinator_workers(worker_id),
        execution_attempt INTEGER NOT NULL DEFAULT 0 CHECK(execution_attempt>=0),
        publisher_owner TEXT, publisher_lease_until_ms INTEGER, last_error_code TEXT,
        created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        UNIQUE(job_id,idempotency_key)
      ) STRICT;
      INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,receipt_json,
        target_key,target_json,publication_generation,authorized_fencing_token,quality_receipt_id,request_worker_id,
        execution_attempt,publisher_owner,publisher_lease_until_ms,last_error_code,created_at_ms,updated_at_ms)
      SELECT publication_id,job_id,idempotency_key,manifest_hash,
        CASE state WHEN 'VERIFIED' THEN 'COMPLETED' WHEN 'FAILED' THEN 'PERMANENT_FAILURE' ELSE 'RECONCILE_REQUIRED' END,
        request_hash,receipt_json,NULL,NULL,NULL,NULL,NULL,NULL,0,NULL,NULL,
        CASE WHEN state IN ('PUBLISHING','VERIFY_REQUIRED') THEN 'LEGACY_PUBLICATION_TARGET_UNKNOWN' ELSE 'LEGACY_PUBLICATION_REQUIRES_REVIEW' END,
        created_at_ms,updated_at_ms
      FROM coordinator_publications_v1;
      DROP TABLE coordinator_publications_v1;
      DROP INDEX IF EXISTS coordinator_publications_queue;
      DROP INDEX IF EXISTS coordinator_publications_target;
      CREATE INDEX coordinator_publications_queue ON coordinator_publications(state,publisher_lease_until_ms,created_at_ms);
      CREATE INDEX coordinator_publications_target ON coordinator_publications(target_key,publication_generation);
      PRAGMA user_version=2;`);
  });
  migrate.immediate();
}

export function hashToken(token: string): string { return createHash("sha256").update(token).digest("hex"); }
export function hashCanonical(value: unknown): string { return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex"); }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical((value as Record<string, unknown>)[k])]));
  return value;
}
function validId(value: string): boolean { return ID.test(value); }
function cleanCapabilities(values: string[]): string[] {
  if (values.length > 100 || values.some(x => !capabilityPattern.test(x))) throw new Error("COORDINATOR_CAPABILITY_INVALID");
  return [...new Set(values)].sort();
}
// Reuse only fixed SQL. All authority facts are still read from SQLite per invocation.
const fixedStoreStatements = new WeakMap<Database.Database,Map<string,Database.Statement>>();
function fixedStatement(db: Database.Database, sql: string): Database.Statement {
  let statements = fixedStoreStatements.get(db);
  if (!statements) fixedStoreStatements.set(db,statements = new Map());
  let statement = statements.get(sql);
  if (!statement) statements.set(sql,statement = db.prepare(sql));
  return statement;
}

function event(db: Database.Database, input: { workflow_id: string; job_id?: string; worker_id?: string; event_type: string; fencing_token?: number; payload?: unknown; now: number }) {
  fixedStatement(db,"INSERT INTO coordinator_events VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(), input.workflow_id, input.job_id ?? null,
    input.worker_id ?? null, input.event_type, input.fencing_token ?? null, JSON.stringify(input.payload ?? {}), input.now);
}
function decodeJob(row: Record<string, unknown>): CoordinatorJob {
  const { required_capabilities_json, checkpoint_json, ...rest } = row;
  return { ...(rest as unknown as CoordinatorJob), required_capabilities: JSON.parse(String(required_capabilities_json)),
    checkpoint: JSON.parse(String(checkpoint_json)) };
}
function workflow(db: Database.Database, workflowId: string): WorkflowDefinition {
  const row = fixedStatement(db,"SELECT workflow_id,version,stages_json FROM coordinator_workflows WHERE workflow_id=?").get(workflowId) as { workflow_id:string;version:string;stages_json:string } | undefined;
  if (!row) throw new Error("COORDINATOR_WORKFLOW_NOT_FOUND");
  return { workflow_id: row.workflow_id, version: row.version, stages: JSON.parse(row.stages_json) };
}

export function workerCanAccessWorkflow(db:Database.Database,capabilities:string[],workflowId:string):boolean{
  if(workflowId===BBC_WORKFLOW_ID)return hasBbcWorkflowAccess(capabilities);
  // Authentic agent access: the owner's MCP agent workers (bbc.pipeline) may
  // drive authentic-content-v1 through the agent tools; rights and quality
  // gates remain server-enforced per source/job.
  if(workflowId==="authentic-content-v1")return capabilities.includes(`workflow.${workflowId}`)||hasBbcWorkflowAccess(capabilities);
  if(isContentWorkflow(workflowId))return capabilities.includes(`workflow.${workflowId}`);
  const definition=workflow(db,workflowId),stageGrants=new Set(definition.stages.flatMap(stage=>stage.required_capabilities??[]));
  const independentlyAuthorized=capabilities.filter(capability=>capability!==BBC_WORKFLOW_AUTHORIZATION&&!(capabilities.includes(BBC_WORKFLOW_AUTHORIZATION)&&BBC_WORKER_TOOL_CAPABILITIES.has(capability)));
  return capabilities.includes(`workflow.${workflowId}`)||independentlyAuthorized.some(capability=>stageGrants.has(capability));
}
function assertLease(db: Database.Database, jobId: string, lease: Lease, now: number) {
  const row = db.prepare("SELECT workflow_id,stage,lease_owner,lease_until_ms,fencing_token,status FROM coordinator_jobs WHERE job_id=?").get(jobId) as {
    workflow_id:string;stage:string;lease_owner:string|null;lease_until_ms:number|null;fencing_token:number;status:CoordinatorStatus
  } | undefined;
  if (!row) throw new Error("COORDINATOR_JOB_NOT_FOUND");
  if (row.lease_owner !== lease.worker_id || row.fencing_token !== lease.fencing_token || !row.lease_until_ms || row.lease_until_ms <= now || row.status !== "RUNNING")
    throw new Error("COORDINATOR_LEASE_LOST");
  return row;
}
export function assertWorkerLease(db:Database.Database,jobId:string,workerId:string,fencingToken:number,now=Date.now()) {
  return assertLease(db,jobId,{worker_id:workerId,fencing_token:fencingToken},now);
}

export function normalizeWorkflowDefinition(input: WorkflowDefinition): WorkflowDefinition {
  if (!validId(input.workflow_id) || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/.test(input.version) || input.stages.length < 1 || input.stages.length > 100)
    throw new Error("COORDINATOR_WORKFLOW_INVALID");
  const seen = new Set<string>();
  const stages = input.stages.map(stage => {
    if (!validId(stage.id) || seen.has(stage.id)) throw new Error("COORDINATOR_STAGE_INVALID");
    seen.add(stage.id);
    for (const type of [...(stage.completion_artifacts ?? []), ...(stage.completion_receipts ?? [])]) if (!capabilityPattern.test(type)) throw new Error("COORDINATOR_STAGE_REQUIREMENT_INVALID");
    return { id: stage.id, required_capabilities: cleanCapabilities(stage.required_capabilities ?? []),
      completion_artifacts: [...new Set(stage.completion_artifacts ?? [])], completion_receipts: [...new Set(stage.completion_receipts ?? [])] };
  });
  return {workflow_id:input.workflow_id,version:input.version,stages};
}

export function registerWorkflow(db: Database.Database, input: WorkflowDefinition, now = Date.now()) {
  const {stages}=normalizeWorkflowDefinition(input);
  if(isContentWorkflow(input.workflow_id)){
    const expected=contentWorkflowDefinition(input.workflow_id);
    const expectedStages=expected.stages.map(s=>({id:s.id,required_capabilities:cleanCapabilities(s.required_capabilities??[]),completion_artifacts:s.completion_artifacts??[],completion_receipts:s.completion_receipts??[]}));
    if(input.version!==expected.version||hashCanonical(stages)!==hashCanonical(expectedStages))throw Error("CONTENT_WORKFLOW_DEFINITION_INVALID");
  }
  const prior = db.prepare("SELECT version,stages_json FROM coordinator_workflows WHERE workflow_id=?").get(input.workflow_id) as {version:string;stages_json:string}|undefined;
  if (prior && (prior.version !== input.version || prior.stages_json !== JSON.stringify(stages))) throw new Error("COORDINATOR_WORKFLOW_IMMUTABLE");
  db.prepare(`INSERT INTO coordinator_workflows VALUES(?,?,?, ?,?) ON CONFLICT(workflow_id) DO NOTHING`).run(input.workflow_id,input.version,JSON.stringify(stages),now,now);
  return workflow(db, input.workflow_id);
}

export function issueWorker(db: Database.Database, input: WorkerIdentity, now = Date.now(), token = randomBytes(32).toString("base64url")) {
  if ([input.worker_id,input.device_id,input.runtime_id,input.session_id,input.instance_id].some(x => !validId(x)) ||
      !["darwin","win32","linux"].includes(input.platform)) throw new Error("COORDINATOR_WORKER_IDENTITY_INVALID");
  const capabilities = cleanCapabilities(input.capabilities);
  const tokenHash=hashToken(token);
  const existing=db.prepare("SELECT device_id,runtime_id,session_id,instance_id,platform,token_hash,revoked_at_ms FROM coordinator_workers WHERE worker_id=?").get(input.worker_id) as {device_id:string;runtime_id:string;session_id:string;instance_id:string;platform:string;token_hash:string;revoked_at_ms:number|null}|undefined;
  if(existing){
    if(existing.revoked_at_ms!==null)throw new Error("COORDINATOR_WORKER_REVOKED");
    if(existing.token_hash!==tokenHash)throw new Error("COORDINATOR_WORKER_EXISTS");
    if(existing.device_id!==input.device_id||existing.runtime_id!==input.runtime_id||existing.session_id!==input.session_id||existing.instance_id!==input.instance_id||existing.platform!==input.platform)throw new Error("COORDINATOR_WORKER_IDENTITY_CONFLICT");
    db.prepare("UPDATE coordinator_workers SET capabilities_json=?,tool_capabilities_json=?,last_seen_ms=? WHERE worker_id=?").run(JSON.stringify(capabilities),JSON.stringify(capabilities.filter(capability=>BBC_WORKER_TOOL_CAPABILITIES.has(capability))),now,input.worker_id);
    return {worker_id:input.worker_id,token,capabilities,created:false};
  }
  db.prepare(`INSERT INTO coordinator_workers(worker_id,device_id,runtime_id,session_id,instance_id,platform,capabilities_json,tool_capabilities_json,token_hash,last_seen_ms,revoked_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,NULL)`).run(input.worker_id,input.device_id,input.runtime_id,input.session_id,input.instance_id,input.platform,JSON.stringify(capabilities),JSON.stringify(capabilities.filter(capability=>BBC_WORKER_TOOL_CAPABILITIES.has(capability))),tokenHash,now);
  event(db,{workflow_id:"system",worker_id:input.worker_id,event_type:"WORKER_REGISTERED",payload:{device_id:input.device_id,runtime_id:input.runtime_id,session_id:input.session_id,instance_id:input.instance_id,platform:input.platform,capabilities},now});
  return { worker_id: input.worker_id, token, capabilities, created:true };
}

export function authenticateWorker(db: Database.Database, token: string, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw new Error("COORDINATOR_AUTH_REQUIRED");
  const row = db.prepare("SELECT worker_id,capabilities_json,revoked_at_ms,token_hash FROM coordinator_workers WHERE token_hash=?").get(hashToken(token)) as {
    worker_id:string;capabilities_json:string;revoked_at_ms:number|null;token_hash:string
  }|undefined;
  if (!row || row.revoked_at_ms !== null) throw new Error("COORDINATOR_AUTH_INVALID");
  const expected = Buffer.from(row.token_hash,"hex"), actual = Buffer.from(hashToken(token),"hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected,actual)) throw new Error("COORDINATOR_AUTH_INVALID");
  db.prepare("UPDATE coordinator_workers SET last_seen_ms=? WHERE worker_id=? AND revoked_at_ms IS NULL").run(now,row.worker_id);
  return { worker_id:row.worker_id, capabilities:JSON.parse(row.capabilities_json) as string[] };
}

export function revokeWorker(db: Database.Database, workerId: string, now = Date.now()) {
  const changed = db.prepare("UPDATE coordinator_workers SET revoked_at_ms=?,token_hash=? WHERE worker_id=? AND revoked_at_ms IS NULL")
    .run(now, randomBytes(32).toString("hex"), workerId).changes;
  if (!changed) throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  const jobs = db.prepare("SELECT workflow_id,job_id,fencing_token,attempt,max_attempts FROM coordinator_jobs WHERE lease_owner=? AND status='RUNNING'").all(workerId) as Array<{workflow_id:string;job_id:string;fencing_token:number;attempt:number;max_attempts:number}>;
  for (const job of jobs) {
    const status = recoveryStatus(db,job.job_id,job.fencing_token) ?? (job.attempt >= job.max_attempts ? "FAILED" : "RETRYABLE");
    db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND lease_owner=? AND fencing_token=?")
      .run(status,now,now,job.job_id,workerId,job.fencing_token);
    clearRecovery(db,job.job_id,job.fencing_token);
    event(db,{workflow_id:job.workflow_id,job_id:job.job_id,worker_id:workerId,event_type:"WORKER_REVOKED_LEASE_RELEASED",fencing_token:job.fencing_token,now});
  }
  event(db,{workflow_id:"system",worker_id:workerId,event_type:"WORKER_REVOKED",now});
  return { worker_id:workerId, revoked:true, released_jobs:jobs.length };
}

export function updateWorkerCapabilities(db: Database.Database, workerId: string, capabilities: string[], now = Date.now()) {
  const normalized = cleanCapabilities(capabilities);
  const changed = db.prepare("UPDATE coordinator_workers SET capabilities_json=?,last_seen_ms=? WHERE worker_id=? AND revoked_at_ms IS NULL")
    .run(JSON.stringify(normalized),now,workerId).changes;
  if (!changed) throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  event(db,{workflow_id:"system",worker_id:workerId,event_type:"WORKER_CAPABILITIES_UPDATED",payload:{capabilities:normalized},now});
  return { worker_id:workerId,capabilities:normalized };
}

export function updateBbcWorkerToolCapabilities(db:Database.Database,workerId:string,capabilities:string[],now=Date.now()){
  const normalized=cleanCapabilities(capabilities);
  if(normalized.some(capability=>!BBC_WORKER_TOOL_CAPABILITIES.has(capability)))throw new Error("COORDINATOR_BBC_TOOL_CAPABILITY_INVALID");
  const changed=db.prepare("UPDATE coordinator_workers SET tool_capabilities_json=?,last_seen_ms=? WHERE worker_id=? AND revoked_at_ms IS NULL").run(JSON.stringify(normalized),now,workerId).changes;
  if(!changed)throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  event(db,{workflow_id:"system",worker_id:workerId,event_type:"BBC_TOOL_CAPABILITIES_UPDATED",payload:{capabilities:normalized},now});
  return {worker_id:workerId,capabilities:normalized};
}

export function getBbcWorkerToolCapabilities(db:Database.Database,workerId:string):string[]{
  const row=db.prepare("SELECT tool_capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) as {tool_capabilities_json:string}|undefined;
  if(!row)throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  return JSON.parse(row.tool_capabilities_json) as string[];
}

export type CreateJobsResult={jobs:CoordinatorJob[];newly_created_job_keys:string[]};
export type BbcDiscoverySweep={sweep_id:string;worker_id:string;agent_slot:number};
type SchedulerWork = {readonly actor: SchedulerActor; readonly runId: string; readonly skillDigest?: string};
type SchedulerJob = SchedulerWork & {readonly source: SourceEvidence};
type JobInput = {job_key:string;title:string;stage?:string;priority?:number;max_attempts?:number;checkpoint?:Record<string,unknown>};

export function schedulerWorkRun(db: Database.Database, work: SchedulerWork, workflow: string, now: number): RunProjection | undefined {
  const root = schedulerRoot(db);
  if (!root || !observeSchedulerClock(db, now) || root.scope.workflowId !== workflow ||
      work.actor.role !== "OWNER" || work.actor.grantActive !== true ||
      !runtimeAdmission(root.contract, work.actor.contract, true).ok ||
      !scheduledFlagsAllow(schedulerFlags(work.actor), "EXECUTION") || effectiveSession(db) ||
      !resourceAdmission({...work.actor.resources,
        manualDemand: work.actor.resources.manualDemand || schedulerManualDemand(db, workflow, now)}).ok)
    return undefined;
  return activeSchedulerRun(db,work.runId,now);
}

export function activeSchedulerRun(db: Database.Database, runId: string, now: number): RunProjection | undefined {
  const row = db.prepare(`SELECT r.body,o.schedule_id,o.business_date,o.revision,o.policy_digest FROM scheduler_runs r JOIN scheduler_occurrences o USING(run_id)
    JOIN scheduler_policies p USING(schedule_id) WHERE r.run_id=? AND r.status='ACTIVE' AND p.status='ACTIVE'`)
    .get(runId) as {body:string;schedule_id:string;business_date:string;revision:number;policy_digest:string} | undefined;
  if (!row) return undefined;
  const run = JSON.parse(row.body) as RunProjection;
  if (run.runId !== runId || run.status !== "ACTIVE" || run.businessDate !== row.business_date ||
      run.snapshot.scheduleId !== row.schedule_id || run.snapshot.revision !== row.revision ||
      run.snapshotDigest !== row.policy_digest || commandDigest(run.snapshot) !== row.policy_digest ||
      run.occurrence !== occurrenceKey(row.schedule_id,row.business_date)) return undefined;
  const window = dayWindow(row.business_date,run.snapshot.startMinute);
  return run.dueMs === window.dueMs && run.deadlineMs === window.deadlineMs && now >= window.dueMs && now < window.deadlineMs
    ? run : undefined;
}

type ControlCommand = Exclude<CoreCommand, {type:"RESERVE_PUBLICATION"|"RECORD_DISPATCH"|"OBSERVE_EFFECT"|"RECORD_RECEIPT"}>;
export function executeSchedulerControl(db: Database.Database, actor: SchedulerActor, command: ControlCommand, now = Date.now()): Decision<string> {
  if (command.type !== "CREATE_SCHEDULE" && command.type !== "EDIT_SCHEDULE" && command.type !== "CONTROL_SCHEDULE" &&
      command.type !== "OCCUR" && command.type !== "TRANSITION_RUN" && command.type !== "CLOSE_RUN" &&
      command.type !== "FINALIZE_RUN") return reject("ACTION_NOT_AUTHORIZED");
  return db.transaction(() => applySchedulerCommand(db, command, actor, now, {maintenance: !!effectiveSession(db)})).immediate();
}

export function createScheduledJob(db: Database.Database, work: SchedulerJob, item: JobInput, now = Date.now()): CoordinatorJob | null {
  const root = schedulerRoot(db);
  if (!root) return null;
  return db.transaction(() => {
    const run = schedulerWorkRun(db, work, root.scope.workflowId, now);
    const video = root.scope.workflowId === BBC_WORKFLOW_ID ? bbcVideoId(item.job_key) : item.job_key;
    if (!run || !video || work.source.videoId !== video || !run.snapshot.allowedChannelIds.includes(work.source.channelId) ||
        !sourceAdmission(work.source, {startMs: run.deadlineMs-86_400_000, deadlineMs: run.deadlineMs}, now).ok ||
        work.actor.materialLookup.checked !== true || work.actor.materialLookup.existingVideoIds.includes(video)) return null;
    const prior = db.prepare(`SELECT j.job_id,x.run_id FROM coordinator_jobs j LEFT JOIN scheduler_run_jobs x USING(job_id)
      WHERE j.workflow_id=? AND j.job_key IN (?,?)`).get(root.scope.workflowId, video, `bbc-${video}`) as
      {job_id:string;run_id:string|null} | undefined;
    if (prior) return prior.run_id === work.runId ? getJob(db, prior.job_id) ?? null : null;
    const {jobs, newly_created_job_keys} = createJobs(db, root.scope.workflowId, [item], now);
    const job = jobs[0];
    if (!job || !newly_created_job_keys.length) throw Error("SCHEDULER_JOB_IDENTITY_CONFLICT");
    db.prepare("UPDATE coordinator_jobs SET lane='SCHEDULED' WHERE job_id=?").run(job.job_id);
    db.prepare("INSERT INTO scheduler_run_jobs VALUES(?,?,?)").run(job.job_id, work.runId, JSON.stringify(work.source));
    return job;
  }).immediate();
}
const BBC_DISCOVERY_SWEEP_LEASE_MS=5*60_000;

export function createJobs(db: Database.Database, workflowId: string, items: Array<{job_key:string;title:string;stage?:string;priority?:number;max_attempts?:number;checkpoint?:Record<string,unknown>}>, now = Date.now(), discoverySweep?:BbcDiscoverySweep,requireSweepForNewDuringDrain=false,dateRange?:YoutubeDateRange,requestWorkerId?:string,contentSources?:ReadonlyMap<string,AuthenticSource>,trustedChannelAdmission=false):CreateJobsResult {
  if(dateRange){if(workflowId!==BBC_WORKFLOW_ID||!discoverySweep||!requireSweepForNewDuringDrain)throw Error("COORDINATOR_DATE_RANGE_INVALID");youtubeDateBounds(dateRange,now);}
  const eligible=(checkpoint:Record<string,unknown>|undefined,jobKey:string)=>{
    const channel=productionYoutubeChannels(db,now).find(c=>c.id===checkpoint?.source_channel_id);
    return Boolean(channel&&youtubeCandidateAllowed(channel,checkpoint,bbcVideoId(jobKey)??jobKey,now,youtubeDiscoveryPolicy().retention_days,dateRange));
  };
  const definition = workflow(db,workflowId), stages = new Set(definition.stages.map(x=>x.id));
  if (items.length > 500) throw new Error("COORDINATOR_JOB_BATCH_LIMIT");
  const insert = db.prepare(`INSERT INTO coordinator_jobs(job_id,workflow_id,job_key,title,stage,status,priority,max_attempts,required_capabilities_json,available_at_ms,checkpoint_json,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,?,'PENDING',?,?,?,?,?,?,?) ON CONFLICT(workflow_id,job_key) DO NOTHING`);
  const rows: CoordinatorJob[] = [],newlyCreated:string[]=[];
  const tx = db.transaction(() => {
    if(requestWorkerId!==undefined&&!discoverySweep)assertAdmission(db,requestWorkerId);
    if(workflowId===BBC_WORKFLOW_ID){
      const state=db.prepare("SELECT phase,discovery_sweep_id,discovery_worker_id,discovery_agent_slot,discovery_lease_until_ms FROM coordinator_bbc_batch_state WHERE id=1").get() as {phase:string;discovery_sweep_id:string|null;discovery_worker_id:string|null;discovery_agent_slot:number|null;discovery_lease_until_ms:number|null};
      if(discoverySweep){
        if(state.discovery_sweep_id!==discoverySweep.sweep_id||state.discovery_worker_id!==discoverySweep.worker_id||state.discovery_agent_slot!==discoverySweep.agent_slot||!state.discovery_lease_until_ms||state.discovery_lease_until_ms<=now)throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_LOST");
      }
      if(state.discovery_sweep_id&&state.discovery_lease_until_ms&&state.discovery_lease_until_ms>now&&requireSweepForNewDuringDrain&&!discoverySweep)
        throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_REQUIRED");
    }
    for (const item of items) {
      const stage = item.stage ?? definition.stages[0]!.id;
      if (!JOB_KEY_PATTERN.test(item.job_key) || !item.title.trim() || item.title.length > 500 || !stages.has(stage) ||
          (item.priority !== undefined && (!Number.isInteger(item.priority) || item.priority < -1000 || item.priority > 1000)) ||
          (item.max_attempts !== undefined && (!Number.isInteger(item.max_attempts) || item.max_attempts < 1 || item.max_attempts > 20))) throw new Error("COORDINATOR_JOB_INPUT_INVALID");
      if(dateRange&&!eligible(item.checkpoint,item.job_key))continue;
      if(isContentWorkflow(workflowId)){
        const parsed=contentIdentity(item.checkpoint?.content_identity);
        if(parsed.workflowId!==workflowId||parsed.jobKey!==item.job_key||stage!==definition.stages[0]!.id)throw Error("CONTENT_JOB_IDENTITY_INVALID");
        if(workflowId==="authentic-content-v1"&&requestWorkerId!==undefined){
          const source=contentSources?.get(parsed.identity.sourceId);
          if(!source)throw Error("CONTENT_SOURCE_NOT_ADMITTED");
          const candidate=validateAuthenticCandidate(source,parsed.identity,item.checkpoint?.source_candidate,now);
          if(candidate.title!==item.title)throw Error("CONTENT_SOURCE_TITLE_MISMATCH");
          const existing=db.prepare("SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(workflowId,item.job_key);
          if(!existing){
            const start=Math.floor((now+8*3600000)/86400000)*86400000-8*3600000;
            const count=db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs WHERE workflow_id=? AND created_at_ms>=? AND created_at_ms<? AND json_extract(checkpoint_json,'$.content_identity.sourceId')=?").get(workflowId,start,start+86400000,source.sourceId) as {n:number};
            if(count.n>=source.dailyQuota)throw Error("CONTENT_SOURCE_DAILY_QUOTA");
          }
        }
      }
      const videoId=workflowId===BBC_WORKFLOW_ID?bbcVideoId(item.job_key):undefined;
      const jobKey=videoId??item.job_key;
      if (schedulerRoot(db) && db.prepare("SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND job_key IN (?,?) AND lane='SCHEDULED'")
        .get(workflowId, jobKey, videoId ? `bbc-${videoId}` : jobKey)) throw Error("COORDINATOR_JOB_LANE_CONFLICT");
      if(workflowId===BBC_WORKFLOW_ID){
        if(videoId){
          const alias=db.prepare("SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_key IN (?,?) LIMIT 1").get(workflowId,videoId,`bbc-${videoId}`) as Record<string,unknown>|undefined;
          if(alias){
            // A recent, verified channel listing reactivates a formerly deferred item.
            if(requireSweepForNewDuringDrain&&eligible(item.checkpoint,item.job_key)&&youtubeJobAdmissionAllowed(db,String(alias.job_id),videoId,item.checkpoint?.source_channel_id,now)){
              const existing=decodeJob(alias);
              const source=existing.checkpoint.source_channel_id;
              if(source===undefined||source===item.checkpoint?.source_channel_id){
                // Backfill discovery provenance only for untouched deferred jobs.
                const deferred=db.prepare("SELECT 1 FROM coordinator_bbc_deferred_jobs WHERE job_id=?").get(alias.job_id);
                if(deferred&&existing.stage==="DISCOVERY"&&existing.attempt===0){
                  const checkpoint={...existing.checkpoint,source_channel_id:item.checkpoint?.source_channel_id,source_channel_name:item.checkpoint?.source_channel_name,published_at:item.checkpoint?.published_at,published_at_precision:item.checkpoint?.published_at_precision,...(dateRange?{requested_date_range:dateRange}:{})};
                  db.prepare("UPDATE coordinator_jobs SET checkpoint_json=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(checkpoint),now,alias.job_id);
                  alias.checkpoint_json=JSON.stringify(checkpoint);
                  alias.updated_at_ms=now;
                }
                db.prepare("DELETE FROM coordinator_bbc_deferred_jobs WHERE job_id=?").run(alias.job_id);
              }
            }
            rows.push(decodeJob(alias));continue;
          }
        }
      }
      // The public BBC creation path must never recreate historical/undated jobs.
      if(workflowId===BBC_WORKFLOW_ID&&requireSweepForNewDuringDrain&&!eligible(item.checkpoint,item.job_key))continue;
      const stageDefinition = definition.stages.find(x=>x.id===stage)!;
      const jobId = randomUUID();
      const extended=workflowId===BBC_WORKFLOW_ID&&item.checkpoint?.source_channel_id!==undefined&&!YOUTUBE_CHANNELS.some(c=>c.id===item.checkpoint?.source_channel_id);
      if(extended&&(!(trustedChannelAdmission||(requireSweepForNewDuringDrain&&discoverySweep))||!videoId||stage!=="DISCOVERY"||!reserveYoutubeAdmission(db,jobId,videoId,item.checkpoint?.source_channel_id,now)))continue;
      const autonomousMetadata=trustedChannelAdmission?Object.fromEntries(["autonomous_schedule_id","autonomous_run_id","auto_publish_requested","discovery_mode","admitted_by"].filter(k=>item.checkpoint?.[k]!==undefined).map(k=>[k,item.checkpoint![k]])):{};
      const initialCheckpoint=extended?{source_url:"https://www.youtube.com/watch?v="+videoId,source_channel_id:item.checkpoint!.source_channel_id,source_channel_name:productionYoutubeChannels(db,now).find(c=>c.id===item.checkpoint!.source_channel_id)?.name,published_at:item.checkpoint!.published_at,published_at_precision:"estimated",live_status:item.checkpoint!.live_status,...autonomousMetadata}:item.checkpoint;
      const result = insert.run(jobId,workflowId,jobKey,item.title,stage,item.priority??0,item.max_attempts??4,
        JSON.stringify(stageDefinition.required_capabilities),now,JSON.stringify({...initialCheckpoint,...(dateRange?{requested_date_range:dateRange}:{})}),now,now);
      const row = db.prepare("SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(workflowId,jobKey) as Record<string,unknown>;
      rows.push(decodeJob(row));
      if (result.changes) {
        newlyCreated.push(jobKey);
        event(db,{workflow_id:workflowId,job_id:jobId,event_type:"JOB_CREATED",payload:{job_key:jobKey,stage},now});
      }
    }
    if(workflowId===BBC_WORKFLOW_ID&&discoverySweep&&newlyCreated.length){
      const changed=db.prepare(`UPDATE coordinator_bbc_batch_state SET discovery_created_count=discovery_created_count+?,updated_at_ms=?
        WHERE id=1 AND phase='DRAIN_STARTED_AND_NEW' AND discovery_sweep_id=? AND discovery_worker_id=? AND discovery_agent_slot=? AND discovery_lease_until_ms>?`)
        .run(newlyCreated.length,now,discoverySweep.sweep_id,discoverySweep.worker_id,discoverySweep.agent_slot,now).changes;
      if(changed!==1)throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_LOST");
    }
  });
  tx.immediate();
  return {jobs:rows,newly_created_job_keys:newlyCreated};
}

function bbcActiveCounts(db:Database.Database){
  const row=db.prepare(`SELECT
    SUM(CASE WHEN j.status IN ('PENDING','RETRYABLE') THEN 1 ELSE 0 END) AS pending_or_retryable,
    SUM(CASE WHEN j.status='RUNNING' THEN 1 ELSE 0 END) AS running
    FROM coordinator_jobs j LEFT JOIN coordinator_bbc_deferred_jobs d ON d.job_id=j.job_id
    WHERE j.workflow_id=? AND d.job_id IS NULL AND j.status IN ('PENDING','RETRYABLE','RUNNING')`).get(BBC_WORKFLOW_ID) as {pending_or_retryable:number|null;running:number|null};
  return {pending_or_retryable:Number(row.pending_or_retryable??0),running:Number(row.running??0)};
}
export function getBbcBatchState(db:Database.Database){
  const row=db.prepare("SELECT phase,baseline_cutoff_ms,discovery_sweep_id,discovery_worker_id,discovery_agent_slot,discovery_lease_until_ms,discovery_created_count,updated_at_ms FROM coordinator_bbc_batch_state WHERE id=1").get() as {phase:string;baseline_cutoff_ms:number;discovery_sweep_id:string|null;discovery_worker_id:string|null;discovery_agent_slot:number|null;discovery_lease_until_ms:number|null;discovery_created_count:number;updated_at_ms:number};
  const active=bbcActiveCounts(db);
  const deferred=Number((db.prepare(`SELECT COUNT(*) AS count FROM coordinator_jobs j JOIN coordinator_bbc_deferred_jobs d ON d.job_id=j.job_id
    WHERE j.status IN ('PENDING','RETRYABLE')`).get() as {count:number}).count);
  return {phase:row.phase,baseline_cutoff_ms:row.baseline_cutoff_ms,active_pending_or_retryable:active.pending_or_retryable,active_running:active.running,
    deferred_pending_or_retryable:deferred,discovery_in_progress:Boolean(row.discovery_sweep_id&&row.discovery_lease_until_ms&&row.discovery_lease_until_ms>Date.now()),
    discovery_created_count:row.discovery_created_count,updated_at_ms:row.updated_at_ms};
}
export function beginBbcDiscoverySweep(db:Database.Database,workerId:string,agentSlot=1,now=Date.now()){
  validateAgentSlot(agentSlot);
  const discoveryPolicy=youtubeDiscoveryPolicy();
  return db.transaction(()=>{
    assertAdmission(db,workerId);
    const row=db.prepare("SELECT phase,discovery_sweep_id,discovery_lease_until_ms FROM coordinator_bbc_batch_state WHERE id=1").get() as {phase:string;discovery_sweep_id:string|null;discovery_lease_until_ms:number|null};
    // BACKLOG is idle state, not a terminal discovery state.
    if(row.discovery_sweep_id&&row.discovery_lease_until_ms&&row.discovery_lease_until_ms>now)return {acquired:false,reason:"DISCOVERY_SWEEP_IN_PROGRESS",phase:row.phase};
    const sweepId=randomUUID();
    db.prepare(`UPDATE coordinator_bbc_batch_state SET phase='DRAIN_STARTED_AND_NEW',discovery_sweep_id=?,discovery_worker_id=?,discovery_agent_slot=?,discovery_lease_until_ms=?,discovery_created_count=0,updated_at_ms=? WHERE id=1`)
      .run(sweepId,workerId,agentSlot,now+BBC_DISCOVERY_SWEEP_LEASE_MS,now);
    event(db,{workflow_id:BBC_WORKFLOW_ID,worker_id:workerId,event_type:"BBC_DISCOVERY_SWEEP_STARTED",payload:{agent_slot:agentSlot,sweep_id:sweepId},now});
    return {acquired:true,sweep_id:sweepId,phase:"DRAIN_STARTED_AND_NEW",lease_until_ms:now+BBC_DISCOVERY_SWEEP_LEASE_MS,discovery_policy:discoveryPolicy,production_channels:productionYoutubeChannels(db,now)};
  }).immediate();
}
export function renewBbcDiscoverySweep(db:Database.Database,workerId:string,agentSlot:number,sweepId:string,now=Date.now()){
  validateAgentSlot(agentSlot);
  const changed=db.prepare(`UPDATE coordinator_bbc_batch_state SET discovery_lease_until_ms=?,updated_at_ms=?
    WHERE id=1 AND phase='DRAIN_STARTED_AND_NEW' AND discovery_sweep_id=? AND discovery_worker_id=? AND discovery_agent_slot=? AND discovery_lease_until_ms>?`)
    .run(now+BBC_DISCOVERY_SWEEP_LEASE_MS,now,sweepId,workerId,agentSlot,now).changes;
  if(changed!==1)throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_LOST");
  return {sweep_id:sweepId,lease_until_ms:now+BBC_DISCOVERY_SWEEP_LEASE_MS};
}
export function finishBbcDiscoverySweep(db:Database.Database,workerId:string,agentSlot:number,sweepId:string,scanComplete:boolean,now=Date.now()){
  validateAgentSlot(agentSlot);
  return db.transaction(()=>{
    const row=db.prepare("SELECT phase,discovery_lease_until_ms,discovery_created_count FROM coordinator_bbc_batch_state WHERE id=1 AND discovery_sweep_id=? AND discovery_worker_id=? AND discovery_agent_slot=?")
      .get(sweepId,workerId,agentSlot) as {phase:string;discovery_lease_until_ms:number|null;discovery_created_count:number}|undefined;
    if(!row||!row.discovery_lease_until_ms||row.discovery_lease_until_ms<=now)throw new Error("COORDINATOR_BBC_DISCOVERY_SWEEP_LOST");
    let phase=row.phase;
    const active=bbcActiveCounts(db),activeCount=active.pending_or_retryable+active.running;
    if(scanComplete&&phase==="DRAIN_STARTED_AND_NEW"&&row.discovery_created_count===0&&activeCount===0){
      phase="BACKLOG";
      event(db,{workflow_id:BBC_WORKFLOW_ID,worker_id:workerId,event_type:"BBC_BATCH_BACKLOG_ENABLED",payload:{sweep_id:sweepId},now});
    }
    db.prepare(`UPDATE coordinator_bbc_batch_state SET phase=?,discovery_sweep_id=NULL,discovery_worker_id=NULL,discovery_agent_slot=NULL,discovery_lease_until_ms=NULL,discovery_created_count=0,updated_at_ms=? WHERE id=1`)
      .run(phase,now);
    event(db,{workflow_id:BBC_WORKFLOW_ID,worker_id:workerId,event_type:"BBC_DISCOVERY_SWEEP_FINISHED",payload:{agent_slot:agentSlot,sweep_id:sweepId,scan_complete:scanComplete,created_count:row.discovery_created_count,phase,active_count:activeCount},now});
    return {...getBbcBatchState(db),phase,scan_complete:scanComplete,created_count:row.discovery_created_count,active_count:activeCount};
  }).immediate();
}

function recoveryStatus(db:Database.Database,jobId:string,fencingToken:number):RecoveryStatus|undefined {
  return (db.prepare("SELECT original_status FROM coordinator_bbc_recovery_leases WHERE job_id=? AND fencing_token=?").get(jobId,fencingToken) as {original_status:RecoveryStatus}|undefined)?.original_status;
}
function clearRecovery(db:Database.Database,jobId:string,fencingToken:number) {
  db.prepare("DELETE FROM coordinator_bbc_recovery_leases WHERE job_id=? AND fencing_token=?").run(jobId,fencingToken);
}
function assertRecoveryEvidence(db:Database.Database,jobId:string,lease:Lease) {
  if(!recoveryStatus(db,jobId,lease.fencing_token))return;
  const receipts=db.prepare("SELECT payload_json FROM coordinator_quality_receipts WHERE job_id=? AND fencing_token=? AND producer_worker_id=? AND receipt_type='recovery_review'").all(jobId,lease.fencing_token,lease.worker_id) as Array<{payload_json:string}>;
  if(!receipts.some(r=>{const p=JSON.parse(r.payload_json);return p.resolved===true&&Array.isArray(p.evidence)&&p.evidence.length>0;}))throw new Error("COORDINATOR_RECOVERY_EVIDENCE_REQUIRED");
}
function recoverExpired(db: Database.Database, now: number) {
  const expired = fixedStatement(db,"SELECT job_id,workflow_id,lease_owner,fencing_token,attempt,max_attempts FROM coordinator_jobs WHERE status='RUNNING' AND (lease_until_ms IS NULL OR lease_until_ms<=?)").all(now) as Array<{job_id:string;workflow_id:string;lease_owner:string|null;fencing_token:number;attempt:number;max_attempts:number}>;
  for (const job of expired) {
    const status = recoveryStatus(db,job.job_id,job.fencing_token) ?? (job.attempt >= job.max_attempts ? "FAILED" : "RETRYABLE");
    const backoff = Math.min(60 * 60_000, 1000 * 2 ** Math.min(job.attempt, 12));
    db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND status='RUNNING' AND (lease_until_ms IS NULL OR lease_until_ms<=?)")
      .run(status,now+(status==="RETRYABLE"?backoff:0),now,job.job_id,now);
    clearRecovery(db,job.job_id,job.fencing_token);
    event(db,{workflow_id:job.workflow_id,job_id:job.job_id,...(job.lease_owner?{worker_id:job.lease_owner}:{}),event_type:"LEASE_EXPIRED",fencing_token:job.fencing_token,payload:{status},now});
  }
}

// Slot occupancy is derived from current fenced leases, never from stale slot rows.
export function getBbcWorkerPool(db: Database.Database, workerId: string, now=Date.now()): WorkerPoolSnapshot {
  const active=fixedStatement(db,`SELECT j.job_id,j.stage,COALESCE(s.agent_slot,1) AS agent_slot
    FROM coordinator_jobs j LEFT JOIN coordinator_bbc_agent_slots s ON s.job_id=j.job_id
      AND s.worker_id=j.lease_owner AND s.fencing_token=j.fencing_token
    WHERE j.workflow_id IN (?,?,?) AND j.lease_owner=? AND j.status='RUNNING' AND j.lease_until_ms>?
    ORDER BY agent_slot,j.job_id`).all(BBC_WORKFLOW_ID,...CONTENT_WORKFLOWS,workerId,now) as LiveAgentLease[];
  return {...BBC_WORKER_POOL,active,active_count:active.length};
}

// Logical routing isolation within a shared Worker credential, not a new authentication boundary.
// Existing pre-upgrade leases and clients are assigned slot 1.
export function assertBbcAgentSlot(db:Database.Database,jobId:string,workerId:string,fencingToken:number,agentSlot:number) {
  validateAgentSlot(agentSlot);
  const row=db.prepare(`SELECT j.workflow_id,s.agent_slot FROM coordinator_jobs j
    LEFT JOIN coordinator_bbc_agent_slots s ON s.job_id=j.job_id AND s.worker_id=? AND s.fencing_token=?
    WHERE j.job_id=?`).get(workerId,fencingToken,jobId) as {workflow_id:string;agent_slot:number|null}|undefined;
  if(row&&pooledWorkflow(row.workflow_id) && (row.agent_slot??1)!==agentSlot) throw new Error("COORDINATOR_AGENT_SLOT_CONFLICT");
}

export function claimNextJob(db: Database.Database, workerId: string, workflowId: string, leaseMs = 300_000, now = Date.now(), jobKey?: string, agentSlot=1, recovery?:RecoveryClaim, sourceChannelId?:string, todayOnly=false, allowedStages?:readonly string[], publisherOnly=false, v3Only=false, semanticOnly=false, sourceAdmissionProtocolOrScheduled: boolean | SchedulerWork = false, scheduledArg?: SchedulerWork, autonomousFilter?: { only: true; scheduleId?: string }): CoordinatorJob | null {
  const sourceAdmissionProtocol = typeof sourceAdmissionProtocolOrScheduled === "boolean" ? sourceAdmissionProtocolOrScheduled : false;
  const scheduled = typeof sourceAdmissionProtocolOrScheduled === "object" && sourceAdmissionProtocolOrScheduled !== null ? sourceAdmissionProtocolOrScheduled : scheduledArg;
  if(todayOnly&&(workflowId!==BBC_WORKFLOW_ID||(!jobKey&&!recovery)))throw Error("COORDINATOR_TODAY_CLAIM_TARGET_REQUIRED");
  if(recovery&&(!pooledWorkflow(workflowId)||jobKey||!["REVIEW_REQUIRED","FAILED","BLOCKED"].includes(recovery.expectedStatus)))throw new Error("COORDINATOR_RECOVERY_TARGET_INVALID");
  if (!Number.isInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 3_600_000) throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  const worker = fixedStatement(db,"SELECT capabilities_json,tool_capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) as {capabilities_json:string;tool_capabilities_json:string}|undefined;
  if (!worker) throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  const capabilities = JSON.parse(worker.capabilities_json) as string[];
  const toolCapabilities=JSON.parse(worker.tool_capabilities_json) as string[];
  const isBbcWorkflow=workflowId===BBC_WORKFLOW_ID;
  const usesPool=pooledWorkflow(workflowId);
  if(sourceChannelId&&(!isBbcWorkflow||recovery||!productionYoutubeChannels(db,now).some(c=>c.enabled&&c.id===sourceChannelId)))throw Error("COORDINATOR_SOURCE_CHANNEL_INVALID");
  if(usesPool)validateAgentSlot(agentSlot);
  if (isBbcWorkflow&&!hasBbcWorkflowAccess(capabilities)) throw new Error("COORDINATOR_WORKFLOW_FORBIDDEN");
  const definition = workflow(db,workflowId);
  if (!workerCanAccessWorkflow(db,capabilities,workflowId)) throw new Error("COORDINATOR_WORKFLOW_FORBIDDEN");
  const tx = db.transaction(() => {
    const root = schedulerRoot(db);
    if (scheduled && (!schedulerWorkRun(db, scheduled, workflowId, now) ||
        !db.prepare("SELECT 1 FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) ||
        db.prepare(`SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND lane='SCHEDULED'
          AND status='RUNNING' AND lease_until_ms>? LIMIT 1`).get(workflowId,now))) return null;
    const skillFilter = scheduled?.skillDigest === undefined ? "" :
      " AND EXISTS (SELECT 1 FROM bbc_skill_bindings b WHERE b.job_id=coordinator_jobs.job_id AND b.contract_digest=?)";
    const laneFilter = scheduled
      ? " AND lane='SCHEDULED' AND EXISTS (SELECT 1 FROM scheduler_run_jobs x WHERE x.job_id=coordinator_jobs.job_id AND x.run_id=?)"+skillFilter
      : root ? " AND lane='MANUAL'" : "";
    const laneParams = scheduled ? [scheduled.runId,...(scheduled.skillDigest===undefined?[]:[scheduled.skillDigest])] : [];
    assertAdmission(db,workerId);
    recoverExpired(db,now);
    const active=usesPool?getBbcWorkerPool(db,workerId,now).active:[];
    if(usesPool&&!poolSlotAvailable(active,agentSlot))return null;
    const saturated=usesPool?saturatedPoolStages(active):[];
    const stageFilter=saturated.length?` AND stage NOT IN (${saturated.map(()=>"?").join(",")})`:"";
    // Authentic PUBLICATION is claimable only by exact job_key: the agent lease
    // is required by the server-owned authentic-publication/prepare endpoint,
    // which re-checks rights, manifest and native evidence before publishing.
    // Generic (untargeted) claims and original-content PUBLICATION stay blocked;
    // FINAL_VERIFICATION is completed server-side after readback.
    const authenticPublicationClaim=workflowId==="authentic-content-v1"&&(!!jobKey||!!recovery);
    const contentStageFilter=isContentWorkflow(workflowId)?(authenticPublicationClaim?" AND stage<>'FINAL_VERIFICATION'":" AND stage NOT IN ('PUBLICATION','FINAL_VERIFICATION')"):"";
    const paidAdmissionFilter=workflowId==="original-content-v1"&&!recovery?
      " AND (stage<>'AUDIO_GENERATION' OR EXISTS (SELECT 1 FROM coordinator_original_generation g LEFT JOIN coordinator_original_budget_ledger b USING(job_id) WHERE g.job_id=coordinator_jobs.job_id AND (g.state='COMPLETED' OR b.capture_json IS NOT NULL))"+(originalBudgetStatus(db,now).canGenerate?" OR NOT EXISTS (SELECT 1 FROM coordinator_original_generation g WHERE g.job_id=coordinator_jobs.job_id)":"")+")":"";
    const batchState=isBbcWorkflow?fixedStatement(db,"SELECT phase FROM coordinator_bbc_batch_state WHERE id=1").get() as {phase:string}:undefined;
    const deferredFilter=isBbcWorkflow?" AND NOT EXISTS (SELECT 1 FROM coordinator_bbc_deferred_jobs d WHERE d.job_id=coordinator_jobs.job_id)":"";
    const startedFirstOrder=isBbcWorkflow&&batchState?.phase==="DRAIN_STARTED_AND_NEW"?"CASE WHEN stage='DISCOVERY' AND attempt=0 THEN 1 ELSE 0 END,":"";
    const stageRank=definition.stages.map((stage,index)=>`WHEN '${stage.id}' THEN ${index+1}`).join(" ");
    // A bounded fast-lane preference inside the existing active cohort.
    // Eligible work waiting six hours outranks fresh work in that cohort.
    const agedCutoff=now-6*3600000;
    const ageOrder=isBbcWorkflow?`CASE WHEN available_at_ms<=${agedCutoff} THEN 0 ELSE 1 END,CASE WHEN available_at_ms<=${agedCutoff} THEN available_at_ms ELSE 0 END ASC,`:"";
    const captionOrder=isBbcWorkflow?"CASE WHEN json_extract(checkpoint_json,'$.v3_publisher_fallback') IS NOT 1 AND ( (json_extract(checkpoint_json,'$.v3_source_caption.source_state')='PROVIDED_EN' AND json_extract(checkpoint_json,'$.v3_source_caption.status')='AVAILABLE') OR (json_extract(checkpoint_json,'$.v3_source_caption') IS NULL AND json_extract(checkpoint_json,'$.v3_caption_hint.source_state')='PROVIDED_EN')) AND stage IN ('DOWNLOAD','CLASSIFICATION','TRANSCRIPTION') THEN 0 ELSE 1 END,":"";
    const compatibleSourceFilter=isBbcWorkflow&&!sourceAdmissionProtocol?" AND NOT EXISTS (SELECT 1 FROM coordinator_youtube_daily_admission a WHERE a.job_id=coordinator_jobs.job_id)":"";
    const sourceFilter=sourceChannelId?" AND json_extract(checkpoint_json,'$.source_channel_id')=?":"";
    const sourceParams=sourceChannelId?[sourceChannelId]:[];
    const autonomousJoinFilter=autonomousFilter?.only?" AND EXISTS (SELECT 1 FROM coordinator_autonomous_jobs aj WHERE aj.job_id=coordinator_jobs.job_id"+(autonomousFilter.scheduleId?" AND aj.schedule_id=?":"")+")":"";
    const autonomousJoinParams=autonomousFilter?.only&&autonomousFilter.scheduleId?[autonomousFilter.scheduleId]:[];
    const requestedVideo=isBbcWorkflow&&jobKey?bbcVideoId(jobKey):undefined;
    const candidates = recovery
      ? db.prepare(`SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_id=? AND status=? AND lease_owner IS NULL${laneFilter}${deferredFilter} AND NOT EXISTS (SELECT 1 FROM coordinator_publications p WHERE p.job_id=coordinator_jobs.job_id AND p.state<>'PERMANENT_FAILURE')${stageFilter}${compatibleSourceFilter}`).all(workflowId,recovery.jobId,recovery.expectedStatus,...laneParams,...saturated) as Array<Record<string,unknown>>
      : jobKey
      ? db.prepare(`SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_key IN (?,?) AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=?${laneFilter}${stageFilter}${contentStageFilter}${paidAdmissionFilter}${deferredFilter}${sourceFilter}${compatibleSourceFilter}${autonomousJoinFilter}`).all(workflowId,requestedVideo??jobKey,requestedVideo?`bbc-${requestedVideo}`:jobKey,now,...laneParams,...saturated,...sourceParams,...autonomousJoinParams) as Array<Record<string,unknown>>
      : db.prepare(`SELECT * FROM coordinator_jobs WHERE workflow_id=? AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=?${laneFilter}${stageFilter}${contentStageFilter}${paidAdmissionFilter}${deferredFilter}${sourceFilter}${compatibleSourceFilter}${autonomousJoinFilter}
        ORDER BY ${startedFirstOrder}${ageOrder}priority DESC,CASE stage ${stageRank} ELSE 0 END DESC,${captionOrder}CASE status WHEN 'RETRYABLE' THEN 0 ELSE 1 END,updated_at_ms ASC,job_id ASC LIMIT 100`).all(workflowId,now,...laneParams,...saturated,...sourceParams,...autonomousJoinParams) as Array<Record<string,unknown>>;
    const job = candidates.find(row => {
      if(workflowId==="original-content-v1"&&row.stage==="AUDIO_GENERATION"){
        const generation=db.prepare("SELECT g.state,b.capture_json FROM coordinator_original_generation g LEFT JOIN coordinator_original_budget_ledger b USING(job_id) WHERE g.job_id=?").get(row.job_id) as {state:string;capture_json:string|null}|undefined;
        if(generation?.state==="STARTED"&&!generation.capture_json&&!recovery)return false;
        if(!generation&&!originalBudgetStatus(db,now).canGenerate)return false;
      }
      if(isContentWorkflow(workflowId)&&["PUBLICATION","FINAL_VERIFICATION"].includes(String(row.stage))&&!(authenticPublicationClaim&&row.stage==="PUBLICATION"))return false;
      if(allowedStages&&!allowedStages.includes(String(row.stage)))return false;
      const checkpoint=JSON.parse(String(row.checkpoint_json)) as Record<string,unknown>;
      if(v3Only&&checkpoint.quality_pipeline_version!==3)return false;
      const completeAsr=row.stage==="TRANSCRIPTION"&&hasFullAsrEvidence(db,String(row.job_id),checkpoint);
      if(semanticOnly&&(!isBbcWorkflow||checkpoint.quality_pipeline_version!==3||!["TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"].includes(String(row.stage))||row.stage==="TRANSCRIPTION"&&!completeAsr))return false;
      if(publisherOnly&&row.stage==="TRANSCRIPTION"){
        const hint=v3Object(checkpoint.v3_caption_hint),caption=v3Object(checkpoint.v3_source_caption);
        if(checkpoint.quality_pipeline_version!==3||checkpoint.v3_publisher_fallback===true||checkpoint.v3_transcript_path==="ASR"||
          !(caption.source_state==="PROVIDED_EN"&&caption.status==="AVAILABLE"||!checkpoint.v3_source_caption&&hint.source_state==="PROVIDED_EN"&&hint.status==="READY"))return false;
      }
      if(isBbcWorkflow&&!youtubeJobAdmissionAllowed(db,String(row.job_id),bbcVideoId(String(row.job_key))??String(row.job_key),checkpoint.source_channel_id,now))return false;
      if(todayOnly&&!(isOriginalJob(String(row.job_key),checkpoint)?originalBusinessDateInWindow(checkpoint,now):isYoutubeDiscoveryInRange(checkpoint,now,resolveYoutubeDateRange("today",undefined,undefined,now),productionYoutubeChannels(db,now))))return false;
      const migration=checkpoint.migration_provenance as Record<string,unknown>|undefined;
      if(checkpoint.reconciliation_required===true||migration?.reconciliation_required===true)return false;
      if(isBbcWorkflow&&toolCapabilities.some(capability=>BBC_GRANULAR_CAPABILITIES.has(capability))){
        let requirements=BBC_STAGE_CAPABILITIES[String(row.stage)]??[];
        if(row.stage==="TRANSCRIPTION")requirements=[["artifact.read"],["artifact.write"],...(completeAsr?[["asr.semantic_review","asr.correction","asr"]]:[["asr.transcribe","asr"]])];
        if(!requirements.every(group=>group.some(capability=>toolCapabilities.includes(capability))))return false;
      }
      return isBbcWorkflow || (workflowId==="authentic-content-v1"&&hasBbcWorkflowAccess(capabilities)) || JSON.parse(String(row.required_capabilities_json)).every((capability:string)=>capabilities.includes(capability));
    });
    if (!job) return null;
    const stageDefinition = definition.stages.find(stage=>stage.id===job.stage);
    if (!stageDefinition) throw new Error("COORDINATOR_JOB_STAGE_INVALID");
    const fencingToken = Number(job.fencing_token)+1, leaseUntil = now+leaseMs;
    const changed = fixedStatement(db,`UPDATE coordinator_jobs SET status='RUNNING',attempt=attempt+?,lease_owner=?,lease_until_ms=?,fencing_token=?,updated_at_ms=?
      WHERE job_id=? AND status=? AND fencing_token=?`)
      .run(recovery?0:1,workerId,leaseUntil,fencingToken,now,job.job_id,job.status,job.fencing_token).changes;
    if (changed !== 1) throw new Error("COORDINATOR_CLAIM_CONFLICT");
    if(usesPool)fixedStatement(db,`INSERT INTO coordinator_bbc_agent_slots(job_id,worker_id,agent_slot,fencing_token)
      VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET worker_id=excluded.worker_id,agent_slot=excluded.agent_slot,fencing_token=excluded.fencing_token`)
      .run(job.job_id,workerId,agentSlot,fencingToken);
    if(recovery)fixedStatement(db,"INSERT INTO coordinator_bbc_recovery_leases(job_id,fencing_token,original_status) VALUES(?,?,?) ON CONFLICT(job_id) DO UPDATE SET fencing_token=excluded.fencing_token,original_status=excluded.original_status").run(job.job_id,fencingToken,recovery.expectedStatus);
    event(db,{workflow_id:workflowId,job_id:String(job.job_id),worker_id:workerId,event_type:recovery?"RECOVERY_LEASE_CLAIMED":"JOB_CLAIMED",fencing_token:fencingToken,payload:{lease_until_ms:leaseUntil,stage:job.stage,...(usesPool?{agent_slot:agentSlot}:{})},now});
    const claimed=decodeJob(fixedStatement(db,"SELECT * FROM coordinator_jobs WHERE job_id=?").get(job.job_id) as Record<string,unknown>);
    return usesPool?{...claimed,agent_slot:agentSlot}:claimed;
  });
  return tx.immediate();
}

/** Diagnose why a targeted claim returned null, so agents do not guess.
 * Returns a stable reason code; never grants anything by itself. */
export function claimFailureReason(db:Database.Database,workerId:string,workflowId:string,jobKey?:string,allowedStages?:readonly string[],agentSlot=1,now=Date.now()):string{
  const worker=db.prepare("SELECT capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) as {capabilities_json:string}|undefined;
  if(!worker)return "COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED";
  const capabilities=JSON.parse(worker.capabilities_json) as string[];
  if(!workerCanAccessWorkflow(db,capabilities,workflowId))return "COORDINATOR_WORKFLOW_FORBIDDEN";
  if(pooledWorkflow(workflowId)&&!poolSlotAvailable(getBbcWorkerPool(db,workerId,now).active,agentSlot))return "COORDINATOR_AGENT_SLOT_OCCUPIED";
  if(!jobKey)return "COORDINATOR_NO_CLAIMABLE_JOB";
  const row=db.prepare("SELECT stage,status,lease_owner,lease_until_ms,available_at_ms,required_capabilities_json FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(workflowId,jobKey) as {stage:string;status:string;lease_owner:string|null;lease_until_ms:number|null;available_at_ms:number;required_capabilities_json:string}|undefined;
  if(!row)return "COORDINATOR_JOB_NOT_FOUND";
  if(allowedStages&&!allowedStages.includes(row.stage))return "COORDINATOR_STAGE_MISMATCH:"+row.stage;
  if(isContentWorkflow(workflowId)&&(row.stage==="FINAL_VERIFICATION"||(row.stage==="PUBLICATION"&&workflowId!=="authentic-content-v1")))return "CONTENT_PUBLICATION_NOT_CLAIMABLE:"+row.stage;
  if(row.lease_owner&&row.lease_until_ms!==null&&row.lease_until_ms>now)return "COORDINATOR_LEASE_HELD";
  if(!["PENDING","RETRYABLE"].includes(row.status))return "COORDINATOR_STATUS_NOT_CLAIMABLE:"+row.status;
  if(row.available_at_ms>now)return "COORDINATOR_JOB_NOT_YET_AVAILABLE";
  const required=JSON.parse(row.required_capabilities_json) as string[];
  const authenticAgent=workflowId==="authentic-content-v1"&&hasBbcWorkflowAccess(capabilities);
  if(!authenticAgent&&workflowId!==BBC_WORKFLOW_ID&&!required.every(c=>capabilities.includes(c)))
    return "COORDINATOR_CAPABILITY_MISSING:"+required.filter(c=>!capabilities.includes(c)).join(",");
  return "COORDINATOR_NO_CLAIMABLE_JOB";
}

export function renewLease(db: Database.Database, jobId: string, lease: Lease, leaseMs?: number, now = Date.now()) {
  const job=getJob(db,jobId);
  if(job?.workflow_id===BBC_WORKFLOW_ID&&!youtubeJobAdmissionAllowed(db,jobId,bbcVideoId(job.job_key)??job.job_key,job.checkpoint.source_channel_id,now))throw Error("YOUTUBE_ADMISSION_REQUIRED");
  if (leaseMs !== undefined && (!Number.isInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 3_600_000)) throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  const prior = db.prepare(`SELECT payload_json,occurred_at_ms FROM coordinator_events
    WHERE job_id=? AND worker_id=? AND fencing_token=? AND event_type IN ('JOB_CLAIMED','RECOVERY_LEASE_CLAIMED','LEASE_RENEWED')
    ORDER BY occurred_at_ms DESC,rowid DESC LIMIT 1`).get(jobId,lease.worker_id,lease.fencing_token) as {payload_json:string;occurred_at_ms:number}|undefined;
  const priorUntil = prior ? Number((JSON.parse(prior.payload_json) as Record<string,unknown>).lease_until_ms) : NaN;
  const inheritedLeaseMs = prior && Number.isSafeInteger(priorUntil) && priorUntil > prior.occurred_at_ms ? priorUntil-prior.occurred_at_ms : 300_000;
  const effectiveLeaseMs = Math.max(leaseMs ?? inheritedLeaseMs,inheritedLeaseMs);
  if (!Number.isInteger(effectiveLeaseMs) || effectiveLeaseMs < 30_000 || effectiveLeaseMs > 3_600_000) throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  const changed = db.prepare("UPDATE coordinator_jobs SET lease_until_ms=?,updated_at_ms=? WHERE job_id=? AND status='RUNNING' AND lease_owner=? AND fencing_token=? AND lease_until_ms>?")
    .run(now+effectiveLeaseMs,now,jobId,lease.worker_id,lease.fencing_token,now).changes;
  if (changed !== 1) throw new Error("COORDINATOR_LEASE_LOST");
  const row = db.prepare("SELECT workflow_id,stage,lease_until_ms FROM coordinator_jobs WHERE job_id=?").get(jobId) as {workflow_id:string;stage:string;lease_until_ms:number};
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"LEASE_RENEWED",fencing_token:lease.fencing_token,payload:{lease_until_ms:row.lease_until_ms},now});
  return { job_id:jobId,worker_id:lease.worker_id,fencing_token:lease.fencing_token,lease_until_ms:row.lease_until_ms,stage:row.stage };
}

export function releaseLease(db: Database.Database, jobId: string, lease: Lease, now = Date.now()) {
  const row = assertLease(db,jobId,lease,now);
  const original=recoveryStatus(db,jobId,lease.fencing_token);
  db.transaction(()=>{
    db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE job_id=? AND fencing_token=?").run(original??"PENDING",now,jobId,lease.fencing_token);
    clearRecovery(db,jobId,lease.fencing_token);
  }).immediate();
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"LEASE_RELEASED",fencing_token:lease.fencing_token,now});
  return {job_id:jobId,released:true};
}

/** Opt-in V3 gates. Existing held and already-started V2 jobs retain their original contract. */
const v3Object=(value:unknown):Record<string,any>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,any>:{};
function v3Ref(db:Database.Database,jobId:string,type:string,sha:unknown,dependency:unknown){
  return typeof sha==="string"&&HASH.test(sha)&&typeof dependency==="string"&&!!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND artifact_type=? AND sha256=? AND dependency_hash=? LIMIT 1").get(jobId,type,sha,dependency);
}
function hasFullAsrEvidence(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>,requirePath=true){
  if(requirePath&&(checkpoint.quality_pipeline_version!==3||checkpoint.v3_transcript_path!=="ASR"))return false;
  const h=v3Object(checkpoint.hashes),a=v3Object(checkpoint.v3_full_asr),p=v3Object(checkpoint.v3_preflight);
  const windows=Array.isArray(a.windows)?a.windows:[],duration=p.duration_ms;
  return Number.isSafeInteger(duration)&&duration>=1000&&duration<=21600000&&a.duration_ms===duration&&a.media_sha256===h.media&&a.decoded_coverage==="full"&&
    v3Ref(db,jobId,"asr_candidate",a.sha256,h.media)&&windows.length===Math.ceil(duration/120000)&&
    windows.every((w:any,i:number)=>w&&w.window_index===i&&w.start_ms===Math.max(0,i*120000-2000)&&w.end_ms===Math.min((i+1)*120000,duration)&&
      Number.isSafeInteger(w.decoded_ms)&&w.decoded_ms>=w.end_ms-w.start_ms-100&&v3Ref(db,jobId,"v3_full_asr_window",w.sha256,h.media));
}
function assertV3Early(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>){
  const h=v3Object(checkpoint.hashes),p=v3Object(checkpoint.v3_preflight),c=v3Object(checkpoint.v3_source_caption);
  if(p.status!=="READY"||p.media_sha256!==h.media||!v3Ref(db,jobId,"v3_publication_preflight",p.sha256,h.media))throw Error("COORDINATOR_V3_PREFLIGHT_REQUIRED");
  if(checkpoint.v3_transcript_path==="ORIGINAL")return;
  if(!["AVAILABLE","UNAVAILABLE","RETRYABLE"].includes(c.status)||!v3Ref(db,jobId,"v3_source_caption",c.sha256,h.media))throw Error("COORDINATOR_V3_CAPTION_ATTEMPT_REQUIRED");
}
// A publisher transcript is an alternative source, never a full ASR artifact.
function assertPublisherGate(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>){
  const h=v3Object(checkpoint.hashes),c=v3Object(checkpoint.v3_source_caption),p=v3Object(checkpoint.v3_preflight),g=v3Object(checkpoint.v3_publisher_gate),source=v3Object(c.source_evidence);
  const duration=p.duration_ms, samples=Array.isArray(g.samples)?g.samples:[];
  const validSpan=(x:any)=>x&&Number.isSafeInteger(x.start_ms)&&Number.isSafeInteger(x.end_ms)&&x.start_ms>=0&&x.end_ms>x.start_ms&&x.end_ms<=duration&&x.end_ms-x.start_ms<=60000;
  const covers=(a:number,b:number)=>samples.some((x:any)=>x.start_ms<=a&&x.end_ms>=b);
  if(c.source_state!=="PROVIDED_EN"||c.status!=="AVAILABLE"||c.kind!=="human"||source.metadata_field!=="subtitles"||source.automatic!==false||source.translated!==false||
    source.video_id!==bbcVideoId(getJob(db,jobId)!.job_key)||(typeof checkpoint.source_channel_id==="string"&&source.channel_id!==checkpoint.source_channel_id)||!/^en(?:-[a-z]{2,8})*$/i.test(String(source.native_language))||
    g.status!=="ACCEPTED"||g.media_sha256!==h.media||g.caption_sha256!==c.sha256||g.duration_ms!==duration||!Number.isSafeInteger(duration)||duration<1000||duration>21600000||
    !v3Ref(db,jobId,"v3_source_caption",c.sha256,h.media)||!v3Ref(db,jobId,"v3_publisher_plan",g.plan_sha256,h.media)||
    !v3Ref(db,jobId,"v3_publisher_review",g.review_sha256,g.plan_sha256)||!samples.length||samples.length>180||new Set(samples.map((x:any)=>x?.sha256)).size!==samples.length||
    samples.some((x:any,i:number)=>!validSpan(x)||x.index!==i||(i>0&&x.start_ms<=samples[i-1].end_ms)||!v3Ref(db,jobId,"v3_publisher_sample",x.sha256,g.plan_sha256))||
    samples.reduce((n:number,x:any)=>n+x.end_ms-x.start_ms,0)>=duration||
    !covers(0,Math.min(15000,duration))||!covers(Math.max(0,duration-15000),duration))
    throw Error("COORDINATOR_V3_PUBLISHER_GATE_REQUIRED");
  for(let i=0;i<Math.ceil(duration/120000);i++){
    const a=Math.max(0,i*120000-2000),b=Math.min((i+1)*120000,duration),start=Math.max(a,Math.min(Math.floor((a+b)/2)-7500,b-15000));
    if(!covers(start,Math.min(b,start+15000)))throw Error("COORDINATOR_V3_PUBLISHER_SAMPLE_COVERAGE_REQUIRED");
  }
  if(!db.prepare("SELECT 1 FROM coordinator_quality_receipts WHERE job_id=? AND stage='TRANSCRIPTION' AND receipt_type='publisher_caption_review' AND validator_version='bbc-publisher-caption-v1' AND dependency_hash=? AND receipt_sha256=? LIMIT 1").get(jobId,h.media,hashCanonical(g)))
    throw Error("COORDINATOR_V3_PUBLISHER_RECEIPT_REQUIRED");
  return g;
}
function assertV3Freeze(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>){
  if(checkpoint.quality_pipeline_version!==3)return;
  const h=v3Object(checkpoint.hashes),f=v3Object(checkpoint.v3_freeze);
  const publisher=checkpoint.v3_transcript_path==="PUBLISHER",original=checkpoint.v3_transcript_path==="ORIGINAL";
  const g=publisher?assertPublisherGate(db,jobId,checkpoint):null;
  if(publisher?(f.transcript_path!=="PUBLISHER"||f.publisher_gate_sha256!==hashCanonical(g)):original?(f.transcript_path!=="ORIGINAL"||f.script_sha256!==v3Object(checkpoint.original).script_sha256):["PUBLISHER","ORIGINAL"].includes(String(f.transcript_path)))throw Error("COORDINATOR_V3_SUBTITLE_PATH_MISMATCH");
  if(f.quality_pipeline_version!==3||f.decision!=="SEMANTIC_ACCEPTED"||f.media_sha256!==h.media||f.subtitle_sha256!==h.subtitle||
     !v3Ref(db,jobId,publisher?"v3_publisher_comparison":original?"v3_original_comparison":"v3_full_comparison",f.comparison_sha256,hashCanonical({media:h.media,subtitle:h.subtitle}))||!v3Ref(db,jobId,"v3_subtitle_decision",f.decision_sha256,h.subtitle)||
     !v3Ref(db,jobId,"bilingual_srt",h.subtitle,h.media))throw Error("COORDINATOR_V3_SUBTITLE_FREEZE_REQUIRED");
  const receipt=db.prepare("SELECT 1 FROM coordinator_quality_receipts WHERE job_id=? AND stage='SUBTITLE_REVIEW' AND receipt_type='subtitle_review' AND validator_version='bbc-quality-v3' AND dependency_hash=? AND receipt_sha256=? LIMIT 1").get(jobId,h.subtitle,hashCanonical(f));
  if(!receipt)throw Error("COORDINATOR_V3_SUBTITLE_FREEZE_RECEIPT_REQUIRED");
}
function assertV3Learning(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>){
  const h=v3Object(checkpoint.hashes);
  if(!v3Ref(db,jobId,"learning_content_candidate",h.learning_content,h.subtitle)&&!v3Ref(db,jobId,"learning_content",h.learning_content,h.subtitle))throw Error("COORDINATOR_V3_LEARNING_DEPENDENCY_REQUIRED");
}
function assertV3FinalPreflight(db:Database.Database,jobId:string,checkpoint:Record<string,unknown>){
  const h=v3Object(checkpoint.hashes),p=v3Object(checkpoint.v3_final_preflight);
  if(![h.media,h.subtitle,h.learning_content].every(x=>typeof x==="string"&&HASH.test(x)))throw Error("COORDINATOR_V3_FINAL_HASHES_REQUIRED");
  const dep=hashCanonical({media:h.media,subtitle:h.subtitle,learning_content:h.learning_content});
  if(p.status!=="READY"||p.dependency_hash!==dep||!v3Ref(db,jobId,"v3_final_preflight",p.sha256,dep))throw Error("COORDINATOR_V3_FINAL_PREFLIGHT_REQUIRED");
}

function acceptedQualityEvidence(db:Database.Database,jobId:string,stage:string,type:string,dependency:string,
  accepts:(payload:Record<string,unknown>)=>boolean):string|undefined {
  const rows=db.prepare("SELECT receipt_id,receipt_sha256,payload_json FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? AND dependency_hash=? ORDER BY created_at_ms DESC,receipt_id ASC")
    .all(jobId,stage,type,dependency) as {receipt_id:string;receipt_sha256:string;payload_json:string}[];
  for(const receipt of rows){
    const payload=v3Object(JSON.parse(receipt.payload_json));
    if(hashCanonical(payload)===receipt.receipt_sha256&&accepts(payload))return receipt.receipt_id;
  }
  return undefined;
}

// Narrow repair of an imported placeholder title, not a general job editor.
// Only an active BLOCKED recovery lease before publication may change identity metadata.
function repairHistoricalBbcTitle(db:Database.Database,jobId:string,lease:Lease,raw:unknown,now:number){
  return db.transaction(()=>{
    const row=assertLease(db,jobId,lease,now);
    const job=getJob(db,jobId)!;
    const videoId=bbcVideoId(job.job_key);
    if(row.workflow_id!==BBC_WORKFLOW_ID||row.stage!=="LOCAL_PUBLICATION"||
      recoveryStatus(db,jobId,lease.fencing_token)!=="BLOCKED"||!videoId||
      v3Object(job.checkpoint.migration_provenance).legacy_video_id!==videoId||
      v3Object(job.checkpoint.migration_provenance).reconciliation_required===true||
      job.checkpoint.quality_pipeline_version===3)throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_SCOPE_INVALID");
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? LIMIT 1").get(jobId))
      throw Error("COORDINATOR_HISTORICAL_TITLE_PUBLICATION_EXISTS");
    const input=v3Object(raw),title=input.title,receiptId=input.receipt_id;
    if(Object.keys(input).length!==2||typeof title!=="string"||!title.trim()||title!==title.trim()||
      title.length>BBC_PUBLICATION_MAX_TITLE_LENGTH||/[\x00-\x1f\x7f]/.test(title)||
      title===videoId||title===job.job_key||typeof receiptId!=="string")
      throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_INPUT_INVALID");
    const receipt=db.prepare("SELECT stage,receipt_type,receipt_sha256,dependency_hash,payload_json,producer_worker_id,fencing_token FROM coordinator_quality_receipts WHERE receipt_id=? AND job_id=?").get(receiptId,jobId) as {stage:string;receipt_type:string;receipt_sha256:string;dependency_hash:string;payload_json:string;producer_worker_id:string;fencing_token:number}|undefined;
    if(!receipt||receipt.stage!==row.stage||receipt.receipt_type!=="historical_metadata_review"||
      receipt.producer_worker_id!==lease.worker_id||receipt.fencing_token!==lease.fencing_token)
      throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_EVIDENCE_REQUIRED");
    const evidence=JSON.parse(receipt.payload_json) as Record<string,unknown>;
    if(hashCanonical(evidence)!==receipt.receipt_sha256||evidence.video_id!==videoId||
      evidence.title!==title||evidence.channel_id!=="UC16niRr50-MSBwiO3YDb3RA"||
      evidence.availability!=="public"||evidence.method!=="yt-dlp-source-metadata"||
      evidence.fencing_token!==lease.fencing_token||evidence.source_artifact_sha256!==receipt.dependency_hash||
      !db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage=? AND artifact_type='historical_source_metadata' AND sha256=? AND producer_worker_id=? LIMIT 1").get(jobId,row.stage,receipt.dependency_hash,lease.worker_id))
      throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_EVIDENCE_REQUIRED");
    const prior=v3Object(job.checkpoint.historical_title_repair);
    if(job.title===title&&prior.receipt_id===receiptId)return job;
    if(job.title!==videoId&&job.title!==job.job_key)throw Error("COORDINATOR_HISTORICAL_TITLE_NOT_PLACEHOLDER");
    const repair={old_title:job.title,new_title:title,video_id:videoId,receipt_id:receiptId,
      source_artifact_sha256:receipt.dependency_hash,repaired_at_ms:now,worker_id:lease.worker_id,fencing_token:lease.fencing_token};
    db.prepare("UPDATE coordinator_jobs SET title=?,checkpoint_json=?,updated_at_ms=? WHERE job_id=? AND fencing_token=?")
      .run(title,JSON.stringify({...job.checkpoint,historical_title_repair:repair}),now,jobId,lease.fencing_token);
    event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"HISTORICAL_BBC_TITLE_REPAIRED",fencing_token:lease.fencing_token,payload:repair,now});
    return getJob(db,jobId)!;
  }).immediate();
}

type CheckpointInput = {stage:string;status:CoordinatorStatus;patch?:Record<string,unknown>;checkpoint?:Record<string,unknown>;receipt_types?:string[]};
export function reportCheckpoint(db: Database.Database, jobId: string, lease: Lease, input: CheckpointInput, now = Date.now()) {
  return applyCoordinatorCheckpoint(db,jobId,lease,input,now,false);
}

function applyCoordinatorCheckpoint(db: Database.Database, jobId: string, lease: Lease, input: CheckpointInput, now: number, validatedSkill: boolean) {
  if(input.patch&&Object.hasOwn(input.patch,"historical_title_repair")){
    if(input.stage!=="LOCAL_PUBLICATION"||input.status!=="RUNNING"||Object.keys(input.patch).length!==1||input.checkpoint!==undefined)
      throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_INPUT_INVALID");
    return repairHistoricalBbcTitle(db,jobId,lease,input.patch.historical_title_repair,now);
  }
  const row = assertLease(db,jobId,lease,now);
  if (!COORDINATOR_STATUSES.includes(input.status)) throw new Error("COORDINATOR_STATUS_INVALID");
  const definition = workflow(db,row.workflow_id), stageIndex = definition.stages.findIndex(x=>x.id===row.stage);
  if (input.stage !== row.stage || stageIndex < 0) throw new Error("COORDINATOR_STAGE_OUT_OF_ORDER");
  if (input.status === "COMPLETED" && stageIndex !== definition.stages.length-1 && !validatedSkill)
    throw new Error("COORDINATOR_ONLY_FINAL_STAGE_CAN_COMPLETE");
  if (input.status === "PENDING" && row.stage === "NATIVE_VALIDATION" && schedulerRoot(db) &&
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='bbc_skill_bindings'").get() &&
      db.prepare("SELECT 1 FROM bbc_skill_bindings WHERE job_id=?").get(jobId)) throw Error("COORDINATOR_SKILL_PUBLICATION_FORBIDDEN");
  const stage = definition.stages[stageIndex]!;
  const previous=JSON.parse(String((db.prepare("SELECT checkpoint_json FROM coordinator_jobs WHERE job_id=?").get(jobId) as {checkpoint_json:string}).checkpoint_json)) as Record<string,unknown>;
  const checkpoint = { ...previous, ...(input.patch??{}), ...(input.checkpoint??{}) };
  if(isContentWorkflow(row.workflow_id)){
    if(hashCanonical(previous.content_identity)!==hashCanonical(checkpoint.content_identity))throw Error("CONTENT_IDENTITY_IMMUTABLE");
    if(row.workflow_id==="authentic-content-v1"&&JSON.stringify(previous.source_candidate)!==JSON.stringify(checkpoint.source_candidate))throw Error("CONTENT_SOURCE_CANDIDATE_IMMUTABLE");
    if(["PUBLICATION","FINAL_VERIFICATION"].includes(row.stage))throw Error("CONTENT_PUBLICATION_NOT_ENABLED");
    const oldHashes=v3Object(previous.hashes),nextHashes=v3Object(checkpoint.hashes);
    for(const key of ["media","subtitle","learning_content"]){
      if(oldHashes[key]!==undefined&&oldHashes[key]!==nextHashes[key])throw Error("CONTENT_REVIEWED_HASH_IMMUTABLE");
    }
    for(const key of ["transcript_sha256","alignment_sha256","asr_summary_sha256","forced_alignment_sha256","content_publication_manifest_sha256","content_occurrence_index_sha256"]){
      if(previous[key]!==undefined&&previous[key]!==checkpoint[key])throw Error("CONTENT_REVIEWED_EVIDENCE_IMMUTABLE");
    }
    if(input.status==="PENDING"){
      const artifact=(stage:string,role:string,digest:unknown,dependency:unknown)=>{
        if(typeof digest!=="string"||!HASH.test(digest)||typeof dependency!=="string"||!HASH.test(dependency)||!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage=? AND artifact_type=? AND sha256=? AND dependency_hash=?").get(jobId,stage,role,digest,dependency))throw Error("CONTENT_ARTIFACT_CHAIN_INVALID");
      };
      const reviewed=(stage:string,role:string,dependency:unknown,check:(payload:Record<string,unknown>,version:string)=>boolean)=>{
        if(typeof dependency!=="string"||!HASH.test(dependency))throw Error("CONTENT_REVIEW_CHAIN_INVALID");
        const receipts=db.prepare("SELECT payload_json,validator_version FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? AND dependency_hash=?").all(jobId,stage,role,dependency) as Array<{payload_json:string;validator_version:string}>;
        if(!receipts.some(r=>check(v3Object(JSON.parse(r.payload_json)),r.validator_version)))throw Error("CONTENT_REVIEW_CHAIN_INVALID");
      };
      const alignment=checkpoint.alignment_sha256,media=nextHashes.media,subtitle=nextHashes.subtitle,learning=nextHashes.learning_content;
      if(row.stage==="TRANSCRIPT_ACQUISITION"){
        artifact(row.stage,"transcript",checkpoint.transcript_sha256,media);
        reviewed(row.stage,"transcript_review",checkpoint.transcript_sha256,p=>p.approved===true&&p.mediaSha256===media);
      }
      if(row.stage==="ALIGNMENT"){
        const forced=row.workflow_id==="original-content-v1"&&checkpoint.forced_alignment_sha256!==undefined;
        const production=row.workflow_id==="original-content-v1"&&!!db.prepare("SELECT 1 FROM coordinator_original_production WHERE job_id=?").get(jobId);
        if(production&&!forced)throw Error("ORIGINAL_FORCED_ALIGNMENT_REQUIRED");
        if(forced&&checkpoint.asr_summary_sha256!==undefined)throw Error("ORIGINAL_ALIGNMENT_EVIDENCE_AMBIGUOUS");
        const summary=forced?checkpoint.forced_alignment_sha256:checkpoint.asr_summary_sha256;
        artifact(row.stage,forced?"forced_alignment_evidence":"asr_summary",summary,media);
        artifact(row.stage,"aligned_transcript",alignment,media);
        reviewed(row.stage,"alignment_review",alignment,p=>p.approved===true&&p.mediaSha256===media&&p.summarySha256===summary&&(!forced||p.method==="forced_alignment"&&p.scriptSha256===checkpoint.script_sha256&&p.quality==="structural-only"));
      }
      if(row.stage==="SUBTITLE_GENERATION")artifact(row.stage,"bilingual_srt",subtitle,alignment);
      if(row.stage==="SUBTITLE_REVIEW")reviewed(row.stage,"subtitle_review",subtitle,p=>p.approved===true&&p.mediaSha256===media&&p.alignmentSha256===alignment);
      if(row.stage==="LEARNING_CONTENT_GENERATION"){
        artifact(row.stage,"learning_content",learning,subtitle);
        reviewed(row.stage,"learning_review",learning,p=>p.approved===true&&p.subtitleSha256===subtitle);
      }
      if(row.stage==="CONTENT_VALIDATION"){
        const dep=hashCanonical({media,subtitle,learning_content:learning});
        artifact("CONTENT_VALIDATION","content_manifest",checkpoint.content_publication_manifest_sha256,dep);
        artifact("CONTENT_VALIDATION","occurrence_index",checkpoint.content_occurrence_index_sha256,dep);
        reviewed("CONTENT_VALIDATION","content_validation",dep,p=>p.status==="PASSED"&&p.manifestSha256===checkpoint.content_publication_manifest_sha256&&p.indexSha256===checkpoint.content_occurrence_index_sha256);
        // The HTTP receipt endpoint rejects this reserved server-only validator identity.
        reviewed("CONTENT_VALIDATION","native_validation",dep,(p,version)=>version==="coordinator-native-dart-v1"&&p.source===version&&p.status==="PASSED"&&p.media_sha256===media&&p.subtitle_sha256===subtitle&&p.learning_content_sha256===learning);
        checkpoint.quality_gate={subtitle_reviewed:true,learning_reviewed:true,content_validation:true,native_validation:true};
      }
    }
    if(row.workflow_id==="original-content-v1"){
      if(previous.original_draft!==undefined&&hashCanonical(previous.original_draft)!==hashCanonical(checkpoint.original_draft))
        throw Error("ORIGINAL_DRAFT_IMMUTABLE");
      if(checkpoint.original_draft!==undefined&&previous.original_draft===undefined){
        if(row.stage!=="TOPIC_DISCOVERY"||input.status!=="PENDING"||
           !db.prepare("SELECT 1 FROM coordinator_original_text_grants WHERE job_id=?").get(jobId))
          throw Error("ORIGINAL_TEXT_GRANT_REQUIRED");
        const job=getJob(db,jobId)!;
        const identity=contentIdentity(checkpoint.content_identity).identity;
        const draft=resolveOriginalDraft(job.title,identity.languageLevel as "A1"|"A2",checkpoint.original_draft);
        if(draft.script.factSha256!==checkpoint.topic_sha256)throw Error("ORIGINAL_DRAFT_TOPIC_MISMATCH");
      }
      if(row.stage==="TOPIC_DISCOVERY"&&input.status==="PENDING"&&
         db.prepare("SELECT 1 FROM coordinator_original_production WHERE job_id=?").get(jobId)&&checkpoint.original_draft===undefined)
        throw Error("ORIGINAL_DRAFT_REQUIRED");
      for(const key of ["topic_sha256","fact_sha256","script_sha256"]){
        if(previous[key]!==undefined&&checkpoint[key]!==previous[key])throw Error("ORIGINAL_EVIDENCE_IMMUTABLE");
      }
      if(row.stage==="AUDIO_GENERATION"&&input.status==="PENDING"){
        const generation=db.prepare("SELECT state,result_json FROM coordinator_original_generation WHERE job_id=?").get(jobId) as {state:string;result_json:string|null}|undefined;
        if(generation?.state!=="COMPLETED"||JSON.parse(generation.result_json!).mediaSha256!==(checkpoint.hashes as Record<string,unknown>|undefined)?.media)throw Error("ORIGINAL_GENERATION_INCOMPLETE");
      }
    }
  }
  if(Object.hasOwn(input.checkpoint??{},"historical_title_repair"))
    throw Error("COORDINATOR_HISTORICAL_TITLE_REPAIR_INPUT_INVALID");
  if(row.workflow_id===BBC_WORKFLOW_ID&&typeof previous.source_channel_id==="string"&&checkpoint.source_channel_id!==previous.source_channel_id)
    throw Error("COORDINATOR_SOURCE_CHANNEL_STICKY");
  if(row.workflow_id===BBC_WORKFLOW_ID){
    const videoId=bbcVideoId(getJob(db,jobId)!.job_key)??"";
    if(!youtubeJobAdmissionAllowed(db,jobId,videoId,checkpoint.source_channel_id,now)&&["RUNNING","PENDING","COMPLETED"].includes(input.status))throw Error("YOUTUBE_ADMISSION_REQUIRED");
    const extended=typeof previous.source_channel_id==="string"&&!YOUTUBE_CHANNELS.some(c=>c.id===previous.source_channel_id);
    if(extended&&checkpoint.source_url!==previous.source_url)throw Error("YOUTUBE_ADMISSION_SOURCE_URL_IMMUTABLE");
    if(input.status==="PENDING"&&row.stage==="DISCOVERY"&&extended){
      const hint=v3Object(checkpoint.v3_caption_hint);
      if(hint.status!=="READY"||hint.video_id!==videoId||hint.channel_id!==checkpoint.source_channel_id)throw Error("YOUTUBE_ADMISSION_SOURCE_PROBE_REQUIRED");
    }
  }
  const v3=previous.quality_pipeline_version===3||checkpoint.quality_pipeline_version===3;
  if(v3){
    if(row.workflow_id!=="bbc-pipeline-v1"||(previous.quality_pipeline_version!==3&&row.stage!=="DOWNLOAD"))throw Error("COORDINATOR_V3_ADOPTION_STAGE_REQUIRED");
    checkpoint.quality_pipeline_version=3; // Sticky once opted in; no downgrade by checkpoint patch.
  }
  if(v3&&input.patch?.quality_v3_publisher_fallback===true){
    if(input.status!=="RUNNING"||previous.v3_transcript_path==="ASR"||previous.v3_publisher_fallback===true||!["TRANSCRIPTION","SUBTITLE_GENERATION","SUBTITLE_REVIEW"].includes(row.stage)||(row.stage!=="TRANSCRIPTION"&&previous.v3_transcript_path!=="PUBLISHER")||recoveryStatus(db,jobId,lease.fencing_token)||db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? LIMIT 1").get(jobId))
      throw Error("COORDINATOR_V3_PUBLISHER_FALLBACK_INVALID");
    const target=definition.stages.find(s=>s.id==="TRANSCRIPTION")!;
    const reset={...previous,v3_transcript_path:"ASR",v3_publisher_fallback:true,v3_publisher_gate:null,v3_freeze:null,v3_comparison:null,hashes:{media:v3Object(previous.hashes).media,subtitle:null,learning_content:null}};
    db.prepare("UPDATE coordinator_jobs SET stage='TRANSCRIPTION',status='PENDING',attempt=0,required_capabilities_json=?,checkpoint_json=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(target.required_capabilities??[]),JSON.stringify(reset),now,now,jobId);
    event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"V3_PUBLISHER_FALLBACK",payload:{previous_stage:row.stage,reason:String(input.patch?.publisher_fallback_reason??"UNSPECIFIED").slice(0,200)},now});
    return getJob(db,jobId)!;
  }
  if(v3&&previous.v3_publisher_fallback===true){
    checkpoint.v3_publisher_fallback=true;
    if(checkpoint.v3_transcript_path!=="ASR")throw Error("COORDINATOR_V3_PUBLISHER_FALLBACK_STICKY");
  }
  if(v3&&row.stage!=="TRANSCRIPTION"&&previous.v3_transcript_path!==checkpoint.v3_transcript_path)throw Error("COORDINATOR_V3_TRANSCRIPT_PATH_STICKY");
  if(v3&&row.stage!=="TRANSCRIPTION"&&previous.v3_transcript_path==="PUBLISHER"&&hashCanonical(previous.v3_publisher_gate)!==hashCanonical(checkpoint.v3_publisher_gate))throw Error("COORDINATOR_V3_PUBLISHER_GATE_STICKY");
  if(input.patch?.quality_v3_rewind===true){
    if(!v3||input.status!=="RUNNING"||!["LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"].includes(row.stage))throw Error("COORDINATOR_V3_REWIND_STAGE_INVALID");
    if(recoveryStatus(db,jobId,lease.fencing_token))throw Error("COORDINATOR_V3_REWIND_RECOVERY_LEASE_UNSUPPORTED");
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? LIMIT 1").get(jobId))throw Error("COORDINATOR_V3_REWIND_PUBLICATION_EXISTS");
    const target=definition.stages.find(s=>s.id==="SUBTITLE_REVIEW");if(!target)throw Error("COORDINATOR_V3_REVIEW_STAGE_MISSING");
    const h=v3Object(previous.hashes);
    const reset={...previous,quality_pipeline_version:3,hashes:{media:h.media,subtitle:null,learning_content:null},v3_freeze:null,v3_comparison:null,v3_final_preflight:null,quality_review_status:"STALE",quality_gate:null,validation_receipts:null};
    // Preserve immutable artifact/receipt history; hashes make previous dependencies stale.
    db.prepare("UPDATE coordinator_jobs SET stage='SUBTITLE_REVIEW',status='PENDING',attempt=0,required_capabilities_json=?,checkpoint_json=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND fencing_token=?").run(JSON.stringify(target.required_capabilities??[]),JSON.stringify(reset),now,now,jobId,lease.fencing_token);
    event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"V3_SUBTITLE_REWIND",fencing_token:lease.fencing_token,payload:{old_hashes:h,previous_stage:row.stage},now});
    return getJob(db,jobId)!;
  }
  if(v3&&["LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION","FINAL_VERIFICATION"].includes(row.stage)){
    // Rewind explicitly instead of silently mixing new subtitles with stale learning anchors.
    assertV3Freeze(db,jobId,checkpoint);
    const oldHashes=v3Object(previous.hashes),newHashes=v3Object(checkpoint.hashes);
    if(oldHashes.media!==newHashes.media||oldHashes.subtitle!==newHashes.subtitle)throw Error("COORDINATOR_V3_REWIND_REQUIRED");
  }
  if(v3&&input.status==="PENDING"){
    if(row.stage==="DOWNLOAD")assertV3Early(db,jobId,checkpoint);
    if(row.stage==="TRANSCRIPTION"){
      assertV3Early(db,jobId,checkpoint);
      if(checkpoint.v3_transcript_path==="PUBLISHER")assertPublisherGate(db,jobId,checkpoint);
      else{
      if(checkpoint.v3_transcript_path!==undefined&&checkpoint.v3_transcript_path!=="ASR")throw Error("COORDINATOR_V3_TRANSCRIPT_PATH_INVALID");
      const h=v3Object(checkpoint.hashes),a=v3Object(checkpoint.v3_full_asr);
      if(!hasFullAsrEvidence(db,jobId,checkpoint,false))throw Error("COORDINATOR_V3_FULL_ASR_REQUIRED");
      const correction=v3Object(checkpoint.v3_transcript_correction);
      if(correction.sha256!==undefined){
        const original=v3Object(checkpoint.v3_original_asr_candidate),candidate=String(a.sha256??"");
        if(!v3Ref(db,jobId,"asr_candidate",original.sha256,h.media)||original.sha256===candidate||correction.original_sha256!==original.sha256||correction.revised_sha256!==candidate||!v3Ref(db,jobId,"transcript_correction",correction.sha256,original.sha256))throw Error("COORDINATOR_V3_CORRECTION_CHAIN_INVALID");
        const receipt=db.prepare("SELECT payload_json FROM coordinator_quality_receipts WHERE job_id=? AND stage='TRANSCRIPTION' AND receipt_type='asr_review' AND dependency_hash=? ORDER BY created_at_ms DESC,receipt_id ASC").all(jobId,h.media) as Array<{payload_json:string}>;
        if(!receipt.some(x=>{const p=v3Object(JSON.parse(x.payload_json));return p.ok===true&&p.transcript_sha256===candidate&&typeof p.review_sha256==="string"&&v3Ref(db,jobId,"muse_asr_review",p.review_sha256,candidate);}))throw Error("COORDINATOR_V3_CORRECTED_ASR_REVIEW_REQUIRED");
      }
      }
    }
    if(row.stage==="SUBTITLE_REVIEW"){assertV3Early(db,jobId,checkpoint);assertV3Freeze(db,jobId,checkpoint);}
    if(["LEARNING_CONTENT_GENERATION","CONTENT_VALIDATION","NATIVE_VALIDATION","LOCAL_PUBLICATION","FIREBASE_SYNCHRONIZATION"].includes(row.stage))assertV3Learning(db,jobId,checkpoint);
    if(row.stage==="LOCAL_PUBLICATION")assertV3FinalPreflight(db,jobId,checkpoint);
  }
  const hashes=checkpoint.hashes&&typeof checkpoint.hashes==="object"&&!Array.isArray(checkpoint.hashes)?checkpoint.hashes as Record<string,unknown>:{};
  const values=[hashes.media,hashes.subtitle,hashes.learning_content];
  const combined=values.every(value=>typeof value==="string"&&HASH.test(value))?hashCanonical({media:hashes.media,subtitle:hashes.subtitle,learning_content:hashes.learning_content}):null;
  const expected:Record<string,string|null>={media_validation:typeof hashes.media==="string"?hashes.media:null,asr_review:typeof hashes.media==="string"?hashes.media:null,translation_review:typeof hashes.subtitle==="string"?hashes.subtitle:null,subtitle_review:typeof hashes.subtitle==="string"?hashes.subtitle:null,learning_review:typeof hashes.learning_content==="string"?hashes.learning_content:null,content_validation:combined,native_validation:combined,firebase_readback:combined,final_verification:combined};
  const originalRecoveryStatus=recoveryStatus(db,jobId,lease.fencing_token);
  if(originalRecoveryStatus&&input.status==="CANCELLED")throw new Error("COORDINATOR_RECOVERY_STATUS_INVALID");
  if(input.status==="PENDING"||input.status==="COMPLETED")assertRecoveryEvidence(db,jobId,lease);
  if (input.status === "PENDING") {
    const next = definition.stages[stageIndex+1];
    if (!next) throw new Error("COORDINATOR_FINAL_STAGE_CANNOT_ADVANCE");
    const artifacts = db.prepare("SELECT artifact_type FROM coordinator_artifact_refs WHERE job_id=? AND stage=?").all(jobId,row.stage) as Array<{artifact_type:string}>;
    const receipts = db.prepare("SELECT stage,receipt_type,dependency_hash FROM coordinator_quality_receipts WHERE job_id=?").all(jobId) as Array<{stage:string;receipt_type:string;dependency_hash:string}>;
    const publisher=v3&&row.stage==="TRANSCRIPTION"&&checkpoint.v3_transcript_path==="PUBLISHER";
    const requiredArtifacts=publisher?["v3_publisher_review"]:(stage.completion_artifacts??[]);
    const requiredReceipts=publisher?["publisher_caption_review"]:(stage.completion_receipts??[]);
    if (requiredArtifacts.some(type=>!artifacts.some(a=>a.artifact_type===type)) ||
        requiredReceipts.some(type=>!receipts.some(r=>r.stage===row.stage&&r.receipt_type===type&&(expected[type]===undefined||(expected[type]!==null&&r.dependency_hash===expected[type]))))) throw new Error("COORDINATOR_STAGE_GATES_INCOMPLETE");
  }
  if (input.status === "COMPLETED" && ((stage.completion_artifacts??[]).some(type=>!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage=? AND artifact_type=? LIMIT 1").get(jobId,row.stage,type)) ||
      (stage.completion_receipts??[]).some(type=>{const receipt=db.prepare("SELECT dependency_hash FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? LIMIT 1").get(jobId,row.stage,type) as {dependency_hash:string}|undefined;return !receipt||(expected[type]!==undefined&&receipt.dependency_hash!==expected[type]);}))) throw new Error("COORDINATOR_STAGE_GATES_INCOMPLETE");
  const currentAttempt=db.prepare("SELECT attempt,max_attempts FROM coordinator_jobs WHERE job_id=?").get(jobId) as {attempt:number;max_attempts:number};
  const nextStatus:CoordinatorStatus=input.status==="RETRYABLE"?(originalRecoveryStatus??(currentAttempt.attempt>=currentAttempt.max_attempts?"FAILED":"RETRYABLE")):input.status;
  const originalJob=isOriginalJob(getJob(db,jobId)!.job_key,previous);
  const nextStage = nextStatus === "PENDING" ? (originalJob&&row.stage==="CLASSIFICATION"?"SUBTITLE_GENERATION":definition.stages[stageIndex+1]!.id) : row.stage;
  const nextRequiredCapabilities = definition.stages.find(candidate=>candidate.id===nextStage)!.required_capabilities??[];
  const release = nextStatus !== "RUNNING";
  db.prepare(`UPDATE coordinator_jobs SET stage=?,status=?,attempt=CASE WHEN ?='PENDING' THEN 0 ELSE attempt END,required_capabilities_json=?,checkpoint_json=?,lease_owner=?,lease_until_ms=?,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND fencing_token=?`)
    .run(nextStage,nextStatus,nextStatus,JSON.stringify(nextRequiredCapabilities),JSON.stringify(checkpoint),release?null:lease.worker_id,release?null:row.lease_until_ms,
      nextStatus==="RETRYABLE"?now+Math.min(60*60_000,1000*2**Math.min(currentAttempt.attempt,12)):now,
      now,jobId,lease.fencing_token);
  if(release)clearRecovery(db,jobId,lease.fencing_token);
  if (nextStatus === "COMPLETED") db.prepare("UPDATE coordinator_jobs SET lease_owner=NULL,lease_until_ms=NULL WHERE job_id=?").run(jobId);
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"CHECKPOINT_RECORDED",fencing_token:lease.fencing_token,payload:{stage:row.stage,status:nextStatus,next_stage:nextStage,patch:input.patch??{},checkpoint:input.checkpoint??{}},now});
  return decodeJob(db.prepare("SELECT * FROM coordinator_jobs WHERE job_id=?").get(jobId) as Record<string,unknown>);
}

export function startOriginalGeneration(db:Database.Database,jobId:string,lease:Lease,input:unknown,now=Date.now()){
  const req=generationRequestSchema.parse(input);
  return db.transaction(()=>{
    const row=assertLease(db,jobId,lease,now);
    if(row.workflow_id!=="original-content-v1"||row.stage!=="AUDIO_GENERATION")throw Error("ORIGINAL_GENERATION_STAGE_INVALID");
    const job=getJob(db,jobId)!;
    if(job.checkpoint.script_sha256!==req.scriptSha256)throw Error("ORIGINAL_SCRIPT_HASH_MISMATCH");
    const ref=db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage='SCRIPT_GENERATION' AND artifact_type='script' AND sha256=?").get(jobId,req.scriptSha256);
    const review=db.prepare("SELECT 1 FROM coordinator_quality_receipts WHERE job_id=? AND stage='SCRIPT_GENERATION' AND receipt_type='script_review' AND dependency_hash=?").get(jobId,req.scriptSha256);
    if(!ref||!review)throw Error("ORIGINAL_SCRIPT_REVIEW_REQUIRED");
    // Even if the first response was lost, do not give another grant.
    const prior=db.prepare("SELECT state FROM coordinator_original_generation WHERE job_id=?").get(jobId) as {state:string}|undefined;
    if(prior)throw Error(prior.state==="COMPLETED"?"ORIGINAL_GENERATION_ALREADY_COMPLETED":"ORIGINAL_GENERATION_RECONCILE_REQUIRED");
    db.prepare("INSERT INTO coordinator_original_generation(job_id,request_sha256,script_sha256,model,worker_id,fencing_token,state,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,'STARTED',?,?)").run(jobId,req.requestSha256,req.scriptSha256,req.model,lease.worker_id,lease.fencing_token,now,now);
    const budget=reserveOriginalBudget(db,jobId,now);
    return {granted:true as const,requestSha256:req.requestSha256,budget};
  }).immediate();
}
export function originalGenerationStatus(db:Database.Database,jobId:string,lease:Lease,now=Date.now()){
 const row=assertLease(db,jobId,lease,now);
 if(row.workflow_id!=="original-content-v1"||row.stage!=="AUDIO_GENERATION")throw Error("ORIGINAL_GENERATION_STAGE_INVALID");
 const g=db.prepare("SELECT g.state,g.request_sha256,g.result_json,b.capture_json,b.settlement FROM coordinator_original_generation g LEFT JOIN coordinator_original_budget_ledger b USING(job_id) WHERE g.job_id=?").get(jobId) as {state:string;request_sha256:string;result_json:string|null;capture_json:string|null;settlement:string|null}|undefined;
 if(!g)return {state:"NOT_STARTED" as const};
 return {state:g.state==="COMPLETED"?"COMPLETED":g.capture_json?"CAPTURED":"RECONCILE_REQUIRED",requestSha256:g.request_sha256,...(g.capture_json?{capture:generationCaptureSchema.parse(JSON.parse(g.capture_json))}:{}),...(g.result_json?{result:generationResultSchema.parse(JSON.parse(g.result_json))}:{}),settlement:g.settlement};
}
export function captureOriginalGeneration(db:Database.Database,jobId:string,lease:Lease,input:unknown,now=Date.now()){
 const capture=generationCaptureSchema.parse(input);
 return db.transaction(()=>{
  const row=assertLease(db,jobId,lease,now);
  if(row.workflow_id!=="original-content-v1"||row.stage!=="AUDIO_GENERATION")throw Error("ORIGINAL_GENERATION_STAGE_INVALID");
  const prior=db.prepare("SELECT g.state,g.request_sha256,g.script_sha256,g.worker_id,g.fencing_token,b.capture_json FROM coordinator_original_generation g JOIN coordinator_original_budget_ledger b USING(job_id) WHERE g.job_id=?").get(jobId) as {state:string;request_sha256:string;script_sha256:string;worker_id:string;fencing_token:number;capture_json:string|null}|undefined;
  if(!prior||prior.request_sha256!==capture.requestSha256)throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
  if(prior.capture_json){
   if(hashCanonical(JSON.parse(prior.capture_json))!==hashCanonical(capture))throw Error("ORIGINAL_GENERATION_CAPTURE_CONFLICT");
   return {captured:true as const};
  }
  if(prior.state!=="STARTED"||prior.worker_id!==lease.worker_id||prior.fencing_token!==lease.fencing_token)throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
  if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage='AUDIO_GENERATION' AND artifact_type='generated_audio' AND sha256=? AND dependency_hash=?").get(jobId,capture.rawSha256,prior.script_sha256))throw Error("ORIGINAL_GENERATION_ARTIFACTS_REQUIRED");
  settleOriginalBudget(db,jobId,capture.usage,now);
  db.prepare("UPDATE coordinator_original_budget_ledger SET capture_json=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(capture),now,jobId);
  return {captured:true as const};
 }).immediate();
}
export function finishOriginalGeneration(db:Database.Database,jobId:string,lease:Lease,input:unknown,now=Date.now()){
  const result=generationResultSchema.parse(input);
  return db.transaction(()=>{
    const row=assertLease(db,jobId,lease,now);
    if(row.workflow_id!=="original-content-v1"||row.stage!=="AUDIO_GENERATION")throw Error("ORIGINAL_GENERATION_STAGE_INVALID");
    const refs=db.prepare("SELECT artifact_type,sha256 FROM coordinator_artifact_refs WHERE job_id=? AND stage='AUDIO_GENERATION'").all(jobId) as Array<{artifact_type:string;sha256:string}>;
    if(!refs.some(r=>r.artifact_type==="generated_audio"&&r.sha256===result.rawSha256)||!refs.some(r=>r.artifact_type==="media"&&r.sha256===result.mediaSha256))throw Error("ORIGINAL_GENERATION_ARTIFACTS_REQUIRED");
    const prior=db.prepare("SELECT state,result_json,worker_id,fencing_token,request_sha256 FROM coordinator_original_generation WHERE job_id=?").get(jobId) as {state:string;result_json:string|null;worker_id:string;fencing_token:number;request_sha256:string}|undefined;
    if(!prior||prior.request_sha256!==result.requestSha256)throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
    const captured=db.prepare("SELECT capture_json FROM coordinator_original_budget_ledger WHERE job_id=?").get(jobId) as {capture_json:string|null}|undefined;
    if(captured?.capture_json){
      const capture=generationCaptureSchema.parse(JSON.parse(captured.capture_json));
      if(hashCanonical(capture)!==hashCanonical({requestSha256:result.requestSha256,rawSha256:result.rawSha256,usage:result.usage}))throw Error("ORIGINAL_GENERATION_CAPTURE_CONFLICT");
      if(!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage=\'AUDIO_GENERATION\' AND artifact_type=\'media\' AND sha256=? AND dependency_hash=?").get(jobId,result.mediaSha256,result.rawSha256))throw Error("ORIGINAL_GENERATION_ARTIFACTS_REQUIRED");
    }else if(prior.worker_id!==lease.worker_id||prior.fencing_token!==lease.fencing_token)throw Error("ORIGINAL_GENERATION_GRANT_MISMATCH");
    if(prior.state==="COMPLETED"){
      if(hashCanonical(JSON.parse(prior.result_json!))!==hashCanonical(result))throw Error("ORIGINAL_GENERATION_RESULT_CONFLICT");
      return {completed:true as const};
    }
    settleOriginalBudget(db,jobId,result.usage,now);
    db.prepare("UPDATE coordinator_original_generation SET state='COMPLETED',result_json=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(result),now,jobId);
    return {completed:true as const};
  }).immediate();
}
export function registerArtifact(db: Database.Database, jobId: string, lease: Lease, input: {sha256:string;size_bytes:number;artifact_type:string;schema_version?:string;validator_version?:string;dependency_hash?:string;storage_key:string;verifiedCorrectionReplay?:boolean}, now = Date.now()) {
  if (!HASH.test(input.sha256) || (input.dependency_hash && !HASH.test(input.dependency_hash)) ||
      !Number.isSafeInteger(input.size_bytes) || input.size_bytes < 0 || input.size_bytes > 256*1024*1024 || !capabilityPattern.test(input.artifact_type) ||
      !input.storage_key.startsWith(`${input.sha256.slice(0,2)}/${input.sha256}`)) throw new Error("COORDINATOR_ARTIFACT_INVALID");
  const row = assertLease(db,jobId,lease,now);
  db.prepare("INSERT INTO coordinator_artifacts VALUES(?,?,?,?) ON CONFLICT(sha256) DO NOTHING").run(input.sha256,input.size_bytes,input.storage_key,now);
  const stored = db.prepare("SELECT size_bytes,storage_key FROM coordinator_artifacts WHERE sha256=?").get(input.sha256) as {size_bytes:number;storage_key:string};
  if (stored.size_bytes !== input.size_bytes || stored.storage_key !== input.storage_key) throw new Error("COORDINATOR_ARTIFACT_IDENTITY_CONFLICT");
  if(input.artifact_type==="transcript_correction"){
    if(row.stage!=="TRANSCRIPTION"||!input.dependency_hash)throw Error("COORDINATOR_CORRECTION_DEPENDENCY_REQUIRED");
    const prior=db.prepare("SELECT dependency_hash FROM coordinator_artifact_refs WHERE job_id=? AND stage=? AND artifact_type=? AND sha256=?").get(jobId,row.stage,input.artifact_type,input.sha256) as {dependency_hash:string|null}|undefined;
    if(prior&&prior.dependency_hash!==input.dependency_hash){
      // Only the HTTP artifact handler may set verifiedCorrectionReplay after replaying the exact immutable bytes.
      if(prior.dependency_hash!==null||input.verifiedCorrectionReplay!==true)throw Error("COORDINATOR_ARTIFACT_DEPENDENCY_CONFLICT");
      const cp=getJob(db,jobId)!.checkpoint,h=v3Object(cp.hashes),o=v3Object(cp.v3_original_asr_candidate),a=v3Object(cp.v3_full_asr),cor=v3Object(cp.v3_transcript_correction);
      if(cp.v3_transcript_path!=="ASR"||cor.sha256!==input.sha256||o.sha256!==input.dependency_hash||cor.original_sha256!==o.sha256||cor.revised_sha256!==a.sha256||!v3Ref(db,jobId,"asr_candidate",o.sha256,h.media)||!v3Ref(db,jobId,"asr_candidate",a.sha256,h.media))throw Error("COORDINATOR_CORRECTION_REPLAY_INVALID");
      return db.transaction(()=>{
        const changed=db.prepare("UPDATE coordinator_artifact_refs SET dependency_hash=?,schema_version=COALESCE(schema_version,?) WHERE job_id=? AND stage=? AND artifact_type=? AND sha256=? AND dependency_hash IS NULL").run(input.dependency_hash,input.schema_version??null,jobId,row.stage,input.artifact_type,input.sha256);
        if(changed.changes!==1)throw Error("COORDINATOR_CORRECTION_REPLAY_INVALID");
        event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"ARTIFACT_DEPENDENCY_REPAIRED",fencing_token:lease.fencing_token,payload:{sha256:input.sha256,artifact_type:input.artifact_type,prior_dependency_hash:null,dependency_hash:input.dependency_hash,stage:row.stage},now});
        return {sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,stage:row.stage,created:false,repaired:true};
      })();
    }
  }
  const result = db.prepare(`INSERT INTO coordinator_artifact_refs(sha256,workflow_id,job_id,stage,artifact_type,producer_worker_id,created_at_ms,schema_version,validator_version,dependency_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,artifact_type,sha256) DO NOTHING`).run(input.sha256,row.workflow_id,jobId,row.stage,input.artifact_type,lease.worker_id,now,input.schema_version??null,input.validator_version??null,input.dependency_hash??null);
  if (result.changes) event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"ARTIFACT_REGISTERED",fencing_token:lease.fencing_token,payload:{sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,stage:row.stage},now});
  return {sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,stage:row.stage,created:!!result.changes};
}

// One contract at receipt admission, request preparation and Publisher execution.
export function assertPublicationQualityPayload(payload:Record<string,unknown>) {
  const gate=v3Object(payload.quality_gate);
  if(payload.quality_review_status!=="PASSED" ||
    ["subtitle_reviewed","learning_reviewed","content_validation"].some(key=>gate[key]!==true))
    throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID");
}

// V3 automatic receipt assembly relies on prior exact-hash, stage-scoped evidence,
// not caller-supplied booleans. Older jobs keep the explicit receipt protocol.
export function deriveV3PublicationQualityReceipt(db:Database.Database,jobId:string,lease:Lease,manifestHash:string,now=Date.now()){
  const row=assertLease(db,jobId,lease,now);
  const checkpoint=getJob(db,jobId)!.checkpoint;
  if(row.workflow_id!==BBC_WORKFLOW_ID||row.stage!=="FIREBASE_SYNCHRONIZATION"||checkpoint.quality_pipeline_version!==3)
    throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_REQUIRED");
  assertRecoveryEvidence(db,jobId,lease);
  assertV3Freeze(db,jobId,checkpoint);assertV3Learning(db,jobId,checkpoint);assertV3FinalPreflight(db,jobId,checkpoint);
  const h=v3Object(checkpoint.hashes);
  const combined=hashCanonical({media:h.media,subtitle:h.subtitle,learning_content:h.learning_content});
  const evidence=(stage:string,type:string,dependency:string,accept:(p:Record<string,unknown>)=>boolean)=>{
    const id=acceptedQualityEvidence(db,jobId,stage,type,dependency,accept);
    if(id)return id;
    throw new Error("COORDINATOR_PUBLICATION_QUALITY_EVIDENCE_REQUIRED:"+type);
  };
  const passed=(p:Record<string,unknown>)=>p.ok===true||p.status==="PASS"||p.status==="PASSED";
  const matches=(p:Record<string,unknown>)=>Object.entries({media_sha256:h.media,subtitle_sha256:h.subtitle,learning_content_sha256:h.learning_content}).every(([key,sha])=>p[key]===undefined||p[key]===sha);
  const media=evidence(checkpoint.v3_transcript_path==="ORIGINAL"?"CLASSIFICATION":"DOWNLOAD","media_validation",String(h.media),p=>
    (p.full_decode===true||passed(p))&&p.full_decode!==false&&p.ok!==false&&
    (p.status===undefined||p.status==="PASS"||p.status==="PASSED")&&matches(p));
  const subtitle=evidence("SUBTITLE_REVIEW","subtitle_review",String(h.subtitle),p=>hashCanonical(p)===hashCanonical(checkpoint.v3_freeze));
  const learning=evidence("LEARNING_CONTENT_GENERATION","learning_review",String(h.learning_content),p=>(p.kit_validation==="valid"||passed(p))&&matches(p));
  const content=evidence("CONTENT_VALIDATION","content_validation",combined,p=>p.ok===true&&p.stale!==true&&matches(p)&&(p.hashes===undefined||hashCanonical(p.hashes)===combined));
  const native=evidence("NATIVE_VALIDATION","native_validation",combined,p=>passed(p)&&matches(p));
  const local=evidence("LOCAL_PUBLICATION","local_publication",combined,p=>(p.status==="READY"||passed(p))&&matches(p));
  const payload={schema_version:1,source:"coordinator-derived-v3",quality_review_status:"PASSED",
    quality_gate:{media_decoded:true,subtitle_reviewed:true,learning_reviewed:true,content_validation:true,native_validation:true,local_publication:true},
    manifest_hash:manifestHash,media_sha256:h.media,subtitle_sha256:h.subtitle,learning_content_sha256:h.learning_content,
    media_validation_receipt_id:media,subtitle_review_receipt_id:subtitle,learning_review_receipt_id:learning,
    content_validation_receipt_id:content,native_validation_receipt_id:native,local_publication_receipt_id:local,
    final_preflight_sha256:v3Object(checkpoint.v3_final_preflight).sha256,fencing_token:lease.fencing_token};
  return submitQualityReceipt(db,jobId,lease,{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),dependency_hash:manifestHash,validator_version:"bbc-publication-contract-v1",payload},now);
}

export function submitQualityReceipt(db: Database.Database, jobId: string, lease: Lease, input: {receipt_type:string;receipt_sha256:string;dependency_hash:string;validator_version:string;payload:Record<string,unknown>}, now = Date.now()) {
  if (!capabilityPattern.test(input.receipt_type) || !HASH.test(input.receipt_sha256) || !HASH.test(input.dependency_hash) || !input.validator_version || input.validator_version.length>100 || JSON.stringify(input.payload).length>32_000)
    throw new Error("COORDINATOR_QUALITY_RECEIPT_INVALID");
  if(hashCanonical(input.payload)!==input.receipt_sha256)throw new Error("COORDINATOR_QUALITY_RECEIPT_HASH_MISMATCH");
  const row = assertLease(db,jobId,lease,now), receiptId = randomUUID();
  if(input.receipt_type==="firebase_publication_quality")assertPublicationQualityPayload(input.payload);
  db.prepare(`INSERT INTO coordinator_quality_receipts(receipt_id,job_id,stage,receipt_type,receipt_sha256,dependency_hash,validator_version,payload_json,producer_worker_id,fencing_token,created_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,receipt_type,receipt_sha256) DO NOTHING`).run(receiptId,jobId,row.stage,input.receipt_type,input.receipt_sha256,input.dependency_hash,input.validator_version,JSON.stringify(input.payload),lease.worker_id,lease.fencing_token,now);
  const saved = db.prepare("SELECT receipt_id FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? AND receipt_sha256=?").get(jobId,row.stage,input.receipt_type,input.receipt_sha256) as {receipt_id:string};
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"QUALITY_RECEIPT_SUBMITTED",fencing_token:lease.fencing_token,payload:{receipt_id:saved.receipt_id,receipt_type:input.receipt_type,receipt_sha256:input.receipt_sha256},now});
  return {receipt_id:saved.receipt_id,receipt_type:input.receipt_type,receipt_sha256:input.receipt_sha256,dependency_hash:input.dependency_hash,validator_version:input.validator_version};
}

/** Reuse the durable V3 evidence when the synthetic skill stops before publication. */
export function validatedBbcSkillEvidence(db: Database.Database, jobId: string, lease: Lease, now: number) {
  assertLease(db,jobId,lease,now);
  return collectValidatedBbcSkillEvidence(db,jobId);
}

function collectValidatedBbcSkillEvidence(db: Database.Database,jobId:string) {
  const job=getJob(db,jobId), root=schedulerRoot(db);
  if (!root || !job || job.workflow_id!==BBC_WORKFLOW_ID || job.stage!=="NATIVE_VALIDATION" ||
      job.lane!=="SCHEDULED" || job.checkpoint.quality_pipeline_version!==3 ||
      !db.prepare("SELECT 1 FROM bbc_skill_bindings WHERE job_id=?").get(jobId))
    throw Error("COORDINATOR_SKILL_VALIDATION_UNAUTHORIZED");
  assertV3Freeze(db,jobId,job.checkpoint);
  assertV3Learning(db,jobId,job.checkpoint);
  const h=v3Object(job.checkpoint.hashes), combined=hashCanonical({media:h.media,subtitle:h.subtitle,learning_content:h.learning_content});
  const evidence=(stage:string,type:string,dep:string,verify:(p:Record<string,unknown>)=>boolean)=>{
    const id=acceptedQualityEvidence(db,jobId,stage,type,dep,verify);
    if(id)return id;
    throw Error("COORDINATOR_SKILL_EVIDENCE_REQUIRED:"+type);
  };
  if (!v3Ref(db,jobId,"learning_content",h.learning_content,h.subtitle) ||
      !v3Ref(db,jobId,"elp_kit_plan",job.checkpoint.elp_kit_plan_sha256,h.subtitle) ||
      !v3Ref(db,jobId,"skill_source",job.checkpoint.skill_source_sha256,job.checkpoint.skill_source_dependency) ||
      !v3Ref(db,jobId,"media_audio",h.media,job.checkpoint.skill_source_sha256))
    throw Error("COORDINATOR_SKILL_ARTIFACTS_REQUIRED");
  return {
    hashes:{media:String(h.media),subtitle:String(h.subtitle),learning_content:String(h.learning_content)},dependency:combined,
    media:evidence("DOWNLOAD","media_validation",String(h.media),p=>p.full_decode===true&&p.media_sha256===h.media),
    subtitle:evidence("SUBTITLE_REVIEW","subtitle_review",String(h.subtitle),p=>hashCanonical(p)===hashCanonical(job.checkpoint.v3_freeze)),
    learning:evidence("LEARNING_CONTENT_GENERATION","learning_review",String(h.learning_content),p=>p.kit_validation==="valid"&&p.learning_content_sha256===h.learning_content),
    content:evidence("CONTENT_VALIDATION","content_validation",combined,p=>p.ok===true&&p.stale===false&&hashCanonical(p.hashes)===combined),
    native:evidence("NATIVE_VALIDATION","native_validation",combined,p=>
      p.status==="PASSED"&&p.subtitle_sha256===h.subtitle&&p.learning_content_sha256===h.learning_content&&
      (p.validation_scope==="portable-kit-fixture"||
        (root.scope.environment==="staging-local"&&p.validation_scope==="windows-dart-vm"&&
          p.engine==="ELP Dart VM"&&typeof p.report_digest==="string"&&/^[0-9a-f]{64}$/.test(p.report_digest)))),
  };
}

export function completedBbcSkillEvidence(db:Database.Database,jobId:string,manifestSha:string) {
  const job=getJob(db,jobId);
  if (!job || job.status!=="COMPLETED" || job.checkpoint.validated_elp_artifact!==manifestSha)
    throw Error("COORDINATOR_SKILL_MANIFEST_REQUIRED");
  const evidence=collectValidatedBbcSkillEvidence(db,jobId);
  if (!v3Ref(db,jobId,"validated_elp_artifact",manifestSha,evidence.dependency))
    throw Error("COORDINATOR_SKILL_MANIFEST_REQUIRED");
  const authority=db.prepare(`SELECT receipt_id,receipt_sha256,dependency_hash,validator_version,producer_worker_id,fencing_token
    FROM coordinator_quality_receipts WHERE receipt_id IN (?,?,?,?,?) ORDER BY receipt_id`)
    .all(evidence.media,evidence.subtitle,evidence.learning,evidence.content,evidence.native) as
    Array<{receipt_id:string;producer_worker_id:string;fencing_token:number}>;
  const native=authority.find(receipt=>receipt.receipt_id===evidence.native);
  if (!native || authority.length!==5) throw Error("COORDINATOR_SKILL_EVIDENCE_REQUIRED");
  return {job,evidence,native,qualityDigest:commandDigest({evidence,authority})};
}

export function completeValidatedBbcSkill(db: Database.Database, jobId: string, lease: Lease, manifestSha: string, now: number) {
  if (!db.inTransaction) throw Error("COORDINATOR_SKILL_TRANSACTION_REQUIRED");
  const evidence=validatedBbcSkillEvidence(db,jobId,lease,now);
  if (!v3Ref(db,jobId,"validated_elp_artifact",manifestSha,evidence.dependency)) throw Error("COORDINATOR_SKILL_MANIFEST_REQUIRED");
  return applyCoordinatorCheckpoint(db,jobId,lease,{stage:"NATIVE_VALIDATION",status:"COMPLETED",
    checkpoint:{validated_elp_artifact:manifestSha}},now,true);
}

type PrepareInput = {idempotency_key:string;manifest_hash:string;target:PublicationTarget;quality_receipt_id:string};

function insertCoordinatorPublication(db:Database.Database,jobId:string,input:PrepareInput,lease:Lease,targetKey:string,requestHash:string,now:number) {
  const generationRow=db.prepare("SELECT MAX(publication_generation) AS generation FROM coordinator_publications WHERE target_key=?")
    .get(targetKey) as {generation:number|null};
  const generation=(generationRow.generation??0)+1,publicationId=randomUUID();
  const target=input.target;
  db.prepare(`INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,receipt_json,target_key,target_json,
    publication_generation,authorized_fencing_token,quality_receipt_id,request_worker_id,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,'REQUESTED',?,NULL,?,?,?,?,?,?,?,?)`)
    .run(publicationId,jobId,input.idempotency_key,input.manifest_hash,requestHash,targetKey,JSON.stringify(target),
      generation,lease.fencing_token,input.quality_receipt_id,lease.worker_id,now,now);
  return {publication_id:publicationId,manifest_hash:input.manifest_hash,state:"REQUESTED",request_hash:requestHash,receipt_json:null,
    idempotency_key:input.idempotency_key,publication_generation:generation,target_key:targetKey,target_json:JSON.stringify(target)};
}

/** Called inside the authorized effect writer after revalidating a completed P3.2 artifact. */
export function reserveCompletedBbcEffect(db:Database.Database,jobId:string,manifestSha:string,runId:string,
  expectedSkill:string,target:PublicationTarget,actor:SchedulerActor,now:number,catalogContract:string):Decision<PublicationBinding> {
  if (!db.inTransaction) throw Error("COORDINATOR_EFFECT_TRANSACTION_REQUIRED");
  const root=schedulerRoot(db);
  if (!root || !schedulerWorkRun(db,{actor,runId},BBC_WORKFLOW_ID,now) ||
      target.project!==root.scope.target.project || target.bucket!==root.scope.target.bucket || target.uid!==root.scope.target.ownerUid)
    return reject("COORDINATOR_EFFECT_NOT_ADMITTED");
  const {job,evidence,native,qualityDigest}=completedBbcSkillEvidence(db,jobId,manifestSha);
  const source=db.prepare("SELECT source_json FROM bbc_skill_bindings WHERE job_id=? AND run_id=? AND contract_digest=?")
    .pluck().get(jobId,runId,expectedSkill);
  if (typeof source!=="string" || target.material_id!=="bbc_"+job.job_key) return reject("COORDINATOR_EFFECT_SCOPE_MISMATCH");
  const key=commandDigest([jobId,runId,expectedSkill,manifestSha,target]);
  const input={idempotency_key:"effect-"+key,manifest_hash:manifestSha,target,quality_receipt_id:evidence.native};
  const targetKey=hashCanonical({project:target.project,bucket:target.bucket,uid:target.uid,material_id:target.material_id});
  try {
    return db.transaction(()=>{
      const prepared=insertCoordinatorPublication(db,jobId,input,{worker_id:native.producer_worker_id,fencing_token:native.fencing_token},targetKey,key,now);
      const binding:PublicationBinding={publicationId:prepared.publication_id,generation:prepared.publication_generation,
        manifestHash:manifestSha,target:root.scope.target,videoId:job.job_key,mediaHash:evidence.hashes.media,
        subtitleHash:evidence.hashes.subtitle,learningHash:evidence.hashes.learning_content,catalogHash:catalogContract,
        qualityReceiptId:evidence.native,qualityDigest,publisherContract:root.contract.publisherContract,catalogProtocol:3};
      const decision=applySchedulerCommand(db,{type:"RESERVE_PUBLICATION",runId,binding,source:JSON.parse(source) as SourceEvidence,
        qualityVerified:true},{...actor,requestId:"effect-reserve-"+key},now,{maintenance:!!effectiveSession(db)});
      if (!decision.ok) throw new SchedulerRejection(decision.reason);
      event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"PUBLICATION_PREPARED",
        payload:{publication_id:binding.publicationId,publication_generation:binding.generation,manifest_hash:manifestSha,scope:"I03"},now});
      return accept(binding);
    })();
  } catch(error) {
    if (error instanceof SchedulerRejection) return reject(error.message);
    throw error;
  }
}

export function preparePublication(db: Database.Database, jobId: string, lease: Lease, input: PrepareInput, now = Date.now()) {
  return prepareCoordinatorPublication(db, jobId, lease, input, now, false);
}
function prepareCoordinatorPublication(db: Database.Database, jobId: string, lease: Lease, input: PrepareInput, now: number, scheduled: boolean) {
  if (!validId(input.idempotency_key) || !HASH.test(input.manifest_hash)) throw new Error("COORDINATOR_PUBLICATION_INVALID");
  const create=db.transaction(()=>{
    const job=db.prepare("SELECT job_key,workflow_id FROM coordinator_jobs WHERE job_id=?").get(jobId) as {job_key:string;workflow_id:string}|undefined;
    if(!job)throw new Error("COORDINATOR_JOB_NOT_FOUND");
    if (isScheduledJob(db,jobId) !== scheduled) throw Error("COORDINATOR_JOB_LANE_CONFLICT");
    if(isContentWorkflow(job.workflow_id))throw Error("CONTENT_PUBLICATION_NOT_ENABLED");
    if(job.workflow_id===BBC_WORKFLOW_ID&&!youtubeJobAdmissionAllowed(db,jobId,bbcVideoId(job.job_key)??job.job_key,getJob(db,jobId)?.checkpoint.source_channel_id,now))throw Error("YOUTUBE_ADMISSION_REQUIRED");
    const target={...input.target,material_id:input.target.material_id||originalMaterialId(job.job_key)||`bbc_${bbcVideoId(job.job_key)??job.job_key}`},targetKey=hashCanonical({project:target.project,bucket:target.bucket,uid:target.uid,material_id:target.material_id});
    const requestHash = hashCanonical({job_id:jobId,manifest_hash:input.manifest_hash,target,quality_receipt_id:input.quality_receipt_id});
    const existing=db.prepare("SELECT publication_id,manifest_hash,state,request_hash,receipt_json,idempotency_key,publication_generation,target_key,target_json,request_worker_id FROM coordinator_publications WHERE job_id=? AND idempotency_key=?").get(jobId,input.idempotency_key) as any;
    if(existing){if(existing.request_worker_id!==lease.worker_id||existing.request_hash!==requestHash||existing.manifest_hash!==input.manifest_hash)throw new Error("COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT");return existing;}
    const row=assertLease(db,jobId,lease,now);
    assertRecoveryEvidence(db,jobId,lease);
    if(row.stage!=="FIREBASE_SYNCHRONIZATION")throw new Error("COORDINATOR_PUBLICATION_STAGE_INVALID");
    const checkpoint=getJob(db,jobId)!.checkpoint;
    if(checkpoint.quality_pipeline_version===3){assertV3Freeze(db,jobId,checkpoint);assertV3Learning(db,jobId,checkpoint);assertV3FinalPreflight(db,jobId,checkpoint);}
    const quality=db.prepare("SELECT dependency_hash,stage,producer_worker_id,fencing_token,receipt_sha256,payload_json FROM coordinator_quality_receipts WHERE receipt_id=? AND job_id=? AND receipt_type='firebase_publication_quality'").get(input.quality_receipt_id,jobId) as {dependency_hash:string;stage:string;producer_worker_id:string;fencing_token:number;receipt_sha256:string;payload_json:string}|undefined;
    if(!quality||quality.dependency_hash!==input.manifest_hash||quality.stage!==row.stage||quality.producer_worker_id!==lease.worker_id||quality.fencing_token!==lease.fencing_token)throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_REQUIRED");
    const qualityPayload=v3Object(JSON.parse(quality.payload_json));
    if(hashCanonical(qualityPayload)!==quality.receipt_sha256)throw new Error("COORDINATOR_PUBLICATION_QUALITY_RECEIPT_INVALID");
    assertPublicationQualityPayload(qualityPayload);
    const saved=insertCoordinatorPublication(db,jobId,{...input,target},lease,targetKey,requestHash,now);
    // Atomically fence all subsequent writes from the submitting Worker while publication owns the job.
    db.prepare("UPDATE coordinator_jobs SET status='BLOCKED',lease_owner=NULL,lease_until_ms=NULL,fencing_token=fencing_token+1,updated_at_ms=? WHERE job_id=? AND fencing_token=?")
      .run(now,jobId,lease.fencing_token);
    clearRecovery(db,jobId,lease.fencing_token);
    event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"PUBLICATION_PREPARED",fencing_token:lease.fencing_token,payload:{publication_id:saved.publication_id,idempotency_key:input.idempotency_key,manifest_hash:input.manifest_hash,state:"REQUESTED",publication_generation:saved.publication_generation},now});
    return saved;
  });
  const saved=create.immediate() as {publication_id:string;manifest_hash:string;state:string;request_hash:string;receipt_json:string|null;idempotency_key:string;publication_generation:number;target_json:string};
  return {publication_id:saved.publication_id,idempotency_key:saved.idempotency_key,manifest_hash:saved.manifest_hash,state:saved.state,publication_generation:saved.publication_generation,target:JSON.parse(saved.target_json),prior_receipt:saved.receipt_json?JSON.parse(saved.receipt_json):null};
}

function isScheduledJob(db: Database.Database, jobId: string): boolean {
  return !!schedulerRoot(db) && !!db.prepare("SELECT 1 FROM coordinator_jobs WHERE job_id=? AND lane='SCHEDULED'").get(jobId);
}

export function isScheduledPublication(db: Database.Database, publicationId: string): boolean {
  return !!schedulerRoot(db) && !!db.prepare("SELECT 1 FROM scheduler_reservations WHERE publication_id=?").get(publicationId);
}

class SchedulerRejection extends Error {}

/** Reserve capacity with the original quality, publication and worker-fencing writes. */
export function prepareScheduledPublication(db: Database.Database, jobId: string, lease: Lease, input: PrepareInput,
  work: SchedulerWork, hashes: Pick<PublicationBinding,"mediaHash"|"subtitleHash"|"learningHash"|"catalogHash">,
  now = Date.now()): Decision<PublicationBinding> {
  const root = schedulerRoot(db);
  if (!root) return reject("SCHEDULER_NOT_ENABLED");
  return db.transaction(() => {
    if (!observeSchedulerClock(db,now)) return reject("CLOCK_REVIEW");
    if (work.actor.role !== "OWNER" || !runtimeAdmission(root.contract,work.actor.contract,true).ok ||
        work.actor.principal !== lease.worker_id) return reject("ACTION_NOT_AUTHORIZED");
    const relation = db.prepare(`SELECT x.source,j.job_key,j.fencing_token,j.status FROM scheduler_run_jobs x
      JOIN coordinator_jobs j USING(job_id) WHERE x.job_id=? AND x.run_id=? AND j.lane='SCHEDULED' AND j.workflow_id=?`)
      .get(jobId,work.runId,root.scope.workflowId) as {source:string;job_key:string;fencing_token:number;status:string}|undefined;
    if (!relation || input.target.project !== root.scope.target.project || input.target.bucket !== root.scope.target.bucket ||
        input.target.uid !== root.scope.target.ownerUid || input.target.material_id !== `bbc_${relation.job_key}`)
      return reject("PUBLICATION_INPUT_MISMATCH");
    const prior = db.prepare(`SELECT authorized_fencing_token FROM coordinator_publications
      WHERE job_id=? AND idempotency_key=? AND request_worker_id=?`).get(jobId,input.idempotency_key,lease.worker_id) as
      {authorized_fencing_token:number}|undefined;
    if (prior && (prior.authorized_fencing_token !== lease.fencing_token ||
        relation.fencing_token !== lease.fencing_token+1 || !["BLOCKED","COMPLETED"].includes(relation.status)))
      return reject("STALE_FENCE");
    try {
      return db.transaction(() => {
        if (!prior) {
          try { assertLease(db,jobId,lease,now); }
          catch { throw new SchedulerRejection("STALE_FENCE"); }
        }
        const prepared = prepareCoordinatorPublication(db,jobId,lease,input,now,true);
        const quality = db.prepare("SELECT receipt_sha256 FROM coordinator_quality_receipts WHERE receipt_id=?")
          .get(input.quality_receipt_id) as {receipt_sha256:string};
        const binding: PublicationBinding = {
          ...hashes, publicationId:prepared.publication_id,generation:prepared.publication_generation,manifestHash:prepared.manifest_hash,
          target:root.scope.target,videoId:relation.job_key,qualityReceiptId:input.quality_receipt_id,qualityDigest:quality.receipt_sha256,
          publisherContract:root.contract.publisherContract,catalogProtocol:3,
        };
        const result = applySchedulerCommand(db,{type:"RESERVE_PUBLICATION",runId:work.runId,binding,
          source:JSON.parse(relation.source) as SourceEvidence,qualityVerified:true},work.actor,now,{maintenance:!!effectiveSession(db)});
        if (!result.ok) throw new SchedulerRejection(result.reason);
        return accept(binding);
      })();
    } catch (error) {
      if (error instanceof SchedulerRejection) return reject(error.message);
      throw error;
    }
  }).immediate();
}

/** Read-only evidence gate for the owner-authorized private Sync V3 canary.
 * Workers cannot create a publication from this result. */
export function inspectPrivateContentPublication(db:Database.Database,jobId:string,target:PublicationTarget,nativeManifestSha:string){
 const job=getJob(db,jobId);
 if(!job||!isContentWorkflow(job.workflow_id))throw Error("CONTENT_PUBLICATION_JOB_INVALID");
 const cp=job.checkpoint,i=contentIdentity(cp.content_identity),ref=i.ref;
 if(i.workflowId!==job.workflow_id||i.jobKey!==job.job_key||ref.scope!=="private"||ref.ownerId!==target.uid||ref.materialId!==target.material_id)throw Error("CONTENT_PUBLICATION_TARGET_MISMATCH");
 if(!HASH.test(nativeManifestSha)||job.title.trim().length<1||job.title.trim().length>80)throw Error("CONTENT_PUBLICATION_POLICY_INVALID");
 const h=v3Object(cp.hashes),manifest=cp.content_publication_manifest_sha256,index=cp.content_occurrence_index_sha256;
 for(const sha of [h.media,h.subtitle,h.learning_content,manifest,index])if(typeof sha!=="string"||!HASH.test(sha))throw Error("CONTENT_PUBLICATION_HASHES_REQUIRED");
 const dep=hashCanonical({media:h.media,subtitle:h.subtitle,learning_content:h.learning_content});
 const refs=listJobArtifacts(db,jobId) as Array<Record<string,unknown>>;
 const evidence=(stage:string,role:string,digest:unknown,dependency?:unknown)=>{
  if(typeof digest!=="string"||!HASH.test(digest)||!refs.some(r=>r.stage===stage&&r.artifact_type===role&&r.sha256===digest&&(dependency===undefined||r.dependency_hash===dependency)))throw Error("CONTENT_PUBLICATION_ARTIFACT_CHAIN_INVALID:"+role);
 };
 const reviewed=(stage:string,role:string,dependency:unknown,check:(p:Record<string,unknown>,version:string)=>boolean)=>{
  if(typeof dependency!=="string"||!HASH.test(dependency))throw Error("CONTENT_PUBLICATION_REVIEW_CHAIN_INVALID:"+role);
  const rows=db.prepare("SELECT receipt_id,receipt_sha256,validator_version,payload_json FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? AND dependency_hash=?").all(jobId,stage,role,dependency) as Array<{receipt_id:string;receipt_sha256:string;validator_version:string;payload_json:string}>;
  for(const r of rows){const p=v3Object(JSON.parse(r.payload_json));if(hashCanonical(p)===r.receipt_sha256&&check(p,r.validator_version))return {...r,payload:p};}
  throw Error("CONTENT_PUBLICATION_REVIEW_CHAIN_INVALID:"+role);
 };
 const approved=(p:Record<string,unknown>)=>p.approved===true&&typeof p.reviewer==="string"&&p.reviewer.trim().length>0&&typeof p.notes==="string"&&p.notes.trim().length>0;
 if(i.identity.productionType==="authentic"){
  const meta=refs.filter(r=>r.stage==="DISCOVERY"&&r.artifact_type==="source_metadata");
  if(meta.length!==1)throw Error("CONTENT_PUBLICATION_SOURCE_METADATA_INVALID");
  const candidate=v3Object(cp.source_candidate);
  reviewed("SOURCE_VALIDATION","source_review",meta[0]!.sha256,p=>approved(p)&&p.scope==="private"&&p.sourceId===i.identity.sourceId&&p.sourceUrl===candidate.sourceUrl&&p.metadataSha256===meta[0]!.sha256&&typeof p.termsUrl==="string");
  evidence("MEDIA_ACQUISITION","media",h.media);
  evidence("TRANSCRIPT_ACQUISITION","transcript",cp.transcript_sha256,h.media);
  reviewed("TRANSCRIPT_ACQUISITION","transcript_review",cp.transcript_sha256,p=>approved(p)&&p.mediaSha256===h.media);
 }else{
  evidence("TOPIC_DISCOVERY","source_metadata",cp.topic_sha256);
  evidence("FACT_VERIFICATION","fact_sources",cp.fact_sha256);
  evidence("SCRIPT_GENERATION","script",cp.script_sha256);
  reviewed("FACT_VERIFICATION","fact_review",cp.fact_sha256,approved);
  reviewed("SCRIPT_GENERATION","script_review",cp.script_sha256,approved);
  evidence("AUDIO_GENERATION","media",h.media);
  const g=db.prepare("SELECT state,result_json FROM coordinator_original_generation WHERE job_id=?").get(jobId) as {state:string;result_json:string|null}|undefined;
  if(g?.state!=="COMPLETED"||generationResultSchema.parse(JSON.parse(g.result_json!)).mediaSha256!==h.media)throw Error("CONTENT_PUBLICATION_GENERATION_INCOMPLETE");
 }
 const forced=i.identity.productionType==="ai_generated"&&cp.forced_alignment_sha256!==undefined;
 if(forced&&cp.asr_summary_sha256!==undefined)throw Error("ORIGINAL_ALIGNMENT_EVIDENCE_AMBIGUOUS");
 const summary=forced?cp.forced_alignment_sha256:cp.asr_summary_sha256;
 evidence("ALIGNMENT",forced?"forced_alignment_evidence":"asr_summary",summary,h.media);
 evidence("ALIGNMENT","aligned_transcript",cp.alignment_sha256,h.media);
 reviewed("ALIGNMENT","alignment_review",cp.alignment_sha256,p=>approved(p)&&p.mediaSha256===h.media&&p.summarySha256===summary&&(!forced||p.method==="forced_alignment"&&p.scriptSha256===cp.script_sha256&&p.quality==="structural-only"));
 evidence("SUBTITLE_GENERATION","bilingual_srt",h.subtitle,cp.alignment_sha256);
 reviewed("SUBTITLE_REVIEW","subtitle_review",h.subtitle,p=>approved(p)&&p.mediaSha256===h.media&&p.alignmentSha256===cp.alignment_sha256);
 evidence("LEARNING_CONTENT_GENERATION","learning_content",h.learning_content,h.subtitle);
 reviewed("LEARNING_CONTENT_GENERATION","learning_review",h.learning_content,p=>approved(p)&&p.subtitleSha256===h.subtitle);
 evidence("CONTENT_VALIDATION","content_manifest",manifest,dep);
 evidence("CONTENT_VALIDATION","occurrence_index",index,dep);
 reviewed("CONTENT_VALIDATION","content_validation",dep,p=>p.status==="PASSED"&&p.manifestSha256===manifest&&p.indexSha256===index&&hashCanonical(p.hashes)===dep);
 const native=reviewed("CONTENT_VALIDATION","native_validation",dep,(p,v)=>v==="coordinator-native-dart-v1"&&p.source===v&&p.status==="PASSED"&&p.engine==="ELP Dart VM"&&p.native_manifest_sha256===nativeManifestSha&&p.media_sha256===h.media&&p.subtitle_sha256===h.subtitle&&p.learning_content_sha256===h.learning_content);
 return {job,identity:i.identity,ref,manifestSha256:String(manifest),native,refs,hashes:h,qualityGate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true,native_validation:true}};
}
/** Revalidate only a pending, unqueued exact private release against the current
 * Native Bundle; retained artifacts and generation spend are not altered. */
export function revalidatePrivateContentCanary(db:Database.Database,jobId:string,target:PublicationTarget,releaseId:string,manifestSha256:string,now=Date.now()){
 return db.transaction(()=>{
  const job=getJob(db,jobId);
  if(!job||!isContentWorkflow(job.workflow_id))throw Error("CONTENT_PUBLICATION_JOB_INVALID");
  const identity=contentIdentity(job.checkpoint.content_identity);
  if(identity.workflowId!==job.workflow_id||identity.jobKey!==job.job_key||identity.ref.scope!=="private"||identity.ref.ownerId!==target.uid||identity.ref.materialId!==target.material_id||identity.ref.releaseId!==releaseId||job.checkpoint.content_publication_manifest_sha256!==manifestSha256)throw Error("CONTENT_PUBLICATION_TARGET_MISMATCH");
  if(job.stage!=="PUBLICATION"||job.status!=="PENDING"||job.lease_owner!==null||db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=?").get(jobId))throw Error("CONTENT_PUBLICATION_STAGE_INVALID");
  if(effectiveSession(db)||activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}))throw Error("CONTENT_PUBLICATION_MAINTENANCE_HOLD");
  const stage=contentWorkflowDefinition(identity.workflowId).stages.find(s=>s.id==="CONTENT_VALIDATION")!;
  const checkpoint={...job.checkpoint,quality_gate:{...v3Object(job.checkpoint.quality_gate),native_validation:false}};
  db.prepare("UPDATE coordinator_jobs SET stage='CONTENT_VALIDATION',attempt=0,required_capabilities_json=?,checkpoint_json=?,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND stage='PUBLICATION' AND status='PENDING'").run(JSON.stringify(stage.required_capabilities??[]),JSON.stringify(checkpoint),now,now,jobId);
  event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"PRIVATE_CONTENT_NATIVE_REVALIDATION_REQUESTED",payload:{materialId:target.material_id,releaseId,manifestSha256},now});
  return {job_id:jobId,stage:"CONTENT_VALIDATION",status:"PENDING"};
 }).immediate();
}
/** Single-material, explicit admin admission, atomically owned by the existing
 * Publisher. No worker-supplied quality gate, no automatic scheduling. */
export function preparePrivateContentCanary(db:Database.Database,jobId:string,target:PublicationTarget,nativeManifestSha:string,input:{releaseId:string;manifestSha256:string;category:string;reviewEvidence:string},now=Date.now()){
 return db.transaction(()=>{
  const plan=inspectPrivateContentPublication(db,jobId,target,nativeManifestSha);
  if(plan.ref.releaseId!==input.releaseId||plan.manifestSha256!==input.manifestSha256||!input.category.trim()||input.category.length>80||input.reviewEvidence.trim().length<12||input.reviewEvidence.length>2000)throw Error("CONTENT_PUBLICATION_APPROVAL_MISMATCH");
  const targetKey=hashCanonical(target),requestHash=hashCanonical({jobId,target,nativeManifestSha,...input});
  const existing=db.prepare("SELECT * FROM coordinator_publications WHERE job_id=?").all(jobId) as Array<PublicationRow&{request_hash:string}>;
  if(existing.length){if(existing.length!==1||existing[0]!.request_hash!==requestHash)throw Error("CONTENT_PUBLICATION_APPROVAL_CONFLICT");return {publication_id:existing[0]!.publication_id,state:existing[0]!.state,manifest_hash:existing[0]!.manifest_hash};}
  if(effectiveSession(db)||activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}))throw Error("CONTENT_PUBLICATION_MAINTENANCE_HOLD");
  if(plan.job.stage!=="PUBLICATION"||plan.job.status!=="PENDING"||plan.job.lease_owner!==null)throw Error("CONTENT_PUBLICATION_STAGE_INVALID");
  if(db.prepare("SELECT 1 FROM coordinator_publications WHERE target_key=?").get(targetKey))throw Error("CONTENT_PUBLICATION_TARGET_ALREADY_USED");
  const publicationId=randomUUID();
  db.prepare("INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,target_key,target_json,publication_generation,quality_receipt_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'REQUESTED',?,?,?,?,?,?,?)").run(publicationId,jobId,"private-content-canary-v1",plan.manifestSha256,requestHash,targetKey,JSON.stringify(target),1,plan.native.receipt_id,now,now);
  const cp={...plan.job.checkpoint,category:input.category,quality_gate:plan.qualityGate};
  db.prepare("UPDATE coordinator_jobs SET checkpoint_json=?,status='BLOCKED',updated_at_ms=? WHERE job_id=? AND stage='PUBLICATION' AND status='PENDING'").run(JSON.stringify(cp),now,jobId);
  event(db,{workflow_id:plan.job.workflow_id,job_id:jobId,event_type:"PRIVATE_CONTENT_CANARY_APPROVED",payload:{publicationId,target,releaseId:input.releaseId,manifestSha256:input.manifestSha256,nativeReceiptId:plan.native.receipt_id,reviewEvidence:input.reviewEvidence,category:input.category},now});
  return {publication_id:publicationId,state:"REQUESTED",manifest_hash:plan.manifestSha256};
 }).immediate();
}

export type PublicationRow={publication_id:string;job_id:string;manifest_hash:string;state:string;target_key:string;target_json:string;publication_generation:number;quality_receipt_id:string;publisher_owner:string|null;publisher_lease_until_ms:number|null;execution_attempt:number;request_worker_id:string|null;authorized_fencing_token:number|null};
export function claimPublication(db:Database.Database,owner:string,now=Date.now(),leaseMs=120_000,canaryMaterialId?:string,unifiedMaterialId?:string,productionWorkerId?:string,contentPublicationEnabled=false):PublicationRow|null{
  return claimCoordinatorPublication(db,owner,now,leaseMs,undefined,canaryMaterialId,unifiedMaterialId,productionWorkerId,contentPublicationEnabled);
}
export function claimScheduledPublication(db:Database.Database,actor:SchedulerActor,publicationId:string,now=Date.now(),leaseMs=120_000):PublicationRow|null{
  return claimCoordinatorPublication(db,actor.principal,now,leaseMs,{actor,publicationId});
}
export function claimI03Publication(db:Database.Database,actor:SchedulerActor,publicationId:string,now:number,leaseMs:number,recovery:boolean):PublicationRow|null {
  if (!db.inTransaction) throw Error("COORDINATOR_EFFECT_TRANSACTION_REQUIRED");
  return claimCoordinatorPublication(db,actor.principal,now,leaseMs,{actor,publicationId,i03:true,recovery});
}
function isI03Publication(db:Database.Database,publicationId:string):boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='publication_effect_intents'").get() &&
    !!db.prepare("SELECT 1 FROM publication_effect_intents WHERE publication_id=?").get(publicationId);
}
function claimCoordinatorPublication(db:Database.Database,owner:string,now:number,leaseMs:number,
  scheduled?: {actor:SchedulerActor;publicationId:string;i03?:boolean;recovery?:boolean},
  canaryMaterialId?:string,unifiedMaterialId?:string,productionWorkerId?:string,contentPublicationEnabled=false):PublicationRow|null{
  if(!scheduled){
    if(canaryMaterialId!==undefined&&!/^[A-Za-z0-9_-]{1,128}$/.test(canaryMaterialId))throw Error("COORDINATOR_PROJECTION_CANARY_INVALID");
    if(unifiedMaterialId!==undefined&&(!/^content_[a-f0-9]{64}$/.test(unifiedMaterialId)||canaryMaterialId!==undefined))throw Error("CONTENT_PUBLICATION_CANARY_INVALID");
  }
  const unifiedFilter=scheduled?"":contentPublicationEnabled?
   " AND EXISTS (SELECT 1 FROM coordinator_jobs j WHERE j.job_id=coordinator_publications.job_id)":unifiedMaterialId===undefined?
   " AND NOT EXISTS (SELECT 1 FROM coordinator_jobs j WHERE j.job_id=coordinator_publications.job_id AND j.workflow_id IN ('authentic-content-v1','original-content-v1'))":
   " AND (json_extract(target_json,'$.material_id')=? OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM coordinator_original_production p JOIN coordinator_workers w ON w.worker_id=p.worker_id WHERE p.job_id=coordinator_publications.job_id AND p.material_id=json_extract(target_json,'$.material_id') AND p.worker_id=? AND w.platform='linux' AND w.revoked_at_ms IS NULL AND EXISTS (SELECT 1 FROM json_each(w.capabilities_json) c WHERE c.value='content.production.publish')))) AND EXISTS (SELECT 1 FROM coordinator_jobs j WHERE j.job_id=coordinator_publications.job_id AND j.workflow_id IN ('authentic-content-v1','original-content-v1'))";
  const claim=db.transaction(()=>{
    const root = schedulerRoot(db);
    if (scheduled && (!root || !observeSchedulerClock(db,now) || scheduled.actor.role !== "PUBLISHER" ||
        !runtimeAdmission(root.contract,scheduled.actor.contract,true).ok ||
        isI03Publication(db,scheduled.publicationId)!==(scheduled.i03===true) ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 120_000)) return null;
    if(effectiveSession(db)||activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}))return null;
    const states = scheduled?.recovery ? "'PUBLISHING','VERIFYING','RECONCILE_REQUIRED','COMPLETED'" :
      scheduled ? "'REQUESTED','PUBLISHING','RECONCILE_REQUIRED','RETRYABLE_FAILURE'" : "'REQUESTED','RECONCILE_REQUIRED','RETRYABLE_FAILURE'";
    const filter = scheduled
      ? ` AND publication_id=? AND EXISTS (SELECT 1 FROM scheduler_reservations sr JOIN scheduler_runs run ON run.run_id=sr.run_id
          WHERE sr.publication_id=coordinator_publications.publication_id AND (
            EXISTS (SELECT 1 FROM scheduler_effects e WHERE e.publication_id=sr.publication_id AND e.unresolved=1)
            OR EXISTS (SELECT 1 FROM json_each(run.body,'$.reservations') x
              WHERE json_extract(x.value,'$.binding.publicationId')=sr.publication_id
                AND json_extract(x.value,'$.status') IN ('RESERVED','VERIFIED'))))`
      : (root ? " AND NOT EXISTS (SELECT 1 FROM scheduler_run_jobs WHERE job_id=coordinator_publications.job_id)" : "") +
        " AND (? IS NULL OR (json_extract(target_json,'$.material_id')=? AND NOT EXISTS (SELECT 1 FROM coordinator_publications prior WHERE prior.state='COMPLETED' AND json_extract(prior.target_json,'$.material_id')=?)))" +
        unifiedFilter +
        " AND NOT EXISTS (SELECT 1 FROM coordinator_youtube_daily_admission a WHERE a.job_id=coordinator_publications.job_id AND NOT EXISTS (SELECT 1 FROM coordinator_youtube_channel_admission g JOIN coordinator_discovery_registry r ON r.id=1 JOIN json_each(r.sources_json) s WHERE g.channel_id=a.channel_id AND g.source_id=a.source_id AND g.enabled=1 AND (g.valid_until_ms IS NULL OR g.valid_until_ms>?) AND json_extract(s.value,'$.sourceId')=g.source_id AND json_extract(s.value,'$.channelId')=g.channel_id AND json_extract(s.value,'$.enabled')=1))";
    if (scheduled && root && !db.prepare("SELECT 1 FROM scheduler_effects WHERE publication_id=?").get(scheduled.publicationId)) {
      const run = db.prepare("SELECT run_id FROM scheduler_reservations WHERE publication_id=?")
        .get(scheduled.publicationId) as {run_id:string}|undefined;
      if (!run || !activeSchedulerRun(db,run.run_id,now) || scheduled.actor.grantActive !== true ||
          !scheduledFlagsAllow(schedulerFlags(scheduled.actor),"DISPATCH") ||
          !resourceAdmission({...scheduled.actor.resources,manualDemand:scheduled.actor.resources.manualDemand ||
            schedulerManualDemand(db,root.scope.workflowId,now)}).ok) return null;
    }
    const params = scheduled
      ? [scheduled.publicationId]
      : [canaryMaterialId??null,canaryMaterialId??null,canaryMaterialId??null,...(!contentPublicationEnabled&&unifiedMaterialId!==undefined?[unifiedMaterialId,productionWorkerId??null,productionWorkerId??null]:[]),now];
    const row=db.prepare(`SELECT * FROM coordinator_publications WHERE state IN (${states}) AND (publisher_lease_until_ms IS NULL OR publisher_lease_until_ms<=?)${filter} ORDER BY created_at_ms LIMIT 1`).get(now,...params) as PublicationRow|undefined;
    if(!row)return null;
    const changed=db.prepare("UPDATE coordinator_publications SET state='PUBLISHING',publisher_owner=?,publisher_lease_until_ms=?,execution_attempt=execution_attempt+1,updated_at_ms=? WHERE publication_id=? AND (publisher_lease_until_ms IS NULL OR publisher_lease_until_ms<=?)").run(owner,now+leaseMs,now,row.publication_id,now).changes;
    if(changed!==1)return null;
    db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,event_type,payload_json,occurred_at_ms) SELECT ?,workflow_id,?,'PUBLISHER_CLAIMED',?,? FROM coordinator_jobs WHERE job_id=?").run(randomUUID(),row.job_id,JSON.stringify({publication_id:row.publication_id,attempt:row.execution_attempt+1}),now,row.job_id);
    return db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=?").get(row.publication_id) as PublicationRow;
  });return claim.immediate();
}
/** Internal authority snapshot only: this is not a bearer grant and must not
 * be returned to an untrusted worker as proof of Firebase ownership.
 * The caller must serialize target issue/revoke with the lease lifecycle. */
export function readContentPublicationClaim(db:Database.Database,publicationId:string,owner:string,expectedTarget:{project:string;bucket:string;uid:string;material_id:string},now=Date.now()){
  const row=db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=? AND publisher_owner=? AND state='PUBLISHING' AND publisher_lease_until_ms>?").get(publicationId,owner,now) as PublicationRow|undefined;
  if(!row||!row.publisher_lease_until_ms||row.publisher_lease_until_ms>now+120_000||!Number.isSafeInteger(row.execution_attempt)||row.execution_attempt<1||!Number.isSafeInteger(row.publication_generation)||row.publication_generation<1)throw Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
  const target=JSON.parse(row.target_json);
  if(!["project","bucket","uid","material_id"].every(k=>target[k]===expectedTarget[k as keyof typeof expectedTarget]))throw Error("COORDINATOR_PUBLICATION_TARGET_MISMATCH");
  return {publicationId:row.publication_id,publicationGeneration:row.publication_generation,executionAttempt:row.execution_attempt,
    leaseUntilMs:row.publisher_lease_until_ms,ownerId:target.uid as string,materialId:target.material_id as string,state:"PUBLISHING" as const};
}

export function renewPublicationOwnership(db:Database.Database,publicationId:string,owner:string,now=Date.now(),leaseMs=120_000){
  if (isScheduledPublication(db,publicationId)) throw Error("COORDINATOR_PUBLICATION_LANE_CONFLICT");
  const changed=db.prepare("UPDATE coordinator_publications SET publisher_lease_until_ms=?,updated_at_ms=? WHERE publication_id=? AND publisher_owner=? AND state='PUBLISHING' AND publisher_lease_until_ms>?").run(now+leaseMs,now,publicationId,owner,now).changes;
  if(changed!==1)throw new Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
}
export function finishPublication(db:Database.Database,row:PublicationRow,owner:string,receipt:Record<string,unknown>,now=Date.now()){
  if (isScheduledPublication(db,row.publication_id)) throw Error("COORDINATOR_PUBLICATION_LANE_CONFLICT");
  finishCoordinatorPublication(db,row,owner,receipt,now);
}
function finishCoordinatorPublication(db:Database.Database,row:PublicationRow,owner:string,receipt:Record<string,unknown>,now:number){
  const finish=db.transaction(()=>{
    const current=db.prepare("SELECT * FROM coordinator_publications WHERE publication_id=?").get(row.publication_id) as PublicationRow|undefined;
    if(!current||current.publisher_owner!==owner||!current.publisher_lease_until_ms||current.publisher_lease_until_ms<=now||current.state!=="PUBLISHING")throw new Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
    const receiptJson=JSON.stringify(receipt);
    db.prepare("UPDATE coordinator_publications SET state='COMPLETED',receipt_json=?,publisher_owner=NULL,publisher_lease_until_ms=NULL,last_error_code=NULL,updated_at_ms=? WHERE publication_id=? AND publisher_owner=?").run(receiptJson,now,row.publication_id,owner);
    db.prepare("UPDATE coordinator_jobs SET stage=CASE WHEN workflow_id IN ('authentic-content-v1','original-content-v1') THEN 'FINAL_VERIFICATION' ELSE stage END,status='COMPLETED',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE job_id=? AND status='BLOCKED'").run(now,row.job_id);
    db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,job_id,event_type,payload_json,occurred_at_ms) SELECT ?,workflow_id,?,'PUBLICATION_COMPLETED',?,? FROM coordinator_jobs WHERE job_id=?").run(randomUUID(),row.job_id,JSON.stringify({publication_id:row.publication_id,receipt_hash:hashCanonical(receipt)}),now,row.job_id);
    reconcileScheduleStopConditions(db,now);
  });finish.immediate();
}
export function failPublication(db:Database.Database,row:PublicationRow,owner:string,errorCode:string,now=Date.now()){
  if (isScheduledPublication(db,row.publication_id)) throw Error("COORDINATOR_PUBLICATION_LANE_CONFLICT");
  if(!/^[A-Z0-9_]{1,100}$/.test(errorCode))errorCode="COORDINATOR_PUBLICATION_FAILED";
  const permanent=/_INVALID|_MISMATCH|_MISSING|_REQUIRED|_AMBIGUOUS|_CONFLICT|_UNSUPPORTED|_TOO_LONG|_STALE|VIDEO_ID_INVALID|LOCAL_QUALITY_GATE_FAILED/.test(errorCode);
  const next=permanent?"PERMANENT_FAILURE":"RECONCILE_REQUIRED";
  const changed=db.prepare("UPDATE coordinator_publications SET state=?,publisher_owner=NULL,publisher_lease_until_ms=?,last_error_code=?,updated_at_ms=? WHERE publication_id=? AND publisher_owner=? AND publisher_lease_until_ms>?").run(next,permanent?null:now+5_000,errorCode,now,row.publication_id,owner,now).changes;
  if(changed!==1)throw new Error("COORDINATOR_PUBLISHER_OWNERSHIP_LOST");
  if(permanent)db.prepare("UPDATE coordinator_jobs SET status='FAILED',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE job_id=? AND status='BLOCKED'").run(now,row.job_id);
}

type PublisherCommand = Extract<CoreCommand, {type:"RECORD_DISPATCH"|"OBSERVE_EFFECT"|"RECORD_RECEIPT"}>;
type WithoutOwnership<T> = T extends PublisherCommand ? Omit<T,"ownership"> : never;
export function applyScheduledPublisherCommand(db: Database.Database, actor: SchedulerActor, submittedFence: number,
  input: WithoutOwnership<PublisherCommand>, now = Date.now(), releaseUnsent: readonly string[] = []): Decision<string> {
  const root = schedulerRoot(db);
  if (!root) return reject("SCHEDULER_NOT_ENABLED");
  return db.transaction(() => {
    if (!observeSchedulerClock(db,now)) return reject("CLOCK_REVIEW");
    if (isI03Publication(db,input.publicationId)) return reject("COORDINATOR_EFFECT_PERMIT_REQUIRED");
    if (actor.role !== "PUBLISHER" || !runtimeAdmission(root.contract,actor.contract,true).ok ||
        !["RECORD_DISPATCH","OBSERVE_EFFECT","RECORD_RECEIPT"].includes(input.type)) return reject("ACTION_NOT_AUTHORIZED");
    const row = db.prepare(`SELECT p.* FROM coordinator_publications p JOIN scheduler_reservations x USING(publication_id)
      WHERE p.publication_id=? AND x.run_id=?`).get(input.publicationId,input.runId) as
      (PublicationRow & {receipt_json:string|null})|undefined;
    const final = row?.state === "COMPLETED" && row.receipt_json ? JSON.parse(row.receipt_json) as {scheduler_owner?:string} : null;
    const active = row?.state === "PUBLISHING" && row.publisher_owner === actor.principal &&
      row.publisher_lease_until_ms !== null && row.publisher_lease_until_ms > now;
    if (!row || row.execution_attempt !== submittedFence ||
        (!active && !(input.type === "RECORD_RECEIPT" && final?.scheduler_owner === actor.principal))) return reject("STALE_FENCE");
    const proofs = input.type === "OBSERVE_EFFECT" && instant(input.effectAtMs) && releaseUnsent.length > 0
      ? (db.prepare(`SELECT publication_id FROM coordinator_publications JOIN scheduler_reservations USING(publication_id)
          WHERE publication_id IN (SELECT value FROM json_each(?)) AND state='REQUESTED'
          AND execution_attempt=0 AND run_id IN
          (SELECT run_id FROM scheduler_runs WHERE business_date=?)`)
          .all(JSON.stringify(releaseUnsent),taipeiBusinessDate(input.effectAtMs)) as {publication_id:string}[])
        .map(value => ({publicationId:value.publication_id,evidenceDigest:commandDigest(["coordinator-unsent",value.publication_id])}))
      : [];
    const command = {...input,ownership:{submittedFence,currentFence:row.execution_attempt}} as PublisherCommand;
    const decision = applySchedulerCommand(db,command,actor,now,{
      maintenance:!!effectiveSession(db)||!!activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}),provenUnsentHolds:proofs,
    });
    if (active && decision.ok && ["CREDIT_RECORDED","LATE_RECORDED"].includes(decision.value) && input.type === "RECORD_RECEIPT")
      finishCoordinatorPublication(db,row,actor.principal,{source:"scheduler-synthetic",scheduler_owner:actor.principal,binding:input.binding},now);
    return decision;
  }).immediate();
}

export type EmergencyResource =
 | {kind:"JOB";job_id:string;worker_id:string;fencing_token:number}
 | {kind:"DISCOVERY";sweep_id:string;worker_id:string;agent_slot:number}
 | {kind:"PUBLISHER";publication_id:string;owner:string;publication_generation:number;execution_attempt:number;prior_process_stopped:true;external_write_quiescent:true;readback_sha256:string;observed_at_ms:number};
export function emergencyMaintenanceRevoke(db:Database.Database,actor:Principal,input:{session_id:string;generation:string;expected_state_version:number;reason:string;resource:EmergencyResource},now=Date.now()){
 if(actor.type!=="ADMIN")throw Error("MAINTENANCE_FORBIDDEN");
 return db.transaction(()=>{
  const s=getSession(db,input.session_id),r=input.resource;
  if(s.generation!==input.generation)throw Error("MAINTENANCE_GENERATION_MISMATCH");
  if(s.state_version!==input.expected_state_version)throw Error("MAINTENANCE_STATE_VERSION_MISMATCH");
  if(s.owner_type!=="ADMIN"||s.owner_id!==actor.id||!["DRAINING","DRAINED","RECOVERY_REQUIRED"].includes(s.state)||s.state==="RECOVERY_REQUIRED"&&s.last_error_code!=="ADMIN_TAKEOVER")throw Error("MAINTENANCE_TAKEOVER_REQUIRED");
  if(now-s.heartbeat_at_ms>=120_000||now>=s.deadline_at_ms)throw Error("MAINTENANCE_TAKEOVER_REQUIRED");
  if(!input.reason.trim()||input.reason.length>500)throw Error("MAINTENANCE_INVALID_REQUEST");
  const inScope=(workerId:string)=>s.scope_type==="GLOBAL"||!!db.prepare("SELECT 1 FROM coordinator_workers WHERE worker_id=? AND device_id=?").get(workerId,s.scope_id);
  let disposition:string;
  if(r.kind==="JOB"){
   if(!inScope(r.worker_id))throw Error("MAINTENANCE_FORBIDDEN");
   const job=db.prepare("SELECT job_id,workflow_id,lease_owner,fencing_token,attempt,max_attempts FROM coordinator_jobs WHERE job_id=? AND status='RUNNING' AND lease_owner=? AND fencing_token=?").get(r.job_id,r.worker_id,r.fencing_token) as {job_id:string;workflow_id:string;lease_owner:string;fencing_token:number;attempt:number;max_attempts:number}|undefined;
   if(!job)throw Error("MAINTENANCE_LEASE_STALE");
   disposition=recoveryStatus(db,job.job_id,job.fencing_token)??(job.attempt>=job.max_attempts?"FAILED":"RETRYABLE");
   const backoff=Math.min(60*60_000,1000*2**Math.min(job.attempt,12));
   db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,fencing_token=fencing_token+1,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND status='RUNNING' AND fencing_token=?").run(disposition,now+(disposition==="RETRYABLE"?backoff:0),now,job.job_id,job.fencing_token);
   clearRecovery(db,job.job_id,job.fencing_token);
   event(db,{workflow_id:job.workflow_id,job_id:job.job_id,worker_id:r.worker_id,event_type:"EMERGENCY_LEASE_REVOKED",fencing_token:job.fencing_token,payload:{status:disposition,session_id:s.session_id},now});
  }else if(r.kind==="DISCOVERY"){
   if(!inScope(r.worker_id))throw Error("MAINTENANCE_FORBIDDEN");
   const changed=db.prepare("UPDATE coordinator_bbc_batch_state SET discovery_sweep_id=NULL,discovery_worker_id=NULL,discovery_agent_slot=NULL,discovery_lease_until_ms=NULL,discovery_created_count=0,updated_at_ms=? WHERE id=1 AND discovery_sweep_id=? AND discovery_worker_id=? AND discovery_agent_slot=?").run(now,r.sweep_id,r.worker_id,r.agent_slot).changes;
   if(changed!==1)throw Error("MAINTENANCE_LEASE_STALE");
   // Preserve batch phase. A revoked sweep must never promote deferred jobs.
   disposition="DISCOVERY_REVOKED";
  }else{
   if(s.scope_type!=="GLOBAL")throw Error("MAINTENANCE_FORBIDDEN");
   if(r.prior_process_stopped!==true||r.external_write_quiescent!==true||!HASH.test(r.readback_sha256)||!Number.isSafeInteger(r.observed_at_ms)||r.observed_at_ms<now-120_000||r.observed_at_ms>now+30_000)throw Error("MAINTENANCE_EVIDENCE_REQUIRED");
   const changed=db.prepare("UPDATE coordinator_publications SET state='RECONCILE_REQUIRED',publisher_owner=NULL,publisher_lease_until_ms=NULL,last_error_code='ADMIN_PUBLISHER_RECONCILE_REQUIRED',updated_at_ms=? WHERE publication_id=? AND publisher_owner=? AND publication_generation=? AND execution_attempt=? AND state IN ('PUBLISHING','VERIFYING')").run(now,r.publication_id,r.owner,r.publication_generation,r.execution_attempt).changes;
   if(changed!==1)throw Error("MAINTENANCE_LEASE_STALE");
   disposition="RECONCILE_REQUIRED";
  }
  db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,?)").run(randomUUID(),"system","MAINTENANCE_V2_EMERGENCY_REVOKE",JSON.stringify({actor,session_id:s.session_id,generation:s.generation,reason:input.reason,resource:r,disposition}),now);
  return {session_id:s.session_id,resource_kind:r.kind,disposition,maintenance_released:false};
 }).immediate();
}

/** Administrator-owned single-release activation. The owner is never supplied by a Worker. */
export const ORIGINAL_CANARY_CAPABILITIES=[
 "workflow.original-content-v1","artifact.read","artifact.write","content.discover",
 "content.fact.review","content.script.generate","content.audio.generate","content.align",
 "content.subtitle.generate","content.subtitle.review","content.learning.generate","content.validate"
] as const;
export const ORIGINAL_PRODUCTION_CAPABILITIES=[...ORIGINAL_CANARY_CAPABILITIES,"content.publish","content.production.publish"] as const;
type OriginalCanaryInput={workerId:string;topicId:string;title:string;revision:string};
type OriginalCanaryPolicy={target?:{project:string;bucket:string;uid:string};materialId?:string;generationEnabled:boolean;publisherConfigured:boolean;nativeReady:boolean;projectionConflict:boolean};
export function planOriginalCanary(db:Database.Database,input:OriginalCanaryInput,policy:OriginalCanaryPolicy,now=Date.now()){
 if(!policy.target)throw Error("ORIGINAL_CANARY_OWNER_NOT_CONFIGURED");
 const identity=contentIdentity({schemaVersion:1,sourceId:"elp-original",productionType:"ai_generated",acquisitionType:"tts",topicId:input.topicId,languageLevel:"A1",revision:input.revision,access:{scope:"private",ownerId:policy.target.uid}});
 const worker=db.prepare("SELECT worker_id,platform,capabilities_json,revoked_at_ms FROM coordinator_workers WHERE worker_id=?").get(input.workerId) as {worker_id:string;platform:string;capabilities_json:string;revoked_at_ms:number|null}|undefined;
 const prior=db.prepare("SELECT * FROM coordinator_original_canary_activation WHERE material_id=?").get(identity.ref.materialId) as {material_id:string;release_id:string;job_id:string;worker_id:string;request_hash:string}|undefined;
 const requestHash=hashCanonical({input,ref:identity.ref,project:policy.target.project,bucket:policy.target.bucket});
 const budget=originalBudgetStatus(db,now),blockers:string[]=[];
 if(!worker||worker.platform!=="win32"||worker.revoked_at_ms!==null||!hasBbcWorkflowAccess(JSON.parse(worker.capabilities_json)))blockers.push("ORIGINAL_CANARY_WORKER_NOT_ELIGIBLE");
 if(!policy.generationEnabled)blockers.push("ORIGINAL_GENERATION_DISABLED");
 if(!policy.publisherConfigured||policy.projectionConflict)blockers.push("ORIGINAL_CANARY_PUBLISHER_NOT_READY");
 if(!policy.nativeReady)blockers.push("ORIGINAL_CANARY_NATIVE_NOT_READY");
 if(policy.materialId!==identity.ref.materialId)blockers.push("ORIGINAL_CANARY_MATERIAL_NOT_ENABLED");
 if(!prior&&!budget.canGenerate)blockers.push("ORIGINAL_BUDGET_EXHAUSTED");
 if(effectiveSession(db)||activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}))blockers.push("ORIGINAL_CANARY_MAINTENANCE_HOLD");
 if(prior&&(prior.release_id!==identity.ref.releaseId||prior.worker_id!==input.workerId||prior.request_hash!==requestHash))blockers.push("ORIGINAL_CANARY_ACTIVATION_CONFLICT");
 return {identity,requestHash,budget,blockers,prior,workerCapabilities:worker?JSON.parse(worker.capabilities_json) as string[]:[]};
}
export function activateOriginalCanary(db:Database.Database,input:OriginalCanaryInput,policy:OriginalCanaryPolicy,expectedRequestHash:string,now=Date.now()){
 return db.transaction(()=>{
  const plan=planOriginalCanary(db,input,policy,now);
  if(plan.requestHash!==expectedRequestHash)throw Error("ORIGINAL_CANARY_PLAN_MISMATCH");
  if(plan.blockers.length)throw Error(plan.blockers[0]);
  if(plan.prior){
   if(!ORIGINAL_CANARY_CAPABILITIES.every(c=>plan.workerCapabilities.includes(c)))throw Error("ORIGINAL_CANARY_WORKER_GRANT_CHANGED");
   const job=getJob(db,plan.prior.job_id);
   if(!job||job.job_key!==plan.identity.jobKey)throw Error("ORIGINAL_CANARY_JOB_CONFLICT");
   return {job,created:false,budget:plan.budget};
  }
  if(db.prepare("SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(plan.identity.workflowId,plan.identity.jobKey))throw Error("ORIGINAL_CANARY_JOB_CONFLICT");
  registerWorkflow(db,contentWorkflowDefinition(plan.identity.workflowId),now);
  const created=createJobs(db,plan.identity.workflowId,[{job_key:plan.identity.jobKey,title:input.title,checkpoint:{content_identity:plan.identity.identity}}],now);
  const job=created.jobs[0];
  if(!job||created.newly_created_job_keys.length!==1)throw Error("ORIGINAL_CANARY_JOB_CONFLICT");
  db.prepare("INSERT INTO coordinator_original_canary_activation VALUES(?,?,?,?,?,?)").run(plan.identity.ref.materialId,plan.identity.ref.releaseId,job.job_id,input.workerId,plan.requestHash,now);
  updateWorkerCapabilities(db,input.workerId,[...plan.workerCapabilities,...ORIGINAL_CANARY_CAPABILITIES],now);
  event(db,{workflow_id:job.workflow_id,job_id:job.job_id,worker_id:input.workerId,event_type:"ORIGINAL_CANARY_ACTIVATED",payload:{materialId:plan.identity.ref.materialId,releaseId:plan.identity.ref.releaseId,requestHash:plan.requestHash},now});
  return {job,created:true,budget:plan.budget};
 }).immediate();
}
export function originalCanaryAssignment(db:Database.Database,materialId:string|undefined,workerId:string){
 if(!materialId)return null;
 const row=db.prepare("SELECT a.job_id,j.job_key FROM coordinator_original_canary_activation a JOIN coordinator_jobs j ON j.job_id=a.job_id WHERE a.material_id=? AND a.worker_id=? AND j.workflow_id='original-content-v1'").get(materialId,workerId) as {job_id:string;job_key:string}|undefined;
 return row??null;
}
/** Owner-configured Linux execution identity. Requesters cannot choose a Firebase
 * owner, worker, revision, budget or publication target. */
export function requestOriginalProduction(db:Database.Database,requester:string,requestId:string,
 input:{title:string;level:"A1"|"A2"},policy:{workerId?:string;ownerId?:string;enabled:boolean},now=Date.now()){
 const title=input.title.trim().replace(/\s+/g," ");
 if(!title||title.length>80||!["A1","A2"].includes(input.level)||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(requestId))
   throw Error("ORIGINAL_REQUEST_INVALID");
 return db.transaction(()=>{
  const requesterRow=db.prepare("SELECT capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(requester) as {capabilities_json:string}|undefined;
  if(!requesterRow||!JSON.parse(requesterRow.capabilities_json).includes("content.request"))throw Error("ORIGINAL_REQUEST_FORBIDDEN");
  if(!policy.enabled||!policy.workerId||!policy.ownerId)throw Error("ORIGINAL_PRODUCTION_DISABLED");
  const worker=db.prepare("SELECT platform,capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(policy.workerId) as {platform:string;capabilities_json:string}|undefined;
  if(!worker||worker.platform!=="linux"||!ORIGINAL_PRODUCTION_CAPABILITIES.every(c=>JSON.parse(worker.capabilities_json).includes(c)))
    throw Error("ORIGINAL_PRODUCTION_WORKER_REQUIRED");
  const requestHash=hashCanonical({title,level:input.level});
  const prior=db.prepare("SELECT request_hash,job_id FROM coordinator_original_requests WHERE requester_id=? AND request_id=?").get(requester,requestId) as {request_hash:string;job_id:string}|undefined;
  if(prior){if(prior.request_hash!==requestHash)throw Error("ORIGINAL_REQUEST_CONFLICT");return {job:getJob(db,prior.job_id)!,created:false};}
  if(effectiveSession(db)||activeSession(db,{type:"PUBLISHER",id:"PUBLISHER"}))throw Error("ORIGINAL_PRODUCTION_MAINTENANCE_HOLD");
  const identity=contentIdentity({schemaVersion:1,sourceId:"elp-original",productionType:"ai_generated",
    acquisitionType:"tts",topicId:"topic-"+hashCanonical(title.toLocaleLowerCase("en-US")).slice(0,32),
    languageLevel:input.level,revision:"v1",access:{scope:"private",ownerId:policy.ownerId}});
  const existing=db.prepare("SELECT job_id,worker_id FROM coordinator_original_production WHERE material_id=?").get(identity.ref.materialId) as {job_id:string;worker_id:string}|undefined;
  if(existing&&existing.worker_id!==policy.workerId)throw Error("ORIGINAL_PRODUCTION_ASSIGNMENT_CONFLICT");
  let job=existing?getJob(db,existing.job_id):null;
  if(!existing){
   if(!originalBudgetStatus(db,now).canGenerate)throw Error("ORIGINAL_BUDGET_EXHAUSTED");
   if(db.prepare("SELECT 1 FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(identity.workflowId,identity.jobKey))
     throw Error("ORIGINAL_PRODUCTION_IDENTITY_CONFLICT");
   registerWorkflow(db,contentWorkflowDefinition(identity.workflowId),now);
   job=createJobs(db,identity.workflowId,[{job_key:identity.jobKey,title,checkpoint:{content_identity:identity.identity}}],now).jobs[0]??null;
   if(!job)throw Error("ORIGINAL_PRODUCTION_JOB_REQUIRED");
   db.prepare("INSERT INTO coordinator_original_production VALUES(?,?,?,?,?)").run(identity.ref.materialId,identity.ref.releaseId,job.job_id,policy.workerId,now);
  }
  if(!job)throw Error("ORIGINAL_PRODUCTION_JOB_REQUIRED");
  db.prepare("INSERT INTO coordinator_original_requests VALUES(?,?,?,?,?)").run(requester,requestId,requestHash,job.job_id,now);
  return {job,created:!existing};
 }).immediate();
}
// Only the assigned, live Linux worker may authorize one paid text generation.
export function startOriginalText(db:Database.Database,jobId:string,lease:Lease,reserveCents:number,now=Date.now()){
 return db.transaction(()=>{
   const row=assertLease(db,jobId,lease,now);
   const job=getJob(db,jobId);
   if(row.workflow_id!=="original-content-v1"||row.stage!=="TOPIC_DISCOVERY"||!job||
      originalProductionAssignment(db,lease.worker_id,job.job_key)?.job_id!==jobId)
     throw Error("ORIGINAL_TEXT_ASSIGNMENT_REQUIRED");
   if(job.checkpoint.original_draft!==undefined)throw Error("ORIGINAL_TEXT_ALREADY_CAPTURED");
   return reserveOriginalTextBudget(db,jobId,reserveCents,now);
 }).immediate();
}
export function originalProductionAssignment(db:Database.Database,workerId:string,key:string){
 return db.prepare(`SELECT p.job_id,j.job_key FROM coordinator_original_production p
   JOIN coordinator_jobs j USING(job_id) WHERE p.worker_id=? AND j.job_key=?`).get(workerId,key) as {job_id:string;job_key:string}|undefined;
}
export function originalProductionPublication(db:Database.Database,jobId:string,materialId:string,workerId?:string){
 if(!workerId)return false;
 const row=db.prepare(`SELECT w.capabilities_json FROM coordinator_original_production p
   JOIN coordinator_workers w ON w.worker_id=p.worker_id
   WHERE p.job_id=? AND p.material_id=? AND p.worker_id=? AND w.platform='linux' AND w.revoked_at_ms IS NULL`)
   .get(jobId,materialId,workerId) as {capabilities_json:string}|undefined;
 return Boolean(row&&ORIGINAL_PRODUCTION_CAPABILITIES.every(c=>JSON.parse(row.capabilities_json).includes(c)));
}
export function originalRequestStatus(db:Database.Database,requester:string,requestId:string){
 const row=db.prepare("SELECT job_id FROM coordinator_original_requests WHERE requester_id=? AND request_id=?").get(requester,requestId) as {job_id:string}|undefined;
 if(!row)throw Error("ORIGINAL_REQUEST_NOT_FOUND");
 const job=getJob(db,row.job_id);
 if(!job)throw Error("ORIGINAL_REQUEST_NOT_FOUND");
 const pub=db.prepare("SELECT publication_id,state FROM coordinator_publications WHERE job_id=?").get(row.job_id) as {publication_id:string;state:string}|undefined;
 return {job_id:job.job_id,title:job.title,stage:job.stage,status:job.status,publication:pub??null};
}
export function getJob(db: Database.Database, jobId: string) {
  const row = db.prepare("SELECT * FROM coordinator_jobs WHERE job_id=?").get(jobId) as Record<string,unknown>|undefined;
  return row ? decodeJob(row) : null;
}

export function listJobArtifacts(db:Database.Database,jobId:string) {
  if(!getJob(db,jobId))throw new Error("COORDINATOR_JOB_NOT_FOUND");
  return db.prepare(`SELECT r.sha256,a.size_bytes,r.workflow_id,r.job_id,r.stage,r.artifact_type,r.producer_worker_id,r.created_at_ms,
    r.schema_version,r.validator_version,r.dependency_hash,a.storage_key FROM coordinator_artifact_refs r
    JOIN coordinator_artifacts a USING(sha256) WHERE r.job_id=? ORDER BY r.created_at_ms,r.artifact_type`).all(jobId);
}

export function listJobQualityReceipts(db:Database.Database,jobId:string) {
  if(!getJob(db,jobId))throw new Error("COORDINATOR_JOB_NOT_FOUND");
  return db.prepare(`SELECT receipt_id,job_id,stage,receipt_type,receipt_sha256,dependency_hash,validator_version,payload_json,
    producer_worker_id,fencing_token,created_at_ms FROM coordinator_quality_receipts WHERE job_id=? ORDER BY created_at_ms`).all(jobId)
    .map(row=>{const value=row as Record<string,unknown>;return {...value,payload:JSON.parse(String(value.payload_json)),payload_json:undefined};});
}

type JobListInput={workflow_id?:string;status?:CoordinatorStatus;limit?:number;offset?:number;today_only?:boolean};
function jobListFilter(input:JobListInput,now=Date.now(),includeStatus=true,channels=YOUTUBE_CHANNELS){
  const clauses:string[]=[],params:unknown[]=[];
  if(input.workflow_id){clauses.push("workflow_id=?");params.push(input.workflow_id);}
  if(includeStatus&&input.status){if(!COORDINATOR_STATUSES.includes(input.status))throw new Error("COORDINATOR_STATUS_INVALID");clauses.push("status=?");params.push(input.status);}
  if(input.today_only){
    if(input.workflow_id!==BBC_WORKFLOW_ID)throw new Error("COORDINATOR_TODAY_FILTER_WORKFLOW_INVALID");
    const {from,until}=youtubeDateBounds(resolveYoutubeDateRange("today",undefined,undefined,now),now);
    const channelIds=channels.filter(c=>c.enabled).map(c=>c.id);
    const originalFrom=taipeiDateString(now-7*86400_000),originalUntil=taipeiDateString(now);
    clauses.push(`((json_extract(checkpoint_json,'$.source_channel_id') IN (${channelIds.map(()=>"?").join(",")}) AND (json_extract(checkpoint_json,'$.live_status') IS NULL OR json_extract(checkpoint_json,'$.live_status') NOT IN ('is_live','is_upcoming','post_live')) AND CAST(strftime('%s',json_extract(checkpoint_json,'$.published_at')) AS INTEGER)*1000>=? AND CAST(strftime('%s',json_extract(checkpoint_json,'$.published_at')) AS INTEGER)*1000<?) OR (json_extract(checkpoint_json,'$.source_type')='original' AND json_extract(checkpoint_json,'$.original.business_date')>=? AND json_extract(checkpoint_json,'$.original.business_date')<=?))`);
    params.push(...channelIds,from,until,originalFrom,originalUntil);
  }
  return {where:clauses.length?`WHERE ${clauses.join(" AND ")}`:"",params};
}
export function listJobs(db: Database.Database, input: JobListInput = {}) {
  const limit = input.limit ?? 50, offset = input.offset ?? 0;
  if (!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0) throw new Error("COORDINATOR_QUERY_LIMIT_INVALID");
  const filter=jobListFilter(input,Date.now(),true,productionYoutubeChannels(db));
  return db.prepare(`SELECT * FROM coordinator_jobs ${filter.where} ORDER BY updated_at_ms DESC,job_id ASC LIMIT ? OFFSET ?`)
    .all(...filter.params,limit,offset).map(row=>decodeJob(row as Record<string,unknown>));
}

export function listWorkflowJobPage(db:Database.Database,input:{workflow_id:string;status?:CoordinatorStatus;limit:number;offset:number;today_only?:boolean}) {
  return db.transaction(()=>{
    const jobs=listJobs(db,input);
    const status_counts=Object.fromEntries(COORDINATOR_STATUSES.map(status=>[status,0])) as Record<CoordinatorStatus,number>;
    for(const row of db.prepare("SELECT status,COUNT(*) AS count FROM coordinator_jobs WHERE workflow_id=? GROUP BY status").all(input.workflow_id) as Array<{status:CoordinatorStatus;count:number}>)
      status_counts[row.status]=row.count;
    const total_count=Object.values(status_counts).reduce((sum,count)=>sum+count,0);
    const matching_count=input.today_only?Number((()=>{const filter=jobListFilter(input,Date.now(),true,productionYoutubeChannels(db));return db.prepare(`SELECT COUNT(*) AS count FROM coordinator_jobs ${filter.where}`).get(...filter.params) as {count:number};})().count):input.status?status_counts[input.status]:total_count;
    const sources=input.workflow_id===BBC_WORKFLOW_ID?db.prepare("SELECT json_extract(checkpoint_json,'$.source_channel_id') AS channel_id,status,COUNT(*) AS count FROM coordinator_jobs WHERE workflow_id=? GROUP BY channel_id,status").all(input.workflow_id):[];
    return {jobs,source_counts:sources,offset:input.offset,limit:input.limit,next_offset:input.offset+jobs.length<matching_count?input.offset+jobs.length:null,
      summary:{total_count,matching_count,status_counts,pending_or_retryable:status_counts.PENDING+status_counts.RETRYABLE,
        not_completed_or_cancelled_count:total_count-status_counts.COMPLETED-status_counts.CANCELLED}};
  })();
}

export function listEvents(db: Database.Database, jobId: string, limit = 100) {
  if(!Number.isInteger(limit)||limit<1||limit>500)throw new Error("COORDINATOR_QUERY_LIMIT_INVALID");
  return db.prepare("SELECT event_id,workflow_id,job_id,worker_id,event_type,fencing_token,payload_json,occurred_at_ms FROM coordinator_events WHERE job_id=? ORDER BY occurred_at_ms DESC LIMIT ?")
    .all(jobId,limit).map(row=>{const value=row as Record<string,unknown>;return {...value,payload:JSON.parse(String(value.payload_json)),payload_json:undefined};});
}

export function idempotent<T>(db: Database.Database, scope: string, key: string, request: unknown, now: number, action: () => T): T {
  if (!validId(scope) || !validId(key)) throw new Error("COORDINATOR_IDEMPOTENCY_KEY_INVALID");
  const requestHash=hashCanonical(request);
  const tx=db.transaction(()=>{
    const prior=db.prepare("SELECT request_hash,response_json FROM coordinator_idempotency WHERE scope=? AND idempotency_key=?").get(scope,key) as {request_hash:string;response_json:string}|undefined;
    if(prior){if(prior.request_hash!==requestHash)throw new Error("COORDINATOR_IDEMPOTENCY_CONFLICT");return JSON.parse(prior.response_json) as T;}
    const value=action();
    db.prepare("INSERT INTO coordinator_idempotency VALUES(?,?,?,?,?)").run(scope,key,requestHash,JSON.stringify(value),now);
    return value;
  });
  return tx.immediate();
}

export function exportProgressCsv(db: Database.Database, workflowId: string) {
  return db.transaction(()=>{
    workflow(db,workflowId);
    // One ordered scan avoids repeated OFFSET scans and retaining all checkpoints.
    const jobs=db.prepare("SELECT * FROM coordinator_jobs WHERE workflow_id=? ORDER BY updated_at_ms DESC,job_id ASC").iterate(workflowId);
    const field=(value:unknown)=>`"${String(value??"").replace(/"/g,'""')}"`;
    if(workflowId==="bbc-pipeline-v1"){
      const header=["index","video_id","url","audio","subtitle","status","notes"];
      const publication=db.prepare("SELECT receipt_json FROM coordinator_publications WHERE job_id=? AND state='COMPLETED' AND receipt_json IS NOT NULL ORDER BY publication_generation DESC,updated_at_ms DESC LIMIT 1");
      const ref=db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND sha256=? AND artifact_type IN (?,?,?) LIMIT 1");
      const rows=Array.from(jobs,(row,index)=>{
        const job=decodeJob(row as Record<string,unknown>);
        const provenance=job.checkpoint.migration_provenance&&typeof job.checkpoint.migration_provenance==="object"?job.checkpoint.migration_provenance as Record<string,any>:null;
        const legacy=provenance?.legacy_csv_row&&typeof provenance.legacy_csv_row==="object"?provenance.legacy_csv_row as Record<string,unknown>:{};
        const artifact=(type:string)=>String(provenance?.historical_artifact_metadata?.find((item:any)=>item.type===type)?.sha256??"");
        const subtitleRef=artifact("subtitle"),mediaRef=artifact("media");
        const legacyStatus=String(legacy.status??provenance?.legacy_status??"");
        // Historical state is provenance, never evidence of current completion.
        const reconciliationRequired=job.checkpoint.reconciliation_required===true||provenance?.reconciliation_required===true;
        const status=job.status!=="COMPLETED"&&reconciliationRequired?"RECONCILIATION_REQUIRED":job.status;
        const notes=[String(legacy.notes??""),...(legacyStatus||reconciliationRequired?[`historical_status=${legacyStatus||"unknown"}`]:[]),...(reconciliationRequired?["coordinator=reconciliation_required",`coordinator_status=${job.status}`]:[])].filter(Boolean).join("; ");
        const videoId=bbcVideoId(job.job_key);
        const url=videoId?"https://www.youtube.com/watch?v="+videoId:legacy.url??job.checkpoint.source_url??"";
        const hashes=v3Object(job.checkpoint.hashes);
        let currentMedia="",currentSubtitle="";
        if(job.status==="COMPLETED"&&videoId){
          const pub=publication.get(job.job_id) as {receipt_json:string}|undefined;
          let result:Record<string,any>={};
          if(pub){try{const receipt=v3Object(JSON.parse(pub.receipt_json));if(receipt.source==="coordinator-server-publisher")result=v3Object(receipt.result);}catch{/* Invalid historical receipt is not current evidence. */}}
          const rb=v3Object(result.readback);
          if(result.firebase_sync_status==="VERIFIED"&&result.video_id===videoId&&result.material_id==="bbc_"+videoId){
            if(typeof hashes.media==="string"&&HASH.test(hashes.media)&&rb.media===hashes.media&&ref.get(job.job_id,hashes.media,"media","bbc_media","media_audio"))currentMedia="coordinator://artifacts/sha256/"+hashes.media;
            if(typeof hashes.subtitle==="string"&&HASH.test(hashes.subtitle)&&rb.subtitle===hashes.subtitle&&ref.get(job.job_id,hashes.subtitle,"subtitle","bilingual_srt","bbc_bilingual_srt"))currentSubtitle="coordinator://artifacts/sha256/"+hashes.subtitle;
          }
        }
        return [legacy.index??index+1,provenance?.legacy_video_id??(videoId??job.job_key.replace(/^bbc-/,"")),url,currentMedia||(legacy.audio??(mediaRef?"legacy-artifact://media/sha256/"+mediaRef:"")),currentSubtitle||(legacy.subtitle??(subtitleRef?"legacy-artifact://subtitle/sha256/"+subtitleRef:"")),status,notes].map(field).join(",");
      });
      return [header.map(field).join(","),...rows].join("\r\n")+"\r\n";
    }
    const header=["job_id","job_key","title","stage","status","attempt","worker_id","lease_until_ms","updated_at_ms"];
    return [header.map(field).join(","),...Array.from(jobs,row=>{const job=row as CoordinatorJob;return [job.job_id,job.job_key,job.title,job.stage,job.status,job.attempt,job.lease_owner,job.lease_until_ms,job.updated_at_ms].map(field).join(",");})].join("\r\n")+"\r\n";
  })();
}

export function stats(db: Database.Database) {
  const jobs=db.prepare("SELECT workflow_id,status,stage,COUNT(*) AS count FROM coordinator_jobs GROUP BY workflow_id,status,stage ORDER BY workflow_id,status,stage").all();
  const workers=db.prepare("SELECT worker_id,platform,capabilities_json,last_seen_ms FROM coordinator_workers WHERE revoked_at_ms IS NULL ORDER BY last_seen_ms DESC").all()
    .map(row=>{const value=row as Record<string,unknown>;return {worker_id:value.worker_id,platform:value.platform,capabilities:JSON.parse(String(value.capabilities_json)),last_seen_ms:value.last_seen_ms};});
  const artifactBytes=(db.prepare("SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM coordinator_artifacts").get() as {bytes:number}).bytes;
  return {jobs,workers,artifact_bytes:artifactBytes};
}

export function admitAutonomousRun(
  db: Database.Database,
  runId: string,
  workerId: string,
  candidates: CandidateVideoInput[],
  now = Date.now(),
) {
  return admitAutonomousRunCandidates(
    db,
    runId,
    workerId,
    candidates,
    (targetDb, wfId, items, ts) => createJobs(targetDb, wfId, items, ts, undefined, false, undefined, undefined, undefined, true),
    now,
  );
}

export {
  claimDueAutonomousRun,
  controlDynamicSchedule,
  createDynamicSchedule,
  editDynamicSchedule,
  listAutonomousJobs,
  listDynamicSchedules,
  reconcileScheduleStopConditions,
  tickDynamicSchedules,
  type AutonomousJobRecordView,
  type CandidateVideoInput,
  type CreateDynamicScheduleInput,
  type DynamicControlAction,
  type EditDynamicScheduleInput,
};
