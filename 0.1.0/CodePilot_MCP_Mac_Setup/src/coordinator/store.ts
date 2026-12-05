import { HARD_ARTIFACT_BYTES } from "./artifact-stream.js";
import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertFirebaseReadback } from "../workflows/bbc-evidence.js";

export const COORDINATOR_STATUSES = ["PENDING", "RUNNING", "RETRYABLE", "BLOCKED", "REVIEW_REQUIRED", "FAILED", "CANCELLED", "COMPLETED"] as const;
export type CoordinatorStatus = typeof COORDINATOR_STATUSES[number];
export type StageDefinition = { id: string; required_capabilities?: string[]; completion_artifacts?: string[]; completion_receipts?: string[] };
export type WorkflowDefinition = { workflow_id: string; version: string; stages: StageDefinition[] };
export type WorkerIdentity = { worker_id: string; device_id: string; runtime_id: string; session_id: string; instance_id: string; platform: string; capabilities: string[] };
export type CoordinatorJob = {
  job_id: string; workflow_id: string; job_key: string; title: string; stage: string; status: CoordinatorStatus;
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

export function openCoordinatorDatabase(path: string): Database.Database {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try { closeSync(openSync(target, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  for (const file of [target, `${target}-wal`, `${target}-shm`]) {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("COORDINATOR_DATABASE_PATH_UNSAFE");
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) chmodSync(file, 0o600);
    } catch (error) { if (file === target || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const db = new Database(target, { timeout: 5000 });
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const schemaVersion = Number(db.pragma("user_version", { simple: true }));
  if (schemaVersion > 2) { db.close(); throw new Error("COORDINATOR_DATABASE_VERSION_UNSUPPORTED"); }
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_workflows (
      workflow_id TEXT PRIMARY KEY, version TEXT NOT NULL, stages_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_workers (
      worker_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, runtime_id TEXT NOT NULL,
      session_id TEXT NOT NULL, instance_id TEXT NOT NULL, platform TEXT NOT NULL,
      capabilities_json TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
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
    CREATE INDEX IF NOT EXISTS coordinator_jobs_claim ON coordinator_jobs(workflow_id, status, available_at_ms, priority DESC, created_at_ms);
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
  if (schemaVersion === 1) migratePublicationV1ToV2(db);
  if (schemaVersion === 0) db.pragma("user_version = 2");
  db.exec(`CREATE INDEX IF NOT EXISTS coordinator_publications_queue ON coordinator_publications(state,publisher_lease_until_ms,created_at_ms);
    CREATE INDEX IF NOT EXISTS coordinator_publications_target ON coordinator_publications(target_key,publication_generation);`);
  return db;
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
function event(db: Database.Database, input: { workflow_id: string; job_id?: string; worker_id?: string; event_type: string; fencing_token?: number; payload?: unknown; now: number }) {
  db.prepare("INSERT INTO coordinator_events VALUES(?,?,?,?,?,?,?,?)").run(randomUUID(), input.workflow_id, input.job_id ?? null,
    input.worker_id ?? null, input.event_type, input.fencing_token ?? null, JSON.stringify(input.payload ?? {}), input.now);
}
function decodeJob(row: Record<string, unknown>): CoordinatorJob {
  const { required_capabilities_json, checkpoint_json, ...rest } = row;
  return { ...(rest as unknown as CoordinatorJob), required_capabilities: JSON.parse(String(required_capabilities_json)),
    checkpoint: JSON.parse(String(checkpoint_json)) };
}
function normalizeBbcPublicationStages(workflowId:string,stages:StageDefinition[]):StageDefinition[]{
  if(workflowId!=="bbc-pipeline-v1")return stages;
  return stages.map(stage=>{
    const caps=cleanCapabilities(stage.required_capabilities??[]);
    const old=stage.id==="FIREBASE_SYNCHRONIZATION"?["firebase.publish","firebase.readback"]:stage.id==="FINAL_VERIFICATION"?["firebase.readback"]:null;
    if(old&&JSON.stringify(caps)===JSON.stringify(old))return {...stage,required_capabilities:["bbc.pipeline"]};
    return stage;
  });
}
function workflow(db: Database.Database, workflowId: string): WorkflowDefinition {
  const row = db.prepare("SELECT workflow_id,version,stages_json FROM coordinator_workflows WHERE workflow_id=?").get(workflowId) as { workflow_id:string;version:string;stages_json:string } | undefined;
  if (!row) throw new Error("COORDINATOR_WORKFLOW_NOT_FOUND");
  return { workflow_id: row.workflow_id, version: row.version, stages: normalizeBbcPublicationStages(workflowId,JSON.parse(row.stages_json)) };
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

export function registerWorkflow(db: Database.Database, input: WorkflowDefinition, now = Date.now()) {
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
  const prior = db.prepare("SELECT version,stages_json FROM coordinator_workflows WHERE workflow_id=?").get(input.workflow_id) as {version:string;stages_json:string}|undefined;
  if (prior && (prior.version !== input.version || JSON.stringify(normalizeBbcPublicationStages(input.workflow_id,JSON.parse(prior.stages_json))) !== JSON.stringify(normalizeBbcPublicationStages(input.workflow_id,stages)))) throw new Error("COORDINATOR_WORKFLOW_IMMUTABLE");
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
    db.prepare("UPDATE coordinator_workers SET capabilities_json=?,last_seen_ms=? WHERE worker_id=?").run(JSON.stringify(capabilities),now,input.worker_id);
    return {worker_id:input.worker_id,token,capabilities,created:false};
  }
  db.prepare(`INSERT INTO coordinator_workers(worker_id,device_id,runtime_id,session_id,instance_id,platform,capabilities_json,token_hash,last_seen_ms,revoked_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,NULL)`).run(input.worker_id,input.device_id,input.runtime_id,input.session_id,input.instance_id,input.platform,JSON.stringify(capabilities),tokenHash,now);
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
    const status = job.attempt >= job.max_attempts ? "FAILED" : "RETRYABLE";
    db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND lease_owner=? AND fencing_token=?")
      .run(status,now,now,job.job_id,workerId,job.fencing_token);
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

export function createJobs(db: Database.Database, workflowId: string, items: Array<{job_key:string;title:string;stage?:string;priority?:number;max_attempts?:number;checkpoint?:Record<string,unknown>}>, now = Date.now()) {
  const definition = workflow(db,workflowId), stages = new Set(definition.stages.map(x=>x.id));
  if (items.length > 500) throw new Error("COORDINATOR_JOB_BATCH_LIMIT");
  const insert = db.prepare(`INSERT INTO coordinator_jobs(job_id,workflow_id,job_key,title,stage,status,priority,max_attempts,required_capabilities_json,available_at_ms,checkpoint_json,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,?,'PENDING',?,?,?,?,?,?,?) ON CONFLICT(workflow_id,job_key) DO NOTHING`);
  const rows: CoordinatorJob[] = [];
  const tx = db.transaction(() => {
    for (const item of items) {
      const stage = item.stage ?? definition.stages[0]!.id;
      if (!validId(item.job_key) || !item.title.trim() || item.title.length > 500 || !stages.has(stage) ||
          (item.priority !== undefined && (!Number.isInteger(item.priority) || item.priority < -1000 || item.priority > 1000)) ||
          (item.max_attempts !== undefined && (!Number.isInteger(item.max_attempts) || item.max_attempts < 1 || item.max_attempts > 20))) throw new Error("COORDINATOR_JOB_INPUT_INVALID");
      const stageDefinition = definition.stages.find(x=>x.id===stage)!;
      const jobId = randomUUID();
      const result = insert.run(jobId,workflowId,item.job_key,item.title,stage,item.priority??0,item.max_attempts??4,
        JSON.stringify(stageDefinition.required_capabilities),now,JSON.stringify(item.checkpoint??{}),now,now);
      const row = db.prepare("SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_key=?").get(workflowId,item.job_key) as Record<string,unknown>;
      rows.push(decodeJob(row));
      if (result.changes) event(db,{workflow_id:workflowId,job_id:jobId,event_type:"JOB_CREATED",payload:{job_key:item.job_key,stage},now});
    }
  });
  tx();
  return rows;
}

function recoverExpired(db: Database.Database, now: number) {
  const expired = db.prepare("SELECT job_id,workflow_id,lease_owner,fencing_token,attempt,max_attempts FROM coordinator_jobs WHERE status='RUNNING' AND lease_until_ms<=?").all(now) as Array<{job_id:string;workflow_id:string;lease_owner:string|null;fencing_token:number;attempt:number;max_attempts:number}>;
  for (const job of expired) {
    const status = job.attempt >= job.max_attempts ? "FAILED" : "RETRYABLE";
    const backoff = Math.min(60 * 60_000, 1000 * 2 ** Math.min(job.attempt, 12));
    db.prepare("UPDATE coordinator_jobs SET status=?,lease_owner=NULL,lease_until_ms=NULL,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND status='RUNNING' AND lease_until_ms<=?")
      .run(status,now+(status==="RETRYABLE"?backoff:0),now,job.job_id,now);
    event(db,{workflow_id:job.workflow_id,job_id:job.job_id,...(job.lease_owner?{worker_id:job.lease_owner}:{}),event_type:"LEASE_EXPIRED",fencing_token:job.fencing_token,payload:{status},now});
  }
}

export function claimNextJob(db: Database.Database, workerId: string, workflowId: string, leaseMs = 300_000, now = Date.now(), jobKey?: string): CoordinatorJob | null {
  if (!Number.isInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 3_600_000) throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  const worker = db.prepare("SELECT capabilities_json FROM coordinator_workers WHERE worker_id=? AND revoked_at_ms IS NULL").get(workerId) as {capabilities_json:string}|undefined;
  if (!worker) throw new Error("COORDINATOR_WORKER_NOT_FOUND_OR_REVOKED");
  const capabilities = new Set<string>(JSON.parse(worker.capabilities_json));
  const definition = workflow(db,workflowId);
  const tx = db.transaction(() => {
    recoverExpired(db,now);
    const candidates = jobKey
      ? db.prepare(`SELECT * FROM coordinator_jobs WHERE workflow_id=? AND job_key=? AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=?`).all(workflowId,jobKey,now) as Array<Record<string,unknown>>
      : db.prepare(`SELECT * FROM coordinator_jobs WHERE workflow_id=? AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=?
        ORDER BY priority DESC,created_at_ms ASC LIMIT 100`).all(workflowId,now) as Array<Record<string,unknown>>;
    const job = candidates.find(row => (definition.stages.find(stage=>stage.id===row.stage)?.required_capabilities??[]).every(capability=>capabilities.has(capability)) &&
      (row.workflow_id!=="bbc-pipeline-v1" || !db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? AND state IN ('PUBLISHING','VERIFYING','RECONCILE_REQUIRED','RETRYABLE_FAILURE') LIMIT 1").get(row.job_id)));
    if (!job) return null;
    const stageDefinition = definition.stages.find(stage=>stage.id===job.stage);
    if (!stageDefinition) throw new Error("COORDINATOR_JOB_STAGE_INVALID");
    const fencingToken = Number(job.fencing_token)+1, leaseUntil = now+leaseMs;
    const changed = db.prepare(`UPDATE coordinator_jobs SET status='RUNNING',attempt=attempt+1,lease_owner=?,lease_until_ms=?,required_capabilities_json=?,fencing_token=?,updated_at_ms=?
      WHERE job_id=? AND status IN ('PENDING','RETRYABLE') AND available_at_ms<=? AND fencing_token=?`)
      .run(workerId,leaseUntil,JSON.stringify(stageDefinition.required_capabilities??[]),fencingToken,now,job.job_id,now,job.fencing_token).changes;
    if (changed !== 1) throw new Error("COORDINATOR_CLAIM_CONFLICT");
    event(db,{workflow_id:workflowId,job_id:String(job.job_id),worker_id:workerId,event_type:"JOB_CLAIMED",fencing_token:fencingToken,payload:{lease_until_ms:leaseUntil,stage:job.stage},now});
    return decodeJob(db.prepare("SELECT * FROM coordinator_jobs WHERE job_id=?").get(job.job_id) as Record<string,unknown>);
  });
  return tx.immediate();
}

export function renewLease(db: Database.Database, jobId: string, lease: Lease, leaseMs = 300_000, now = Date.now()) {
  if (!Number.isInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 3_600_000) throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  const changed = db.prepare("UPDATE coordinator_jobs SET lease_until_ms=?,updated_at_ms=? WHERE job_id=? AND status='RUNNING' AND lease_owner=? AND fencing_token=? AND lease_until_ms>?")
    .run(now+leaseMs,now,jobId,lease.worker_id,lease.fencing_token,now).changes;
  if (changed !== 1) throw new Error("COORDINATOR_LEASE_LOST");
  const row = db.prepare("SELECT workflow_id,stage,lease_until_ms FROM coordinator_jobs WHERE job_id=?").get(jobId) as {workflow_id:string;stage:string;lease_until_ms:number};
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"LEASE_RENEWED",fencing_token:lease.fencing_token,payload:{lease_until_ms:row.lease_until_ms},now});
  return { job_id:jobId,worker_id:lease.worker_id,fencing_token:lease.fencing_token,lease_until_ms:row.lease_until_ms,stage:row.stage };
}

export function releaseLease(db: Database.Database, jobId: string, lease: Lease, now = Date.now()) {
  const row = assertLease(db,jobId,lease,now);
  db.prepare("UPDATE coordinator_jobs SET status='PENDING',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE job_id=? AND fencing_token=?")
    .run(now,jobId,lease.fencing_token);
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"LEASE_RELEASED",fencing_token:lease.fencing_token,now});
  return {job_id:jobId,released:true};
}

export function reportCheckpoint(db: Database.Database, jobId: string, lease: Lease, input: { stage:string;status:CoordinatorStatus;patch?:Record<string,unknown>;checkpoint?:Record<string,unknown>;receipt_types?:string[] }, now = Date.now()) {
  const row = assertLease(db,jobId,lease,now);
  if (!COORDINATOR_STATUSES.includes(input.status)) throw new Error("COORDINATOR_STATUS_INVALID");
  const definition = workflow(db,row.workflow_id), stageIndex = definition.stages.findIndex(x=>x.id===row.stage);
  if (input.stage !== row.stage || stageIndex < 0) throw new Error("COORDINATOR_STAGE_OUT_OF_ORDER");
  if (input.status === "COMPLETED" && stageIndex !== definition.stages.length-1) throw new Error("COORDINATOR_ONLY_FINAL_STAGE_CAN_COMPLETE");
  const stage = definition.stages[stageIndex]!;
  // Central publication and completion belong exclusively to the server.
  // Keep the wire API compatible with legacy workers but fail closed on bypasses.
  if (row.workflow_id === "bbc-pipeline-v1") {
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? AND state IN ('PUBLISHING','VERIFYING','RECONCILE_REQUIRED','RETRYABLE_FAILURE') LIMIT 1").get(jobId))
      throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");

    if ((row.stage === "FIREBASE_SYNCHRONIZATION" && input.status === "PENDING") ||
        (row.stage === "FINAL_VERIFICATION" && input.status === "COMPLETED"))
      throw new Error("COORDINATOR_SERVER_PUBLICATION_REQUIRED");
    for (const value of [input.patch,input.checkpoint]) if (value && ["firebase_sync_receipt","final_verification_receipt","csv_verification_receipt","server_publication","revision_request"].some(k=>k in value))
      throw new Error("COORDINATOR_SERVER_RECEIPT_FORBIDDEN");
  }

  const checkpoint = { ...(JSON.parse(String((db.prepare("SELECT checkpoint_json FROM coordinator_jobs WHERE job_id=?").get(jobId) as {checkpoint_json:string}).checkpoint_json)) as Record<string,unknown>), ...(input.patch??{}), ...(input.checkpoint??{}) };
  const revision=checkpoint.revision_request as {manifest_hash?:string}|undefined;
  if(revision&&hashCanonical(checkpoint.hashes)!==revision.manifest_hash)throw new Error("COORDINATOR_BBC_REVISION_MANIFEST_CONFLICT");
  const hashes=checkpoint.hashes&&typeof checkpoint.hashes==="object"&&!Array.isArray(checkpoint.hashes)?checkpoint.hashes as Record<string,unknown>:{};
  const values=[hashes.media,hashes.subtitle,hashes.learning_content];
  const combined=values.every(value=>typeof value==="string"&&HASH.test(value))?hashCanonical({media:hashes.media,subtitle:hashes.subtitle,learning_content:hashes.learning_content}):null;
  const expected:Record<string,string|null>={media_validation:typeof hashes.media==="string"?hashes.media:null,asr_review:typeof hashes.media==="string"?hashes.media:null,translation_review:typeof hashes.subtitle==="string"?hashes.subtitle:null,subtitle_review:typeof hashes.subtitle==="string"?hashes.subtitle:null,learning_review:typeof hashes.learning_content==="string"?hashes.learning_content:null,content_validation:combined,native_validation:combined,firebase_readback:combined,final_verification:combined};
  if (input.status === "PENDING") {
    const next = definition.stages[stageIndex+1];
    if (!next) throw new Error("COORDINATOR_FINAL_STAGE_CANNOT_ADVANCE");
    const artifacts = db.prepare("SELECT artifact_type FROM coordinator_artifact_refs WHERE job_id=? AND stage=?").all(jobId,row.stage) as Array<{artifact_type:string}>;
    const receipts = db.prepare("SELECT stage,receipt_type,dependency_hash FROM coordinator_quality_receipts WHERE job_id=?").all(jobId) as Array<{stage:string;receipt_type:string;dependency_hash:string}>;
    if ((stage.completion_artifacts??[]).some(type=>!artifacts.some(a=>a.artifact_type===type)) ||
        (stage.completion_receipts??[]).some(type=>!receipts.some(r=>r.stage===row.stage&&r.receipt_type===type&&(expected[type]===undefined||(expected[type]!==null&&r.dependency_hash===expected[type]))))) throw new Error("COORDINATOR_STAGE_GATES_INCOMPLETE");
  }
  if (input.status === "COMPLETED" && ((stage.completion_artifacts??[]).some(type=>!db.prepare("SELECT 1 FROM coordinator_artifact_refs WHERE job_id=? AND stage=? AND artifact_type=? LIMIT 1").get(jobId,row.stage,type)) ||
      (stage.completion_receipts??[]).some(type=>{const receipt=db.prepare("SELECT dependency_hash FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? LIMIT 1").get(jobId,row.stage,type) as {dependency_hash:string}|undefined;return !receipt||(expected[type]!==undefined&&receipt.dependency_hash!==expected[type]);}))) throw new Error("COORDINATOR_STAGE_GATES_INCOMPLETE");
  const nextStage = input.status === "PENDING" ? definition.stages[stageIndex+1]!.id : row.stage;
  const nextRequiredCapabilities = definition.stages.find(candidate=>candidate.id===nextStage)!.required_capabilities??[];
  const nextStatus = input.status;
  const release = nextStatus !== "RUNNING";
  db.prepare(`UPDATE coordinator_jobs SET stage=?,status=?,required_capabilities_json=?,checkpoint_json=?,lease_owner=?,lease_until_ms=?,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND fencing_token=?`)
    .run(nextStage,nextStatus,JSON.stringify(nextRequiredCapabilities),JSON.stringify(checkpoint),release?null:lease.worker_id,release?null:row.lease_until_ms,
      nextStatus==="RETRYABLE"?now+Math.min(60*60_000,1000*2**Math.min((db.prepare("SELECT attempt FROM coordinator_jobs WHERE job_id=?").get(jobId) as {attempt:number}).attempt,12)):now,
      now,jobId,lease.fencing_token);
  if (nextStatus === "COMPLETED") db.prepare("UPDATE coordinator_jobs SET lease_owner=NULL,lease_until_ms=NULL WHERE job_id=?").run(jobId);
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"CHECKPOINT_RECORDED",fencing_token:lease.fencing_token,payload:{stage:row.stage,status:nextStatus,next_stage:nextStage,patch:input.patch??{},checkpoint:input.checkpoint??{}},now});
  return decodeJob(db.prepare("SELECT * FROM coordinator_jobs WHERE job_id=?").get(jobId) as Record<string,unknown>);
}

export function registerArtifact(db: Database.Database, jobId: string, lease: Lease, input: {sha256:string;size_bytes:number;artifact_type:string;schema_version?:string;validator_version?:string;dependency_hash?:string;storage_key:string}, now = Date.now()) {
  if (!HASH.test(input.sha256) || (input.dependency_hash && !HASH.test(input.dependency_hash)) ||
      !Number.isSafeInteger(input.size_bytes) || input.size_bytes < 0 || input.size_bytes > HARD_ARTIFACT_BYTES || !capabilityPattern.test(input.artifact_type) ||
      !input.storage_key.startsWith(`${input.sha256.slice(0,2)}/${input.sha256}`)) throw new Error("COORDINATOR_ARTIFACT_INVALID");
  const row = assertLease(db,jobId,lease,now);
  db.prepare("INSERT INTO coordinator_artifacts VALUES(?,?,?,?) ON CONFLICT(sha256) DO NOTHING").run(input.sha256,input.size_bytes,input.storage_key,now);
  const stored = db.prepare("SELECT size_bytes,storage_key FROM coordinator_artifacts WHERE sha256=?").get(input.sha256) as {size_bytes:number;storage_key:string};
  if (stored.size_bytes !== input.size_bytes || stored.storage_key !== input.storage_key) throw new Error("COORDINATOR_ARTIFACT_IDENTITY_CONFLICT");
  const result = db.prepare(`INSERT INTO coordinator_artifact_refs(sha256,workflow_id,job_id,stage,artifact_type,producer_worker_id,created_at_ms,schema_version,validator_version,dependency_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,artifact_type,sha256) DO NOTHING`).run(input.sha256,row.workflow_id,jobId,row.stage,input.artifact_type,lease.worker_id,now,input.schema_version??null,input.validator_version??null,input.dependency_hash??null);
  if (result.changes) event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"ARTIFACT_REGISTERED",fencing_token:lease.fencing_token,payload:{sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,stage:row.stage},now});
  return {sha256:input.sha256,size_bytes:input.size_bytes,artifact_type:input.artifact_type,stage:row.stage,created:!!result.changes};
}

export function submitQualityReceipt(db: Database.Database, jobId: string, lease: Lease, input: {receipt_type:string;receipt_sha256:string;dependency_hash:string;validator_version:string;payload:Record<string,unknown>}, now = Date.now()) {
  if (!capabilityPattern.test(input.receipt_type) || !HASH.test(input.receipt_sha256) || !HASH.test(input.dependency_hash) || !input.validator_version || input.validator_version.length>100 || JSON.stringify(input.payload).length>32_000)
    throw new Error("COORDINATOR_QUALITY_RECEIPT_INVALID");
  if(hashCanonical(input.payload)!==input.receipt_sha256)throw new Error("COORDINATOR_QUALITY_RECEIPT_HASH_MISMATCH");
  const row = assertLease(db,jobId,lease,now), receiptId = randomUUID();
  if (row.workflow_id === "bbc-pipeline-v1" && ["firebase_readback","final_verification","csv_verification"].includes(input.receipt_type))
    throw new Error("COORDINATOR_SERVER_RECEIPT_FORBIDDEN");

  db.prepare(`INSERT INTO coordinator_quality_receipts(receipt_id,job_id,stage,receipt_type,receipt_sha256,dependency_hash,validator_version,payload_json,producer_worker_id,fencing_token,created_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_id,stage,receipt_type,receipt_sha256) DO NOTHING`).run(receiptId,jobId,row.stage,input.receipt_type,input.receipt_sha256,input.dependency_hash,input.validator_version,JSON.stringify(input.payload),lease.worker_id,lease.fencing_token,now);
  const saved = db.prepare("SELECT receipt_id FROM coordinator_quality_receipts WHERE job_id=? AND stage=? AND receipt_type=? AND receipt_sha256=?").get(jobId,row.stage,input.receipt_type,input.receipt_sha256) as {receipt_id:string};
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"QUALITY_RECEIPT_SUBMITTED",fencing_token:lease.fencing_token,payload:{receipt_id:saved.receipt_id,receipt_type:input.receipt_type,receipt_sha256:input.receipt_sha256},now});
  return {receipt_id:saved.receipt_id,receipt_type:input.receipt_type,receipt_sha256:input.receipt_sha256,dependency_hash:input.dependency_hash,validator_version:input.validator_version};
}

export function preparePublication(db: Database.Database, jobId: string, lease: Lease, input: {idempotency_key:string;manifest_hash:string}, now = Date.now()) {
  if (!validId(input.idempotency_key) || !HASH.test(input.manifest_hash)) throw new Error("COORDINATOR_PUBLICATION_INVALID");
  const row = assertLease(db,jobId,lease,now), requestHash = hashCanonical({job_id:jobId,manifest_hash:input.manifest_hash});
  const publicationId = randomUUID();
  db.prepare(`INSERT INTO coordinator_publications(publication_id,job_id,idempotency_key,manifest_hash,state,request_hash,target_key,target_json,
    publication_generation,authorized_fencing_token,request_worker_id,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,'REQUESTED',?,NULL,NULL,NULL,?,?,?,?) ON CONFLICT(job_id,idempotency_key) DO NOTHING`)
    .run(publicationId,jobId,input.idempotency_key,input.manifest_hash,requestHash,lease.fencing_token,lease.worker_id,now,now);
  const saved = db.prepare("SELECT publication_id,manifest_hash,state,request_hash,receipt_json FROM coordinator_publications WHERE job_id=? AND idempotency_key=?").get(jobId,input.idempotency_key) as {
    publication_id:string;manifest_hash:string;state:string;request_hash:string;receipt_json:string|null
  };
  if (saved.request_hash !== requestHash || saved.manifest_hash !== input.manifest_hash) throw new Error("COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT");
  event(db,{workflow_id:row.workflow_id,job_id:jobId,worker_id:lease.worker_id,event_type:"PUBLICATION_PREPARED",fencing_token:lease.fencing_token,payload:{publication_id:saved.publication_id,idempotency_key:input.idempotency_key,manifest_hash:input.manifest_hash,state:saved.state},now});
  return {publication_id:saved.publication_id,idempotency_key:input.idempotency_key,manifest_hash:input.manifest_hash,state:saved.state,prior_receipt:saved.receipt_json?JSON.parse(saved.receipt_json):null};
}

export type BbcHashes = {media:string;subtitle:string;learning_content:string};
function bbcHashes(job:CoordinatorJob):BbcHashes {
  const h=job.checkpoint.hashes as Partial<BbcHashes>|undefined;
  if(!h||![h.media,h.subtitle,h.learning_content].every(v=>typeof v==="string"&&HASH.test(v)))throw new Error("COORDINATOR_BBC_HASHES_REQUIRED");
  return {media:h.media!,subtitle:h.subtitle!,learning_content:h.learning_content!};
}
function bbcLocalQuality(db:Database.Database,job:CoordinatorJob) {
  const hashes=bbcHashes(job), dependency=hashCanonical(hashes);
  const receipts=listJobQualityReceipts(db,job.job_id) as Array<Record<string,unknown>>;
  const required=[["CONTENT_VALIDATION","content_validation"],["NATIVE_VALIDATION","native_validation"],["LOCAL_PUBLICATION","local_publication"]];
  for(const [stage,type] of required){
    if(!receipts.some(r=>r.stage===stage&&r.receipt_type===type&&r.dependency_hash===dependency&&r.receipt_sha256===hashCanonical(r.payload)))
      throw new Error("COORDINATOR_BBC_LOCAL_GATES_INCOMPLETE");
  }
  const refs=listJobArtifacts(db,job.job_id) as Array<Record<string,unknown>>;
  for(const [kind,sha] of [["audio",hashes.media],["bilingual_srt",hashes.subtitle],["learning_content",hashes.learning_content]]) {
    if(!refs.some(r=>r.sha256===sha && (r.artifact_type===kind || (kind==="audio"&&r.artifact_type==="media"))))
      throw new Error("COORDINATOR_BBC_ARTIFACTS_INCOMPLETE");
  }
  return {hashes,dependency};
}

/** Admin-only bounded recovery. No publication or live lease can be discarded. */
export function recoverBbcCoordinatorStage(db:Database.Database,jobId:string,now=Date.now()){
  return db.transaction(()=>{
    const job=getJob(db,jobId);
    if(!job||job.workflow_id!=="bbc-pipeline-v1"||job.stage!=="FINAL_VERIFICATION"||!["REVIEW_REQUIRED","RETRYABLE"].includes(job.status)||job.lease_owner||job.lease_until_ms)
      throw new Error("COORDINATOR_BBC_RECOVERY_NOT_ELIGIBLE");
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? LIMIT 1").get(jobId)||job.checkpoint.firebase_sync_receipt||job.checkpoint.final_verification_receipt||job.checkpoint.server_publication||
       db.prepare("SELECT 1 FROM coordinator_quality_receipts WHERE job_id=? AND receipt_type IN ('firebase_readback','final_verification') LIMIT 1").get(jobId))
      throw new Error("COORDINATOR_BBC_RECOVERY_PUBLICATION_EXISTS");
    const {dependency}=bbcLocalQuality(db,job);
    const definition=workflow(db,job.workflow_id),next=definition.stages.find(s=>s.id==="FIREBASE_SYNCHRONIZATION")!;
    const changed=db.prepare("UPDATE coordinator_jobs SET stage='FIREBASE_SYNCHRONIZATION',status='RETRYABLE',required_capabilities_json=?,available_at_ms=?,updated_at_ms=? WHERE job_id=? AND stage='FINAL_VERIFICATION' AND lease_owner IS NULL AND lease_until_ms IS NULL AND status IN ('REVIEW_REQUIRED','RETRYABLE')").run(JSON.stringify(next.required_capabilities??[]),now,now,jobId).changes;
    if(changed!==1)throw new Error("COORDINATOR_BBC_RECOVERY_CONFLICT");
    event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"STAGE_RECOVERED",payload:{from:"FINAL_VERIFICATION",to:"FIREBASE_SYNCHRONIZATION",dependency_hash:dependency},now});
    return getJob(db,jobId)!;
  }).immediate();
}

export type BbcPublisherTarget = {project:string;bucket:string;uid:string};
export type BbcPublicationPredecessor = {generation:number;manifest_hash:string;publication_id:string;readback:Record<string,string>;learning_storage_path:string;remote_fence_sha256?:string};
type PublicationRow = {publication_id:string;job_id:string;idempotency_key:string;state:string;target_json:string|null;target_key:string|null;publication_generation:number|null;manifest_hash:string;publisher_lease_until_ms:number|null;publisher_owner:string|null;receipt_json:string|null;request_worker_id:string|null;authorized_fencing_token:number|null};
function latestCompleted(db:Database.Database,jobId:string):PublicationRow|undefined {
  return db.prepare("SELECT * FROM coordinator_publications WHERE job_id=? AND state='COMPLETED' ORDER BY publication_generation DESC LIMIT 1").get(jobId) as PublicationRow|undefined;
}
function predecessor(row:PublicationRow):BbcPublicationPredecessor {
  if(!row.publication_generation||!row.receipt_json||!row.target_json)throw new Error("COORDINATOR_BBC_PREDECESSOR_INVALID");
  const {receipt_sha256,...receipt}=JSON.parse(row.receipt_json);
  if(receipt_sha256!==hashCanonical(receipt)||receipt.manifest_hash!==row.manifest_hash||receipt.publication_generation!==row.publication_generation||!receipt.readback||typeof receipt.learning_storage_path!=="string")throw new Error("COORDINATOR_BBC_PREDECESSOR_INVALID");
  return {generation:row.publication_generation,manifest_hash:row.manifest_hash,publication_id:row.publication_id,readback:receipt.readback,learning_storage_path:receipt.learning_storage_path,...(typeof receipt.remote_fence_sha256==="string"?{remote_fence_sha256:receipt.remote_fence_sha256}:{})};
}
/** Admin CAS, retains historical receipts/artifacts and resets affected gates. */
export function requestBbcRevision(db:Database.Database,jobId:string,input:{expected_generation:number;hashes:BbcHashes},now=Date.now()){
  return db.transaction(()=>{
    const job=getJob(db,jobId),last=latestCompleted(db,jobId);
    if(!job||job.workflow_id!=="bbc-pipeline-v1"||job.stage!=="FINAL_VERIFICATION"||job.status!=="COMPLETED"||job.lease_owner||job.lease_until_ms||!last||last.publication_generation!==input.expected_generation)
      throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? AND state<>'COMPLETED' LIMIT 1").get(jobId))throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    const prior=predecessor(last),old=bbcHashes(job);
    if(hashCanonical(old)!==prior.manifest_hash||![input.hashes.media,input.hashes.subtitle,input.hashes.learning_content].every(x=>typeof x==="string"&&HASH.test(x)))throw new Error("COORDINATOR_BBC_REVISION_INVALID");
    const manifest=hashCanonical(input.hashes);
    if(db.prepare("SELECT 1 FROM coordinator_publications WHERE job_id=? AND manifest_hash=? LIMIT 1").get(jobId,manifest))throw new Error("COORDINATOR_BBC_REVISION_ALREADY_PUBLISHED");
    const stage=old.media!==input.hashes.media?"DOWNLOAD":old.subtitle!==input.hashes.subtitle?"SUBTITLE_REVIEW":"LEARNING_CONTENT_GENERATION";
    const def=workflow(db,job.workflow_id).stages.find(s=>s.id===stage)!;
    const checkpoint={hashes:input.hashes,category:job.checkpoint.category??null,non_english_cue_indexes:job.checkpoint.non_english_cue_indexes??[],revision_request:{expected_generation:input.expected_generation,manifest_hash:manifest,hashes:input.hashes,predecessor_publication_id:last.publication_id}};
    db.prepare("UPDATE coordinator_jobs SET stage=?,status='PENDING',attempt=0,required_capabilities_json=?,checkpoint_json=?,available_at_ms=?,updated_at_ms=? WHERE job_id=?").run(stage,JSON.stringify(def.required_capabilities??[]),JSON.stringify(checkpoint),now,now,jobId);
    event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"BBC_REVISION_REQUESTED",payload:{previous_generation:input.expected_generation,manifest_hash:manifest,stage},now});
    return getJob(db,jobId)!;
  }).immediate();
}
export function completedBbcReplay(db:Database.Database,jobId:string,lease:Lease,input:{idempotency_key:string;manifest_hash:string}){
  const row=db.prepare("SELECT * FROM coordinator_publications WHERE job_id=? AND idempotency_key=? AND state='COMPLETED'").get(jobId,input.idempotency_key) as PublicationRow|undefined;
  if(!row)return null;
  if(row.request_worker_id!==lease.worker_id||row.authorized_fencing_token!==lease.fencing_token||row.manifest_hash!==input.manifest_hash)throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
  const job=getJob(db,jobId)!;
  const current=job.status==="COMPLETED"&&(job.checkpoint.server_publication as {publication_id?:string}|undefined)?.publication_id===row.publication_id;
  return {publication_id:row.publication_id,state:"COMPLETED",generation:row.publication_generation,historical:!current,receipt:JSON.parse(row.receipt_json!),...(current?{job}:{})};
}
export type BbcPublicationIntent = {
  publication_id:string;publisher_owner:string;generation:number;job_id:string;video_id:string;title:string;category:string|null;
  hashes:BbcHashes;manifest_hash:string;target:PublicationTarget;predecessor?:BbcPublicationPredecessor;non_english_cues:number[];artifact_refs:Array<{sha256:string;size_bytes:number;storage_key:string;artifact_type:string}>;
};
function bbcPublicationProjection(job:CoordinatorJob,receiptSha:string) {
  return {video_id:job.job_key,stage:"FINAL_VERIFICATION",status:"COMPLETED",firebase_sync_receipt_sha256:receiptSha};
}

/** Reserve exactly one central publication per target. Updates of current are
 * deliberately disabled until the ELP immutable-learning manifest migration. */
export function beginBbcPublication(db:Database.Database,jobId:string,lease:Lease,input:{idempotency_key:string;manifest_hash:string},cfg:BbcPublisherTarget,now=Date.now()):BbcPublicationIntent {
  return db.transaction(()=>{
    const leased=assertLease(db,jobId,lease,now),job=getJob(db,jobId)!;
    if(leased.workflow_id!=="bbc-pipeline-v1"||job.stage!=="FIREBASE_SYNCHRONIZATION")throw new Error("COORDINATOR_BBC_PUBLICATION_STAGE_REQUIRED");
    if(!/^[\w-]{6,20}$/.test(job.job_key)||!validId(cfg.project)||!validId(cfg.bucket)||!/^[A-Za-z0-9:_-]{1,128}$/.test(cfg.uid))throw new Error("COORDINATOR_BBC_TARGET_INVALID");
    const {hashes,dependency}=bbcLocalQuality(db,job);
    if(input.manifest_hash!==dependency)throw new Error("COORDINATOR_BBC_MANIFEST_MISMATCH");
    const target={...cfg,material_id:"bbc_"+job.job_key},targetKey=hashCanonical(target);
    const category=typeof job.checkpoint.category==="string"?job.checkpoint.category.trim()||null:null;
    if(category && (category.length>80||/[\u0000-\u001f]/u.test(category)))throw new Error("COORDINATOR_BBC_CATEGORY_INVALID");
    const snapshot={target,title:job.title,category};
    const rows=db.prepare("SELECT * FROM coordinator_publications WHERE job_id=? OR target_key=?").all(jobId,targetKey) as PublicationRow[];
    if(rows.some(r=>r.job_id!==jobId||r.target_key&&r.target_key!==targetKey))throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    const pending=rows.filter(r=>r.state!=="COMPLETED");
    if(pending.some(r=>r.idempotency_key!==input.idempotency_key||r.target_json&&hashCanonical(JSON.parse(r.target_json))!==hashCanonical(snapshot)))throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    if(pending.some(r=>r.state!=="REQUESTED"))throw new Error("COORDINATOR_BBC_PUBLICATION_STATE_INVALID");
    if(rows.some(r=>r.state==="COMPLETED"&&(r.idempotency_key===input.idempotency_key||r.manifest_hash===dependency)))throw new Error("COORDINATOR_BBC_PUBLICATION_ALREADY_COMPLETED");
    const last=latestCompleted(db,jobId),previous=last?predecessor(last):undefined;
    const revision=job.checkpoint.revision_request as {expected_generation?:number;manifest_hash?:string;predecessor_publication_id?:string}|undefined;
    if(previous&&(!revision||revision.expected_generation!==previous.generation||revision.manifest_hash!==dependency||revision.predecessor_publication_id!==previous.publication_id||hashCanonical(JSON.parse(last!.target_json!))!==hashCanonical(snapshot)))throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    if(!previous&&revision)throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    const prepared=preparePublication(db,jobId,lease,input,now);
    const owner=randomUUID(),generation=(previous?.generation??0)+1;
    const quality=db.prepare("SELECT receipt_id FROM coordinator_quality_receipts WHERE job_id=? AND stage='NATIVE_VALIDATION' AND receipt_type='native_validation' AND dependency_hash=? ORDER BY created_at_ms DESC LIMIT 1").get(jobId,dependency) as {receipt_id:string};
    const changed=db.prepare("UPDATE coordinator_publications SET state='PUBLISHING',target_key=?,target_json=?,publication_generation=?,authorized_fencing_token=?,quality_receipt_id=?,publisher_owner=?,publisher_lease_until_ms=?,execution_attempt=execution_attempt+1,updated_at_ms=? WHERE publication_id=? AND state='REQUESTED'").run(targetKey,JSON.stringify(snapshot),generation,lease.fencing_token,quality.receipt_id,owner,now+900_000,now,prepared.publication_id).changes;
    if(changed!==1)throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    const refs=listJobArtifacts(db,jobId) as BbcPublicationIntent["artifact_refs"];
    const artifact_refs=Object.values(hashes).map(sha=>refs.find(r=>r.sha256===sha)!);
    event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"SERVER_PUBLICATION_STARTED",payload:{publication_id:prepared.publication_id,generation,manifest_hash:dependency},now});
    return {publication_id:prepared.publication_id,publisher_owner:owner,generation,job_id:jobId,video_id:job.job_key,title:job.title,category,hashes,manifest_hash:dependency,target,...(previous?{predecessor:previous}:{}),artifact_refs,non_english_cues:Array.isArray(job.checkpoint.non_english_cue_indexes)?job.checkpoint.non_english_cue_indexes.filter((v):v is number=>Number.isSafeInteger(v)):[]};
  }).immediate();
}
/** Resume the same immutable create-only intent after an ambiguous outcome.
 * Admin-only, no live worker or publisher may be displaced. */
export function resumeBbcPublication(db:Database.Database,jobId:string,cfg:BbcPublisherTarget,now=Date.now()):BbcPublicationIntent {
  return db.transaction(()=>{
    const job=getJob(db,jobId);
    if(!job||job.workflow_id!=="bbc-pipeline-v1"||job.stage!=="FIREBASE_SYNCHRONIZATION"||
      !["PENDING","RETRYABLE","REVIEW_REQUIRED","FAILED","RUNNING"].includes(job.status)||
      (job.lease_owner&&(!job.lease_until_ms||job.lease_until_ms>now)))throw new Error("COORDINATOR_BBC_RECOVERY_NOT_ELIGIBLE");
    const rows=db.prepare("SELECT * FROM coordinator_publications WHERE job_id=? AND state<>'COMPLETED'").all(jobId) as PublicationRow[];
    if(rows.length!==1)throw new Error("COORDINATOR_BBC_RECOVERY_NOT_ELIGIBLE");
    const row=rows[0]!;
    if(row.receipt_json||!row.publication_generation||
      !(row.state==="RECONCILE_REQUIRED"&&!row.publisher_owner&&!row.publisher_lease_until_ms||
        row.state==="PUBLISHING"&&row.publisher_lease_until_ms!==null&&row.publisher_lease_until_ms<=now))
      throw new Error("COORDINATOR_BBC_RECOVERY_NOT_ELIGIBLE");
    const {hashes,dependency}=bbcLocalQuality(db,job);
    const target={...cfg,material_id:"bbc_"+job.job_key};
    const category=typeof job.checkpoint.category==="string"?job.checkpoint.category.trim()||null:null;
    if(!row.target_json||row.target_key!==hashCanonical(target)||hashCanonical(JSON.parse(row.target_json))!==hashCanonical({target,title:job.title,category})||row.manifest_hash!==dependency)
      throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    const last=latestCompleted(db,jobId),previous=last?predecessor(last):undefined;
    if(row.publication_generation!==(previous?.generation??0)+1)throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    const revision=job.checkpoint.revision_request as {expected_generation?:number;manifest_hash?:string;predecessor_publication_id?:string}|undefined;
    if(previous&&(!revision||revision.expected_generation!==previous.generation||revision.manifest_hash!==dependency||revision.predecessor_publication_id!==previous.publication_id))throw new Error("COORDINATOR_BBC_REVISION_CONFLICT");
    const owner=randomUUID();
    const changed=db.prepare("UPDATE coordinator_publications SET state='PUBLISHING',publisher_owner=?,publisher_lease_until_ms=?,execution_attempt=execution_attempt+1,last_error_code=NULL,updated_at_ms=? WHERE publication_id=? AND (state='RECONCILE_REQUIRED' OR (state='PUBLISHING' AND publisher_lease_until_ms<=?))").run(owner,now+900_000,now,row.publication_id,now).changes;
    if(changed!==1)throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    db.prepare("UPDATE coordinator_jobs SET status='RETRYABLE',lease_owner=NULL,lease_until_ms=NULL,updated_at_ms=? WHERE job_id=?").run(now,jobId);
    const refs=listJobArtifacts(db,jobId) as BbcPublicationIntent["artifact_refs"];
    event(db,{workflow_id:job.workflow_id,job_id:jobId,event_type:"SERVER_PUBLICATION_RESUMED",payload:{publication_id:row.publication_id,generation:row.publication_generation},now});
    return {publication_id:row.publication_id,publisher_owner:owner,generation:row.publication_generation,job_id:jobId,video_id:job.job_key,title:job.title,category,hashes,manifest_hash:dependency,target,...(previous?{predecessor:previous}:{}),artifact_refs:Object.values(hashes).map(sha=>refs.find(r=>r.sha256===sha)!),non_english_cues:Array.isArray(job.checkpoint.non_english_cue_indexes)?job.checkpoint.non_english_cue_indexes.filter((v):v is number=>Number.isSafeInteger(v)):[]};
  }).immediate();
}
export function assertBbcPublisherOwnership(db:Database.Database,intent:BbcPublicationIntent,now=Date.now()) {
  const row=db.prepare("SELECT state,publisher_owner,publisher_lease_until_ms,publication_generation,manifest_hash FROM coordinator_publications WHERE publication_id=? AND job_id=?").get(intent.publication_id,intent.job_id) as {state:string;publisher_owner:string;publisher_lease_until_ms:number;publication_generation:number;manifest_hash:string}|undefined;
  if(!row||row.state!=="PUBLISHING"||row.publisher_owner!==intent.publisher_owner||row.publisher_lease_until_ms<=now||row.publication_generation!==intent.generation||row.manifest_hash!==intent.manifest_hash)
    throw new Error("COORDINATOR_BBC_PUBLISHER_LEASE_LOST");
  const job=getJob(db,intent.job_id);
  if(!job||job.stage!=="FIREBASE_SYNCHRONIZATION"||hashCanonical(bbcHashes(job))!==intent.manifest_hash||job.title!==intent.title||(typeof job.checkpoint.category==="string"?job.checkpoint.category.trim()||null:null)!==intent.category)
    throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
}
export function markBbcPublicationAmbiguous(db:Database.Database,intent:BbcPublicationIntent,now=Date.now()){
  db.transaction(()=>{
    const changed=db.prepare("UPDATE coordinator_publications SET state='RECONCILE_REQUIRED',publisher_owner=NULL,publisher_lease_until_ms=NULL,last_error_code='SERVER_PUBLICATION_OUTCOME_UNKNOWN',updated_at_ms=? WHERE publication_id=? AND state='PUBLISHING' AND publisher_owner=?").run(now,intent.publication_id,intent.publisher_owner).changes;
    if(changed)event(db,{workflow_id:"bbc-pipeline-v1",job_id:intent.job_id,event_type:"SERVER_PUBLICATION_RECONCILE_REQUIRED",payload:{publication_id:intent.publication_id},now});
  }).immediate();
}
/** Server-only readback commit. The CSV is a projection of this same
 * transaction; workers never mutate a second central CSV ledger. */
export function completeBbcPublication(db:Database.Database,intent:BbcPublicationIntent,receipt:Record<string,unknown>,now=Date.now()) {
  return db.transaction(()=>{
    assertBbcPublisherOwnership(db,intent,now);
    const job=getJob(db,intent.job_id)!;
    const {hashes,dependency}=bbcLocalQuality(db,job);
    if(dependency!==intent.manifest_hash||receipt.owner_uid!==intent.target.uid||receipt.publication_generation!==intent.generation||receipt.manifest_hash!==intent.manifest_hash)
      throw new Error("COORDINATOR_BBC_READBACK_MISMATCH");
    assertFirebaseReadback({video_id:job.job_key,category:intent.category,media_hash:hashes.media,subtitle_hash:hashes.subtitle,learning_content_hash:hashes.learning_content},receipt);
    if(receipt.learning_storage_path!==["users",intent.target.uid,"learning",intent.target.material_id,hashes.learning_content].join("/"))throw new Error("COORDINATOR_BBC_IMMUTABLE_LEARNING_PATH_REQUIRED");
    if(receipt.remote_fence_sha256!==hashCanonical({generation:intent.generation,manifestHash:intent.manifest_hash,ownerId:intent.target.uid,materialId:intent.target.material_id,publicationId:intent.publication_id}))throw new Error("COORDINATOR_BBC_REMOTE_FENCE_MISMATCH");
    const digest=hashCanonical(receipt),projection=bbcPublicationProjection(job,digest),rowSha=hashCanonical(projection);
    const saved={...receipt,receipt_sha256:digest};
    const changed=db.prepare("UPDATE coordinator_publications SET state='COMPLETED',receipt_json=?,publisher_owner=NULL,publisher_lease_until_ms=NULL,last_error_code=NULL,updated_at_ms=? WHERE publication_id=? AND state='PUBLISHING' AND publisher_owner=?").run(JSON.stringify(saved),now,intent.publication_id,intent.publisher_owner).changes;
    if(changed!==1)throw new Error("COORDINATOR_BBC_PUBLICATION_CONFLICT");
    const checkpoint={...job.checkpoint,server_publication:{publication_id:intent.publication_id,generation:intent.generation,manifest_hash:dependency,receipt_sha256:digest},firebase_sync_receipt:receipt,final_verification_receipt:{firebase_sync_receipt_sha256:digest,remote_readback:true,csv_verified:true,csv_row_sha256:rowSha}};
    db.prepare("UPDATE coordinator_jobs SET stage='FINAL_VERIFICATION',status='COMPLETED',required_capabilities_json='[]',lease_owner=NULL,lease_until_ms=NULL,checkpoint_json=?,updated_at_ms=? WHERE job_id=?").run(JSON.stringify(checkpoint),now,job.job_id);
    event(db,{workflow_id:job.workflow_id,job_id:job.job_id,event_type:"SERVER_PUBLICATION_READBACK_VERIFIED",payload:{publication_id:intent.publication_id,receipt_sha256:digest},now});
    event(db,{workflow_id:job.workflow_id,job_id:job.job_id,event_type:"FINAL_VERIFICATION_COMPLETED",payload:{csv_row_sha256:rowSha},now});
    return getJob(db,job.job_id)!;
  }).immediate();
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

export function listJobs(db: Database.Database, input: {workflow_id?:string;status?:CoordinatorStatus;limit?:number;offset?:number} = {}) {
  const limit = input.limit ?? 50, offset = input.offset ?? 0;
  if (!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(offset)||offset<0) throw new Error("COORDINATOR_QUERY_LIMIT_INVALID");
  const clauses:string[]=[], params:unknown[]=[];
  if (input.workflow_id) {clauses.push("workflow_id=?");params.push(input.workflow_id);}
  if (input.status) {if(!COORDINATOR_STATUSES.includes(input.status))throw new Error("COORDINATOR_STATUS_INVALID");clauses.push("status=?");params.push(input.status);}
  return db.prepare(`SELECT * FROM coordinator_jobs ${clauses.length?`WHERE ${clauses.join(" AND ")}`:""} ORDER BY updated_at_ms DESC LIMIT ? OFFSET ?`)
    .all(...params,limit,offset).map(row=>decodeJob(row as Record<string,unknown>));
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
  workflow(db,workflowId);
  const jobs=[] as CoordinatorJob[];for(let offset=0;;offset+=500){const batch=listJobs(db,{workflow_id:workflowId,limit:500,offset});jobs.push(...batch);if(batch.length<500)break;}
  const field=(value:unknown)=>`"${String(value??"").replace(/"/g,'""')}"`;
  const header=["job_id","job_key","title","stage","status","attempt","worker_id","lease_until_ms","updated_at_ms"];
  if(workflowId==="bbc-pipeline-v1"){
    header.push("firebase_sync_receipt_sha256","csv_row_sha256","last_published_generation","last_published_manifest_hash");
    const values=jobs.map(job=>{
      const row=latestCompleted(db,job.job_id);
      const saved=row?.receipt_json?JSON.parse(row.receipt_json):null;
      const receipt=job.checkpoint.final_verification_receipt as Record<string,unknown>|undefined;
      let digest="",rowSha="";
      if(saved&&receipt&&job.stage==="FINAL_VERIFICATION"&&job.status==="COMPLETED"){
        const {receipt_sha256,...body}=saved;
        if(typeof receipt_sha256!=="string"||hashCanonical(body)!==receipt_sha256||receipt.firebase_sync_receipt_sha256!==receipt_sha256||receipt.csv_row_sha256!==hashCanonical(bbcPublicationProjection(job,receipt_sha256)))throw new Error("COORDINATOR_BBC_CSV_RECEIPT_MISMATCH");
        digest=receipt_sha256;rowSha=String(receipt.csv_row_sha256);
      }
      return [job.job_id,job.job_key,job.title,job.stage,job.status,job.attempt,job.lease_owner,job.lease_until_ms,job.updated_at_ms,digest,rowSha,row?.publication_generation,row?.manifest_hash].map(field).join(",");
    });
    return [header.map(field).join(","),...values].join("\r\n")+"\r\n";
  }

  return [header.map(field).join(","),...jobs.map(job=>[job.job_id,job.job_key,job.title,job.stage,job.status,job.attempt,job.lease_owner,job.lease_until_ms,job.updated_at_ms].map(field).join(","))].join("\r\n")+"\r\n";
}

export function stats(db: Database.Database) {
  const jobs=db.prepare("SELECT workflow_id,status,stage,COUNT(*) AS count FROM coordinator_jobs GROUP BY workflow_id,status,stage ORDER BY workflow_id,status,stage").all();
  const workers=db.prepare("SELECT worker_id,platform,capabilities_json,last_seen_ms FROM coordinator_workers WHERE revoked_at_ms IS NULL ORDER BY last_seen_ms DESC").all()
    .map(row=>{const value=row as Record<string,unknown>;return {worker_id:value.worker_id,platform:value.platform,capabilities:JSON.parse(String(value.capabilities_json)),last_seen_ms:value.last_seen_ms};});
  const artifactBytes=(db.prepare("SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM coordinator_artifacts").get() as {bytes:number}).bytes;
  return {jobs,workers,artifact_bytes:artifactBytes};
}
