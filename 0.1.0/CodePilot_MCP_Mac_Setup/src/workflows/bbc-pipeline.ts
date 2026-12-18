import { BBC_AGENT_EXECUTION_POLICY, planParentExecution, planCueExecution } from "./bbc-agent-execution.js";
import { resolveYoutubeDateRange } from "../coordinator/bbc-retention.js";
import type { McpServer } from "@modelcontextprotocol/server";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { autoBootstrap } from "./bbc-bootstrap.js";
import { centralTrust } from "../trust/manager.js";
import { bbcPreflight } from "./bbc-preflight.js";
import { validateBbcArtifacts, canonicalBbcValidationPaths } from "./bbc-quality.js";
import { findMediaValidationReceipt, runBbcQualityV3 } from "./bbc-quality-v3.js";
import { configureBbcFirebaseOwner, syncBbcJobToFirebase } from "./bbc-firebase-sync.js";
import { getDataDirectory } from "../storage.js";
import { requireProjectWriteAccess } from "../workspace/registry.js";
import { bbcVideoId } from "../coordinator/job-key.js";
import { loadSkillBundle } from "../muse/transfer.js";
import { capabilityRemote, workerAuthorizationRemote, checkpointRemote, claimRemote, claimRecoveryRemote, coordinatorJobMatchesVideo, discoverRemote, previewYoutubeSourcesRemote, downloadArtifactRemote, getRemoteJob, hashCanonical, listArtifactsRemote, listQualityReceiptsRemote, listCategoriesRemote, listRemote, preparePublicationRemote, publicationStatusRemote, recoverRemote, releaseRemote, remoteConfig, renewRemote, resolveBbcArtifactRoot, runRemote, startLeaseHeartbeat, submitReceiptRemote, uploadArtifactRemote } from "../coordinator/bbc-client.js";

export const BBC_STAGES = ["DISCOVERY", "DOWNLOAD", "CLASSIFICATION", "TRANSCRIPTION", "SUBTITLE_GENERATION", "SUBTITLE_REVIEW", "LEARNING_CONTENT_GENERATION", "CONTENT_VALIDATION", "LOCAL_PUBLICATION", "FIREBASE_SYNCHRONIZATION", "FINAL_VERIFICATION"] as const;
export type BbcStage = typeof BBC_STAGES[number];
export const BBC_JOB_STATUSES = ["PENDING", "RUNNING", "FAILED", "RETRYABLE", "BLOCKED", "STALE", "REVIEW_REQUIRED", "CANCELLED", "COMPLETED"] as const;
export type BbcJobStatus = typeof BBC_JOB_STATUSES[number];
const obj=(value:unknown):Record<string,any>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,any>:{};
function safeResumeState(value:unknown):unknown{
  if(Array.isArray(value))return value.map(safeResumeState);
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value as Record<string,unknown>).filter(([key])=>!/(?:token|secret|password|credential|authorization|api[_-]?key|local_cache_path|machine_path|absolute_path)/i.test(key)).map(([key,item])=>[key,safeResumeState(item)]));
  return value;
}

type Job = {
  video_id: string; source_url: string; title: string; published_at: string | null; category: string | null;
  media_path: string | null; subtitle_path: string | null; learning_content_path: string | null;
  media_hash: string | null; subtitle_hash: string | null; learning_content_hash: string | null;
  current_stage: BbcStage; stage_status: BbcJobStatus; retry_count: number; error_details: string | null;
  model_information: string | null; quality_review_status: string | null; firebase_sync_status: string | null;
  worker_id: string | null; lease_until: string | null; checkpoint_json: string; created_at: string; updated_at: string; completed_at: string | null;
};
type JobPatch = Partial<Pick<Job, "category" | "media_path" | "subtitle_path" | "learning_content_path" | "media_hash" | "subtitle_hash" | "learning_content_hash" | "error_details" | "model_information" | "quality_review_status" | "firebase_sync_status">>;

function dbOpen(): Database.Database {
  const dir = resolve(getDataDirectory()); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = resolve(dir, "bbc-pipeline.sqlite3");
  try { closeSync(openSync(path, "wx", 0o600)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("BBC_DATABASE_PATH_UNSAFE"); if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) chmodSync(file, 0o600); }
    catch (error) { if (file === path || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const db = new Database(path, { timeout: 5000 });
  db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  db.exec(`CREATE TABLE IF NOT EXISTS bbc_pipeline_jobs (
    video_id TEXT PRIMARY KEY, source_url TEXT NOT NULL, title TEXT NOT NULL, published_at TEXT, category TEXT,
    media_path TEXT, subtitle_path TEXT, learning_content_path TEXT, media_hash TEXT, subtitle_hash TEXT, learning_content_hash TEXT,
    current_stage TEXT NOT NULL, stage_status TEXT NOT NULL, retry_count INTEGER NOT NULL DEFAULT 0, error_details TEXT,
    model_information TEXT, quality_review_status TEXT, firebase_sync_status TEXT, worker_id TEXT, lease_until TEXT,
    checkpoint_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
    CHECK(length(video_id) BETWEEN 6 AND 20), CHECK(current_stage IN (${BBC_STAGES.map(x => `'${x}'`).join(",")})),
    CHECK(stage_status IN (${BBC_JOB_STATUSES.map(x => `'${x}'`).join(",")}))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS bbc_pipeline_jobs_pending ON bbc_pipeline_jobs(stage_status, updated_at);
  CREATE TABLE IF NOT EXISTS bbc_pipeline_events(event_id TEXT PRIMARY KEY, video_id TEXT NOT NULL REFERENCES bbc_pipeline_jobs(video_id), event_type TEXT NOT NULL, payload_json TEXT NOT NULL, occurred_at TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS bbc_pipeline_events_job ON bbc_pipeline_events(video_id, occurred_at);
  CREATE TABLE IF NOT EXISTS bbc_pipeline_maintenance (
    id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), generation TEXT NOT NULL, changed_at TEXT NOT NULL, deployment_id TEXT
  ) STRICT;
  INSERT OR IGNORE INTO bbc_pipeline_maintenance VALUES(1,0,'initial','1970-01-01T00:00:00.000Z',NULL);
  CREATE TABLE IF NOT EXISTS bbc_pipeline_maintenance_events (
    event_id TEXT PRIMARY KEY, action TEXT NOT NULL, generation TEXT NOT NULL, occurred_at TEXT NOT NULL
  ) STRICT;`);
  return db;
}

export function upsertDiscoveredJob(input: { video_id: string; source_url?: string; title: string; published_at?: string | null; current_stage?: BbcStage; stage_status?: BbcJobStatus; category?: string | null; media_path?: string | null; subtitle_path?: string | null; learning_content_path?: string | null; checkpoint?: Record<string, unknown> }): Job {
  if (!/^[\w-]{6,20}$/.test(input.video_id) || !input.title.trim() || input.title.length > 500) throw new Error("BBC_DISCOVERY_RECORD_INVALID");
  const db = dbOpen(), now = new Date().toISOString();
  try {
    db.transaction(() => {
      db.prepare(`INSERT INTO bbc_pipeline_jobs(video_id,source_url,title,published_at,current_stage,stage_status,category,media_path,subtitle_path,learning_content_path,checkpoint_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(video_id) DO UPDATE SET source_url=excluded.source_url,title=excluded.title,
        published_at=COALESCE(excluded.published_at,bbc_pipeline_jobs.published_at),updated_at=excluded.updated_at
        WHERE bbc_pipeline_jobs.stage_status!='COMPLETED'`)
        .run(input.video_id, input.source_url ?? `https://www.youtube.com/watch?v=${input.video_id}`, input.title, input.published_at ?? null,
          input.current_stage ?? BBC_STAGES[0], input.stage_status ?? "PENDING", input.category ?? null, input.media_path ?? null,
          input.subtitle_path ?? null, input.learning_content_path ?? null, JSON.stringify(input.checkpoint ?? {}), now, now);
      const existed = db.prepare("SELECT 1 FROM bbc_pipeline_events WHERE video_id=? AND event_type='DISCOVERED' LIMIT 1").get(input.video_id);
      if (!existed) db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), input.video_id, "DISCOVERED", JSON.stringify(input), now);
    })();
    return db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(input.video_id) as Job;
  } finally { db.close(); }
}

type Maintenance = { enabled: number; generation: string; changed_at: string; deployment_id: string | null };
function maintenanceRow(db: Database.Database): Maintenance {
  return db.prepare("SELECT enabled,generation,changed_at,deployment_id FROM bbc_pipeline_maintenance WHERE id=1").get() as Maintenance;
}

function drainSnapshot(db: Database.Database) {
  const mode = maintenanceRow(db), now = new Date().toISOString();
  const running = db.prepare("SELECT video_id,current_stage,worker_id,lease_until FROM bbc_pipeline_jobs WHERE stage_status='RUNNING' ORDER BY video_id").all() as Pick<Job,"video_id"|"current_stage"|"worker_id"|"lease_until">[];
  const active = running.filter(j=>j.lease_until && j.lease_until > now);
  const expired = running.filter(j=>!j.lease_until || j.lease_until <= now);
  return {enabled:mode.enabled===1,generation:mode.generation,deployment_id:mode.deployment_id,changed_at:mode.changed_at,checked_at:now,active_count:active.length,expired_count:expired.length,active,expired,drained:mode.enabled===1 && running.length===0};
}
export function bbcDrainStatus() {
  const db = dbOpen();
  try { return db.transaction(()=>drainSnapshot(db))(); }
  finally { db.close(); }
}

export function setBbcMaintenance(enabled: boolean, generation?: string) {
  const db = dbOpen();
  try {
    return db.transaction(()=>{
      const current=maintenanceRow(db);
      if (enabled && current.enabled===1) return drainSnapshot(db);
      if (!enabled && current.enabled===0) return drainSnapshot(db);
      if (!enabled && current.deployment_id) throw new Error("BBC_MAINTENANCE_DEPLOYMENT_RESERVED");
      if (!enabled && generation!==current.generation) throw new Error("BBC_MAINTENANCE_GENERATION_MISMATCH");
      const now=new Date().toISOString(), next=enabled ? randomUUID() : current.generation;
      db.prepare("UPDATE bbc_pipeline_maintenance SET enabled=?,generation=?,changed_at=? WHERE id=1").run(enabled?1:0,next,now);
      db.prepare("INSERT INTO bbc_pipeline_maintenance_events VALUES(?,?,?,?)").run(randomUUID(),enabled?"ENTER":"EXIT",next,now);
      return drainSnapshot(db);
    }).immediate();
  } finally { db.close(); }
}

export function reserveBbcDeployment(generation: string) {
  const db=dbOpen();
  try {
    return db.transaction(()=>{
      const snapshot=drainSnapshot(db);
      if (!snapshot.drained || snapshot.generation!==generation || snapshot.deployment_id) throw new Error("BBC_DEPLOYMENT_NOT_DRAINED_OR_RESERVED");
      const id=randomUUID(), now=new Date().toISOString();
      db.prepare("UPDATE bbc_pipeline_maintenance SET deployment_id=? WHERE id=1").run(id);
      db.prepare("INSERT INTO bbc_pipeline_maintenance_events VALUES(?,?,?,?)").run(id,"DEPLOY_RESERVE",generation,now);
      return {...drainSnapshot(db),deployment_id:id};
    }).immediate();
  } finally { db.close(); }
}

export function releaseBbcDeployment(generation:string, deploymentId:string) {
  const db=dbOpen();
  try {
    return db.transaction(()=>{
      const mode=maintenanceRow(db);
      if (mode.enabled!==1 || mode.generation!==generation || !mode.deployment_id || mode.deployment_id!==deploymentId) throw new Error("BBC_DEPLOYMENT_RESERVATION_MISMATCH");
      db.prepare("UPDATE bbc_pipeline_maintenance SET deployment_id=NULL WHERE id=1").run();
      db.prepare("INSERT INTO bbc_pipeline_maintenance_events VALUES(?,?,?,?)").run(randomUUID(),"DEPLOY_RELEASE",generation,new Date().toISOString());
      return drainSnapshot(db);
    }).immediate();
  } finally { db.close(); }
}

export function claimBbcJob(videoId: string, workerId: string, leaseSeconds = 300): Job {
  if (!/^[\w-]{6,20}$/.test(videoId) || !/^[\w.:-]{1,100}$/.test(workerId)) throw new Error("BBC_CLAIM_INPUT_INVALID");
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 3600) throw new Error("BBC_LEASE_RANGE_INVALID");
  const db = dbOpen(), now = new Date().toISOString(), lease = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  try {
    db.transaction(() => {
      if (maintenanceRow(db).enabled===1) throw new Error("BBC_MAINTENANCE_DRAINING");
      const job = db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(videoId) as Job | undefined;
      if (!job) throw new Error("BBC_JOB_NOT_FOUND");
      if (job.stage_status === "COMPLETED" || (job.stage_status === "RUNNING" && job.lease_until && job.lease_until > now)) throw new Error("BBC_JOB_ALREADY_CLAIMED_OR_COMPLETE");
      const changed = db.prepare(`UPDATE bbc_pipeline_jobs SET stage_status='RUNNING',worker_id=?,lease_until=?,updated_at=?
        WHERE video_id=? AND stage_status!='COMPLETED' AND (stage_status!='RUNNING' OR lease_until IS NULL OR lease_until<=?)`).run(workerId, lease, now, videoId, now).changes;
      if (changed !== 1) throw new Error("BBC_JOB_CLAIM_CONFLICT");
      db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), videoId, "CLAIMED", JSON.stringify({ worker_id: workerId, lease_until: lease }), now);
    }).immediate();
    return db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(videoId) as Job;
  } finally { db.close(); }
}

function assertFirebaseReadback(job: Job, raw: unknown): void {
  const receipt = raw as { video_id?: string; firebase_sync_status?: string; material_id?: string; readback?: Record<string,string> } | undefined;
  const rb = receipt?.readback;
  const keys = ["asset_index","material_index","subtitle_en","subtitle_zh","learning_index","materialTitle", ...(job.category ? ["materialFolders","category"] : [])];
  if (receipt?.video_id !== job.video_id || receipt.firebase_sync_status !== "VERIFIED" || receipt.material_id !== "bbc_" + job.video_id || !rb ||
      !job.media_hash || !job.subtitle_hash || !job.learning_content_hash ||
      rb.media !== job.media_hash || rb.subtitle !== job.subtitle_hash ||
      (rb.reviewed_learning_content ?? rb.learning_content) !== job.learning_content_hash ||
      !/^[a-f0-9]{64}$/.test(rb.learning_content ?? "") ||
      (rb.reviewed_learning_content !== undefined && !/^[a-f0-9]{64}$/.test(rb.learning_document_id ?? "")) ||
      keys.some(key => !/^[a-f0-9]{64}$/.test(rb[key] ?? ""))) throw new Error("BBC_FIREBASE_READBACK_REQUIRED");
}

const verifiedFirebaseTransition = Symbol("verified Firebase readback");

export function releaseBbcLease(videoId: string, workerId: string): Job {
  const db = dbOpen(), now = new Date().toISOString();
  try {
    db.transaction(() => {
      const changed = db.prepare("UPDATE bbc_pipeline_jobs SET stage_status='RETRYABLE',worker_id=NULL,lease_until=NULL,updated_at=? WHERE video_id=? AND stage_status='RUNNING' AND worker_id=? AND lease_until>?").run(now, videoId, workerId, now).changes;
      if (changed !== 1) throw new Error("BBC_JOB_LEASE_LOST");
      db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), videoId, "LEASE_RELEASED", JSON.stringify({ worker_id: workerId }), now);
    }).immediate();
    return db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(videoId) as Job;
  } finally { db.close(); }
}

export function checkpointBbcJob(input: { video_id: string; worker_id: string; stage: BbcStage; status: BbcJobStatus; patch?: JobPatch; checkpoint?: Record<string, unknown> }, proof?: symbol): Job {
  if (!BBC_STAGES.includes(input.stage) || !BBC_JOB_STATUSES.includes(input.status)) throw new Error("BBC_CHECKPOINT_INPUT_INVALID");
  const db = dbOpen(), now = new Date().toISOString();
  try {
    db.transaction(() => {
      const row = db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(input.video_id) as Job | undefined;
      if (!row) throw new Error("BBC_JOB_NOT_FOUND");
      if (row.worker_id !== input.worker_id || !row.lease_until || row.lease_until <= now) throw new Error("BBC_JOB_LEASE_LOST");
      if (row.current_stage !== input.stage) throw new Error("BBC_STAGE_CHECKPOINT_OUT_OF_ORDER");
      const finalComplete = input.stage === "FINAL_VERIFICATION" && input.status === "COMPLETED";
      if (proof !== verifiedFirebaseTransition && (input.checkpoint?.firebase_sync_receipt !== undefined || input.checkpoint?.final_verification_receipt !== undefined)) throw new Error("BBC_FIREBASE_RECEIPT_INTERNAL_ONLY");
      if (input.stage === "FIREBASE_SYNCHRONIZATION" && input.status === "PENDING" && proof !== verifiedFirebaseTransition) throw new Error("BBC_FIREBASE_READBACK_REQUIRED");
      if (input.status === "COMPLETED" && !finalComplete) throw new Error("BBC_ONLY_FINAL_STAGE_CAN_COMPLETE_JOB");
      if (finalComplete && input.patch?.quality_review_status !== "PASSED") throw new Error("BBC_FINAL_GATE_NOT_PASSED");
      if (finalComplete && input.patch?.firebase_sync_status !== "VERIFIED") throw new Error("BBC_FIREBASE_VERIFICATION_REQUIRED");
      if (finalComplete) {
        const artifacts = { ...row, ...input.patch };
        const stored = JSON.parse(row.checkpoint_json);
        assertFirebaseReadback(row, stored.firebase_sync_receipt);
        if (row.firebase_sync_status !== "VERIFIED" || stored.quality_gate?.receipt_sha256 !== createHash("sha256").update(JSON.stringify(stored.firebase_sync_receipt)).digest("hex")) throw new Error("BBC_FIREBASE_RECEIPT_INVALID");
        for (const name of ["media_path", "subtitle_path", "learning_content_path", "media_hash", "subtitle_hash", "learning_content_hash"] as const) {
          if (!artifacts[name]) throw new Error("BBC_FINAL_ARTIFACTS_INCOMPLETE");
        }
        const gate = input.checkpoint?.quality_gate as Record<string, unknown> | undefined;
        const required = ["media_decoded", "subtitle_reviewed", "learning_reviewed", "content_validation", "local_publication", "firebase_objects_readback", "firebase_index_readback"];
        if (!gate || required.some(name => gate[name] !== true) || typeof gate.receipt_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(gate.receipt_sha256)) throw new Error("BBC_FINAL_EVIDENCE_REQUIRED");
      }
      for (const [name, value] of Object.entries(input.patch ?? {})) {
        if (name.endsWith("_hash") && value !== undefined && value !== null && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))) throw new Error("BBC_ARTIFACT_HASH_INVALID");
      }
      const p = input.patch ?? {};
      const changedSubtitle = !!p.subtitle_hash && !!row.subtitle_hash && p.subtitle_hash !== row.subtitle_hash;
      const changedMedia = !!p.media_hash && !!row.media_hash && p.media_hash !== row.media_hash;
      const changedSchema = input.checkpoint?.schema_hash !== undefined && row.checkpoint_json && JSON.parse(row.checkpoint_json).schema_hash !== undefined && input.checkpoint.schema_hash !== JSON.parse(row.checkpoint_json).schema_hash;
      const invalidationStage: BbcStage | null = changedMedia ? "TRANSCRIPTION" : changedSubtitle ? "SUBTITLE_REVIEW" : changedSchema ? "LEARNING_CONTENT_GENERATION" : null;
      if (finalComplete && invalidationStage) throw new Error("BBC_FINAL_DEPENDENCY_STALE");
      const nextCheckpoint = { ...JSON.parse(row.checkpoint_json), ...(input.checkpoint ?? {}) } as Record<string, unknown>;
      if (invalidationStage) {
        for (const key of ["quality_gate", "content_validation_receipt", "firebase_sync_receipt", "final_verification_receipt"]) delete nextCheckpoint[key];
        nextCheckpoint.invalidated_at = now;
        nextCheckpoint.invalidated_reason = changedMedia ? "media_hash_changed" : changedSubtitle ? "subtitle_hash_changed" : "schema_hash_changed";
      }
      const nextStage = invalidationStage ?? (input.status === "PENDING" ? BBC_STAGES[Math.min(BBC_STAGES.indexOf(input.stage) + 1, BBC_STAGES.length - 1)]! : input.stage);
      const keepSyncLease = proof === verifiedFirebaseTransition && input.stage === "FIREBASE_SYNCHRONIZATION" && input.status === "PENDING" && !invalidationStage;
      const nextStatus = finalComplete ? "COMPLETED" : invalidationStage ? "STALE" : keepSyncLease ? "RUNNING" : input.status;
      const completedAt = finalComplete ? now : null;
      db.prepare(`UPDATE bbc_pipeline_jobs SET current_stage=?,stage_status=?,retry_count=retry_count+?,category=COALESCE(?,category),
        media_path=COALESCE(?,media_path),subtitle_path=COALESCE(?,subtitle_path),learning_content_path=COALESCE(?,learning_content_path),
        media_hash=COALESCE(?,media_hash),subtitle_hash=COALESCE(?,subtitle_hash),learning_content_hash=COALESCE(?,learning_content_hash),
        error_details=?,model_information=COALESCE(?,model_information),quality_review_status=COALESCE(?,quality_review_status),
        firebase_sync_status=COALESCE(?,firebase_sync_status),checkpoint_json=?,worker_id=?,lease_until=?,completed_at=COALESCE(?,completed_at),updated_at=?
        WHERE video_id=?`).run(nextStage, nextStatus, input.status === "RETRYABLE" ? 1 : 0,
        p.category ?? null, p.media_path ?? null, p.subtitle_path ?? null, p.learning_content_path ?? null,
        p.media_hash ?? null, p.subtitle_hash ?? null, p.learning_content_hash ?? null, p.error_details ?? null,
        p.model_information ?? null, p.quality_review_status ?? null, p.firebase_sync_status ?? null,
        JSON.stringify(nextCheckpoint),
        nextStatus === "RUNNING" ? input.worker_id : null, nextStatus === "RUNNING" ? new Date(Date.now() + 300_000).toISOString() : null, completedAt, now, input.video_id);
      if (invalidationStage) {
        const resetSubtitle = invalidationStage === "TRANSCRIPTION";
        db.prepare(`UPDATE bbc_pipeline_jobs SET
          subtitle_path=CASE WHEN ? THEN NULL ELSE subtitle_path END,
          subtitle_hash=CASE WHEN ? THEN NULL ELSE subtitle_hash END,
          learning_content_path=NULL, learning_content_hash=NULL,
          quality_review_status=NULL, firebase_sync_status=NULL, completed_at=NULL
          WHERE video_id=?`).run(resetSubtitle ? 1 : 0, resetSubtitle ? 1 : 0, input.video_id);
      }
      db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), input.video_id, invalidationStage ? "DEPENDENCY_INVALIDATED" : "CHECKPOINT", JSON.stringify({ stage: input.stage, status: nextStatus, invalidated_from: invalidationStage, checkpoint: input.checkpoint ?? {} }), now);
    })();
    return db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(input.video_id) as Job;
  } finally { db.close(); }
}

/** Extend a live worker lease without advancing a stage. This is the explicit heartbeat operation. */
export function heartbeatBbcJob(videoId: string, workerId: string, leaseSeconds = 300): Job {
  if (!/^[\w-]{6,20}$/.test(videoId) || !/^[\w.:-]{1,100}$/.test(workerId)) throw new Error("BBC_HEARTBEAT_INPUT_INVALID");
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 3600) throw new Error("BBC_LEASE_RANGE_INVALID");
  const db = dbOpen(), now = new Date().toISOString(), lease = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  try {
    const changed = db.prepare("UPDATE bbc_pipeline_jobs SET lease_until=?,updated_at=? WHERE video_id=? AND stage_status='RUNNING' AND worker_id=? AND lease_until>?")
      .run(lease, now, videoId, workerId, now).changes;
    if (changed !== 1) throw new Error("BBC_JOB_LEASE_LOST");
    db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), videoId, "HEARTBEAT", JSON.stringify({ worker_id: workerId, lease_until: lease }), now);
    return db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(videoId) as Job;
  } finally { db.close(); }
}

/** Convert abandoned RUNNING rows to RETRYABLE after lease expiry; never resets a stage or artifact. */
export function recoverExpiredBbcJobs(): number {
  const db = dbOpen(), now = new Date().toISOString();
  try {
    return db.transaction(() => {
      // Expired is not proof of quiescence during deployment; fail closed.
      if (maintenanceRow(db).enabled===1) return 0;
      const expired = db.prepare("SELECT video_id,worker_id,current_stage FROM bbc_pipeline_jobs WHERE stage_status='RUNNING' AND (lease_until IS NULL OR lease_until<=?)").all(now) as Array<{video_id:string;worker_id:string|null;current_stage:BbcStage}>;
      for (const job of expired) {
        db.prepare("UPDATE bbc_pipeline_jobs SET stage_status='RETRYABLE',retry_count=retry_count+1,error_details='BBC_WORKER_LEASE_EXPIRED',worker_id=NULL,lease_until=NULL,updated_at=? WHERE video_id=? AND stage_status='RUNNING' AND (lease_until IS NULL OR lease_until<=?)").run(now, job.video_id, now);
        db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(), job.video_id, "LEASE_EXPIRED", JSON.stringify({ worker_id: job.worker_id, stage: job.current_stage }), now);
      }
      return expired.length;
    }).immediate();
  } finally { db.close(); }
}

export async function recoverBbcFirebaseStage(videoId: string, validate: (input: Parameters<typeof validateBbcArtifacts>[0]) => Promise<Pick<Awaited<ReturnType<typeof validateBbcArtifacts>>, "ok" | "stale" | "hashes">> = validateBbcArtifacts): Promise<Job> {
  const db = dbOpen();
  try {
    const get = () => db.prepare("SELECT * FROM bbc_pipeline_jobs WHERE video_id=?").get(videoId) as Job | undefined;
    if (maintenanceRow(db).enabled===1) throw new Error("BBC_MAINTENANCE_DRAINING");
    const row = get();
    if (!row || row.current_stage !== "FINAL_VERIFICATION" || row.completed_at || row.stage_status === "COMPLETED" || row.firebase_sync_status || row.worker_id || row.lease_until) throw new Error("BBC_STAGE_RECOVERY_NOT_ELIGIBLE");
    const c = JSON.parse(row.checkpoint_json);
    const gate = c.quality_gate;
    if (row.quality_review_status !== "PASSED" || c.firebase_sync_receipt || c.final_verification_receipt || !gate || !["media_decoded","subtitle_reviewed","learning_reviewed","content_validation","local_publication"].every(k => gate[k] === true) || gate.firebase_objects_readback || gate.firebase_index_readback) throw new Error("BBC_STAGE_RECOVERY_GATE_REQUIRED");
    const receiptPath = c.content_validation_receipt;
    if (typeof receiptPath !== "string" || c.content_validation_receipt_sha256 !== gate.receipt_sha256 || !/^[a-f0-9]{64}$/.test(gate.receipt_sha256)) throw new Error("BBC_STAGE_RECOVERY_RECEIPT_REQUIRED");
    const bytes = readFileSync(receiptPath);
    if (createHash("sha256").update(bytes).digest("hex") !== gate.receipt_sha256) throw new Error("BBC_STAGE_RECOVERY_RECEIPT_MISMATCH");
    const receipt = JSON.parse(bytes.toString("utf8"));
    const hashes = receipt.hashes ?? {media:receipt.media_sha256,subtitle:receipt.subtitle_sha256,learning_content:receipt.learning_sha256};
    if (receipt.video_id !== videoId || !row.media_hash || !row.subtitle_hash || !row.learning_content_hash || hashes.media !== row.media_hash || hashes.subtitle !== row.subtitle_hash || hashes.learning_content !== row.learning_content_hash) throw new Error("BBC_STAGE_RECOVERY_HASH_MISMATCH");
    const checked = await validate({video_id:videoId, media_path:row.media_path, subtitle_path:row.subtitle_path, learning_content_path:row.learning_content_path, media_hash:row.media_hash, subtitle_hash:row.subtitle_hash, learning_content_hash:row.learning_content_hash, non_english_cues:Array.isArray(c.non_english_cue_indexes) ? c.non_english_cue_indexes.filter(Number.isSafeInteger) : []});
    if (!checked.ok || checked.stale || checked.hashes.media !== row.media_hash || checked.hashes.subtitle !== row.subtitle_hash || checked.hashes.learning_content !== row.learning_content_hash) throw new Error("BBC_STAGE_RECOVERY_ARTIFACTS_STALE");
    return db.transaction(() => {
      const now = new Date().toISOString();
      if (maintenanceRow(db).enabled===1) throw new Error("BBC_MAINTENANCE_DRAINING");
      if (JSON.stringify(get()) !== JSON.stringify(row)) throw new Error("BBC_STAGE_RECOVERY_CONFLICT");
      const evidence = {from:"FINAL_VERIFICATION",to:"FIREBASE_SYNCHRONIZATION",reason:row.error_details,receipt_sha256:gate.receipt_sha256,at:now};
      db.prepare("UPDATE bbc_pipeline_jobs SET current_stage='FIREBASE_SYNCHRONIZATION',stage_status='RETRYABLE',error_details=NULL,checkpoint_json=?,updated_at=? WHERE video_id=?").run(JSON.stringify({...c,stage_recovery:evidence}),now,videoId);
      db.prepare("INSERT INTO bbc_pipeline_events VALUES(?,?,?,?,?)").run(randomUUID(),videoId,"STAGE_RECOVERED",JSON.stringify(evidence),now);
      return get()!;
    }).immediate();
  } finally { db.close(); }
}

export function listBbcJobs(limit = 100): Job[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("BBC_LIST_LIMIT_INVALID");
  const db = dbOpen(); try { return db.prepare("SELECT * FROM bbc_pipeline_jobs ORDER BY updated_at DESC LIMIT ?").all(limit) as Job[]; } finally { db.close(); }
}

export function recordFirebaseSync(videoId: string, workerId: string, result: Awaited<ReturnType<typeof syncBbcJobToFirebase>>): Job {
  const current = listBbcJobs(500).find(row => row.video_id === videoId);
  if (!current || current.current_stage !== "FIREBASE_SYNCHRONIZATION") throw new Error("BBC_FIREBASE_STAGE_NOT_READY");
  const checkpoint = JSON.parse(current.checkpoint_json) as Record<string, unknown>;
  const priorGate = checkpoint.quality_gate as Record<string, unknown> | undefined;
  if (!priorGate) throw new Error("BBC_FIREBASE_QUALITY_GATE_REQUIRED");
  assertFirebaseReadback(current, result);
  const receipt = { ...result, verified_at: new Date().toISOString() };
  const receiptSha = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  const afterSync = checkpointBbcJob({
    video_id: videoId, worker_id: workerId, stage: "FIREBASE_SYNCHRONIZATION", status: "PENDING",
    patch: { firebase_sync_status: "VERIFIED", media_hash: result.readback.media!, subtitle_hash: result.readback.subtitle!, learning_content_hash: result.readback.reviewed_learning_content ?? result.readback.learning_content!, error_details: null },
    checkpoint: { firebase_sync_receipt: receipt, quality_gate: { ...priorGate, firebase_objects_readback: true, firebase_index_readback: true, receipt_sha256: receiptSha } },
  }, verifiedFirebaseTransition);
  if (afterSync.current_stage !== "FINAL_VERIFICATION") throw new Error("BBC_FIREBASE_FINAL_STAGE_TRANSITION_FAILED");
  // Keep the original verified sync lease across the final transition; no new claim or drain gap.
  return checkpointBbcJob({
    video_id: videoId, worker_id: workerId, stage: "FINAL_VERIFICATION", status: "COMPLETED",
    patch: { firebase_sync_status: "VERIFIED", quality_review_status: "PASSED" },
    checkpoint: { final_verification_receipt: { firebase_sync_receipt_sha256: receiptSha, remote_readback: true }, quality_gate: JSON.parse(afterSync.checkpoint_json).quality_gate },
  }, verifiedFirebaseTransition);
}

export function discoverBbcChannel(limit = 50): { listed: number; new_video_ids: string[]; history_video_ids: string[]; pending_jobs: Job[]; listing_source: string } {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("BBC_DISCOVERY_LIMIT_INVALID");
  let payload: { entries?: Array<{ id?: string; url?: string; title?: string; description?: string; upload_date?: string; timestamp?: number }> };
  try {
    const output = execFileSync(process.env.YT_DLP_PATH ?? "yt-dlp", ["--flat-playlist", "--dump-single-json", "--playlist-end", String(limit), "--no-warnings", "https://www.youtube.com/@BBCNews/videos"],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    payload = JSON.parse(output);
  } catch { throw new Error("BBC_DISCOVERY_SOURCE_UNAVAILABLE"); }
  const listed = (payload.entries ?? []).filter(item => /^[\w-]{6,20}$/.test(item.id ?? ""));
  let historyText = ""; let linksText = "";
  try { historyText = readFileSync("/Users/linli/Desktop/BBCNews_progress.csv", "utf8"); } catch { /* history ledger is optional; the discovery result records the absence */ }
  try { linksText = readFileSync("/Users/linli/Desktop/BBCNews_links.txt", "utf8"); } catch { /* same */ }
  const parseCsv = (csv: string): string[][] => {
    const rows: string[][] = []; let row: string[] = [], field = "", quoted = false;
    for (let i = 0; i < csv.length; i++) {
      const char = csv[i]!;
      if (quoted && char === '"' && csv[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = !quoted;
      else if (!quoted && char === ",") { row.push(field); field = ""; }
      else if (!quoted && (char === "\n" || char === "\r")) { if (char === "\r" && csv[i + 1] === "\n") i++; row.push(field); if (row.some(value => value.trim())) rows.push(row); row = []; field = ""; }
      else field += char;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows;
  };
  const rows = parseCsv(historyText); const header = (rows.shift() ?? []).map(value => value.replace(/^\uFEFF/, "").trim().toLowerCase());
  const field = (row: string[], key: string) => row[header.indexOf(key)]?.trim() ?? "";
  const historyRows = rows.map(row => ({ id: field(row, "video_id"), url: field(row, "url"), audio: field(row, "audio"), subtitle: field(row, "subtitle"), status: field(row, "status"), notes: field(row, "notes") })).filter(row => /^[\w-]{6,20}$/.test(row.id));
  const csvHistoryIds = new Set(historyRows.map(row => row.id));
  const historyIds = new Set(csvHistoryIds);
  for (const match of linksText.matchAll(/(?:watch\?v=|youtu\.be\/)([\w-]{6,20})/g)) historyIds.add(match[1]!);
  const localArtifacts = new Map<string, { audio: string | null; subtitle: string | null; learning: string | null; relative: string }>();
  const root = "/Users/linli/Library/Mobile Documents/com~apple~CloudDocs/英文學習";
  const scan = (folder: string, depth: number) => {
    if (depth > 8) return;
    let entries; try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = resolve(folder, entry.name);
      if (entry.isDirectory()) scan(path, depth + 1);
      else if (entry.isFile()) {
        const match = entry.name.match(/\[([\w-]{6,20})\]\.(m4a|mp3|mp4|srt|learning\.json)$/i);
        if (!match) continue;
        const id = match[1]!, kind = match[2]!.toLowerCase(), relative = path.slice(root.length + 1);
        const artifact = localArtifacts.get(id) ?? { audio: null, subtitle: null, learning: null, relative };
        if (["m4a", "mp3", "mp4"].includes(kind)) artifact.audio = path;
        else if (kind === "srt") artifact.subtitle = path;
        else artifact.learning = path;
        localArtifacts.set(id, artifact);
      }
    }
  };
  scan(root, 0);
  const knownJobs = new Map(listBbcJobs(500).map(job => [job.video_id, job]));
  const listedIds = new Set(listed.map(item => item.id!));
  const historyTodo: string[] = [];
  for (const row of historyRows) {
    const id = row.id; const known = knownJobs.get(id);
    if (known?.stage_status === "COMPLETED") continue;
    const absoluteAudio = row.audio ? resolve(root, row.audio) : ""; const absoluteSubtitle = row.subtitle ? resolve(root, row.subtitle) : "";
    const audioExists = !!absoluteAudio && absoluteAudio.startsWith(`${root}/`) && existsNonemptyFile(absoluteAudio);
    const subtitleExists = !!absoluteSubtitle && absoluteSubtitle.startsWith(`${root}/`) && existsNonemptyFile(absoluteSubtitle);
    const absoluteLearning = absoluteSubtitle ? absoluteSubtitle.replace(/\.srt$/i, ".learning.json") : "";
    const learningExists = !!absoluteLearning && absoluteLearning.startsWith(`${root}/`) && existsNonemptyFile(absoluteLearning);
    const stage: BbcStage = subtitleExists ? learningExists ? "CONTENT_VALIDATION" : "SUBTITLE_REVIEW" : audioExists ? "TRANSCRIPTION" : "DOWNLOAD";
    const jobStatus: BbcJobStatus = subtitleExists || learningExists ? "REVIEW_REQUIRED" : "PENDING";
    const titleFromName = (row.subtitle || row.audio).split("/").at(-1)?.replace(/\s*\[[\w-]{6,20}\]\.(?:m4a|mp3|mp4|srt|learning\.json)$/i, "") || `BBC News ${id}`;
    if (!known) upsertDiscoveredJob({ video_id: id, source_url: row.url || `https://www.youtube.com/watch?v=${id}`, title: titleFromName, current_stage: stage, stage_status: jobStatus,
      category: row.audio.split("/")[0] || null, media_path: audioExists ? absoluteAudio : null, subtitle_path: subtitleExists ? absoluteSubtitle : null,
      learning_content_path: learningExists ? absoluteLearning : null,
      checkpoint: { import_source: "BBCNews_progress.csv", existing_status: row.status, existing_notes: row.notes, existing_media_present_nonempty: audioExists, existing_subtitle_present_nonempty: subtitleExists, existing_learning_content_present_nonempty: learningExists } });
    historyTodo.push(id);
  }
  for (const [id, artifact] of localArtifacts) {
    if (!listedIds.has(id) || csvHistoryIds.has(id) || knownJobs.has(id)) continue;
    const stage: BbcStage = artifact.subtitle ? artifact.learning ? "CONTENT_VALIDATION" : "SUBTITLE_REVIEW" : artifact.audio ? "TRANSCRIPTION" : "CONTENT_VALIDATION";
    const status: BbcJobStatus = artifact.subtitle || artifact.learning ? "REVIEW_REQUIRED" : "PENDING";
    const titleFromName = artifact.relative.split("/").at(-1)?.replace(/\s*\[[\w-]{6,20}\]\.(?:m4a|mp3|mp4|srt|learning\.json)$/i, "") || `BBC News ${id}`;
    upsertDiscoveredJob({ video_id: id, title: titleFromName, current_stage: stage, stage_status: status, category: artifact.relative.split("/")[0] || null,
      media_path: artifact.audio, subtitle_path: artifact.subtitle, learning_content_path: artifact.learning,
      checkpoint: { import_source: "local_media_scan", existing_media_present_nonempty: !!artifact.audio && existsNonemptyFile(artifact.audio), existing_subtitle_present_nonempty: !!artifact.subtitle && existsNonemptyFile(artifact.subtitle), existing_learning_content_present_nonempty: !!artifact.learning && existsNonemptyFile(artifact.learning) } });
    historyTodo.push(id);
  }
  const newIds: string[] = [];
  for (const item of listed) {
    const id = item.id!; const title = item.title?.trim() || `BBC News ${id}`;
    if (!knownJobs.has(id)) upsertDiscoveredJob({ video_id: id, source_url: `https://www.youtube.com/watch?v=${id}`, title, published_at: item.timestamp ? new Date(item.timestamp * 1000).toISOString() : item.upload_date ? `${item.upload_date.slice(0, 4)}-${item.upload_date.slice(4, 6)}-${item.upload_date.slice(6, 8)}T00:00:00.000Z` : null, checkpoint: { source_description: item.description?.slice(0, 4000) ?? "" } });
    if (!knownJobs.has(id) && !historyIds.has(id) && !localArtifacts.has(id)) newIds.push(id);
    else if (historyIds.has(id) && localArtifacts.has(id) && !historyTodo.includes(id)) historyTodo.push(id);
  }
  const pending = listBbcJobs(500).filter(job => job.stage_status !== "COMPLETED").sort((a, b) => Number(!historyTodo.includes(a.video_id)) - Number(!historyTodo.includes(b.video_id)));
  return { listed: listed.length, new_video_ids: newIds, history_video_ids: historyTodo, pending_jobs: pending, listing_source: "yt-dlp flat playlist metadata; no media downloaded" };
}

function existsNonemptyFile(path: string): boolean {
  try { const info = statSync(path); return info.isFile() && info.size > 0; } catch { return false; }
}

export function coordinatorValidationHashes(checkpoint:Record<string,unknown>,provided:{media?:string;subtitle?:string;learning_content?:string}={}) {
  const saved=checkpoint.hashes&&typeof checkpoint.hashes==="object"&&!Array.isArray(checkpoint.hashes)?checkpoint.hashes as Record<string,unknown>:{};
  const result={media:saved.media,subtitle:saved.subtitle,learning_content:saved.learning_content};
  for(const key of ["media","subtitle","learning_content"] as const){
    const value=result[key];
    if(typeof value!=="string"||!/^[a-f0-9]{64}$/i.test(value))throw new Error("BBC_COORDINATOR_CHECKPOINT_HASHES_REQUIRED");
    if(provided[key]&&provided[key]!.toLowerCase()!==value.toLowerCase())throw new Error("BBC_COORDINATOR_CHECKPOINT_HASH_MISMATCH");
  }
  return result as {media:string;subtitle:string;learning_content:string};
}

export function registerBbcPipeline(server: McpServer) {
  server.registerTool("bbc_news_pipeline", {
    title: "BBC News Pipeline / BBC 流程",
    description: "For metadata-only diversified source exploration use action=source-preview, optionally preview_source_ids and preview_today_only; this never downloads media or enqueues jobs. For explicit today/yesterday/date-range requests use action=discover with date_mode=today/yesterday/range (Asia/Taipei), range requires start_date and end_date YYYY-MM-DD; process only returned video IDs with claim. Call FIRST for YouTube 教材同步 and multi-source YouTube learning materials. Also call FIRST for 執行 BBC 流程、BBC 同步與相關驗收。For first use call action=preflight or action=bootstrap; prefer the Parent Agent pool for multi-video synchronization when actual host capacity permits; use action=run for sequential operation; Full Trust reuses configured enrollment authority and discovers local ELP tooling automatically. Preflight/status remain read-only. Do not infer VPS authorization from Full Trust. Never start Legacy unless explicitly configured. The VPS Coordinator is the sole task, lease, checkpoint and publication authority; requests fail closed if it is unreachable and never fall back to the Mac ledger. Use publication-prepare/status for the fenced server-owned Firebase Publisher and never publish directly from a Worker in Coordinator mode. Maintenance Mode blocks new claims; existing workers may checkpoint, heartbeat and release. Local maintenance, release and recover-stage retain their guarded behavior. Without central configuration return SETUP_REQUIRED; do not create a local BBC ledger. The BBC Skill delegates DOWNLOAD work to youtube_download_workflow. Phased batches use run: drain checkpointed work, serialize new-video discovery sweeps, and defer the initial untouched queue until a complete empty sweep. Fixed backlog-only processing uses claim. In pool mode only a Parent Agent owns a distinct agent_slot (1-5); Subagents never claim or use lease credentials. Read action=execution-plan for adaptive advisory allocation using actual host capacity. Pass the parent slot on every lease-scoped call and inspect status.worker_pool before claiming. The same Worker credential is a shared trust boundary.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: z.object({
      project_id: z.string().min(1).max(100),
      action: z.enum(["run", "skill", "preflight", "bootstrap", "status", "category-list", "discover", "source-preview", "validate", "configure-owner", "sync", "claim", "recovery-claim", "heartbeat", "recover", "recover-stage", "checkpoint", "advance", "release", "capabilities", "artifact-upload", "artifact-download", "artifact-list", "quality-receipt", "publication-prepare", "publication-status", "quality-v3", "maintenance-enter", "maintenance-exit", "drain-status", "execution-plan", "resume-context"]).default("run"),
      execution_mode:z.enum(["parents","cues"]).optional(), available_agent_launches:z.number().int().min(0).max(100).optional(),
      controller_can_execute:z.boolean().optional(), execution_eligible_jobs:z.number().int().nonnegative().optional(),
      execution_duration_ms:z.number().int().positive().max(21600000).optional(), execution_cue_count:z.number().int().positive().max(100000).optional(),
      execution_input_sha256:z.string().regex(/^[a-f0-9]{64}$/).optional(), execution_material_complexity:z.boolean().optional(),
      date_mode:z.enum(["today","yesterday","range"]).optional(), start_date:z.string().optional(), end_date:z.string().optional(),
      preview_source_ids:z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/)).min(1).max(12).optional(), preview_today_only:z.boolean().optional(), preview_source_offset:z.number().int().min(0).max(100).optional(),
      source_channel_id:z.string().regex(/^UC[A-Za-z0-9_-]{22}$/).optional(), video_id: z.string().optional(), worker_id: z.string().optional(), stage: z.enum([...BBC_STAGES, "NATIVE_VALIDATION"]).optional(),
      coordinator_job_id: z.string().optional(), recovery_expected_status:z.enum(["REVIEW_REQUIRED","FAILED","BLOCKED"]).optional(), fencing_token: z.number().int().positive().optional(), capabilities: z.array(z.string()).optional(), request_id:z.string().uuid().optional(),
      artifact_path: z.string().optional(), artifact_sha256: z.string().optional(), artifact_type: z.string().optional(), schema_version: z.string().optional(), validator_version: z.string().optional(), dependency_hash: z.string().optional(),
      media_path: z.string().optional(), subtitle_path: z.string().optional(), learning_content_path: z.string().optional(), media_hash: z.string().optional(), subtitle_hash: z.string().optional(), learning_content_hash: z.string().optional(),
      quality_operation:z.enum(["preflight","captions","full-window","full-summary","targeted","correct","revalidate","compare","freeze","final-preflight","rewind","publisher-plan","publisher-sample","publisher-accept","publisher-fallback","source-probe"]).optional(), quality_window_index:z.number().int().min(0).max(179).optional(), quality_language:z.string().optional(), quality_issue_id:z.string().optional(), quality_severity:z.enum(["P0","P1","P2","P3","UNKNOWN"]).optional(), quality_start_ms:z.number().int().nonnegative().optional(), quality_end_ms:z.number().int().positive().optional(), quality_prior_attempts:z.number().int().min(0).optional(), quality_decision_path:z.string().optional(), quality_correction_path:z.string().optional(),
      receipt_type: z.string().optional(), receipt_sha256: z.string().optional().describe("Optional expected SHA-256. Omit to compute the canonical digest from receipt_payload in the Runtime."), receipt_payload: z.record(z.string(),z.unknown()).optional(),
      idempotency_key: z.string().optional(), manifest_hash: z.string().optional(), publication_id: z.string().optional(),
      stage_status: z.enum(BBC_JOB_STATUSES).optional(), patch: z.record(z.string(), z.unknown()).optional(),
      checkpoint: z.record(z.string(), z.unknown()).optional(), limit: z.number().int().min(1).max(500).default(50),
      owner_uid: z.string().optional(), maintenance_generation: z.string().optional(), offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), agent_slot:z.number().int().min(1).max(5).optional(),
    }),
  }, async input => {
    await requireProjectWriteAccess(input.project_id);
    if (input.action === "maintenance-enter" || input.action === "maintenance-exit" || input.action === "drain-status") {
      const remote=remoteConfig();
      if(remote){
        if(input.action!=="drain-status")throw Error("UPDATE_REQUIRED_USE_CENTRAL_MAINTENANCE_V2");
        const result=(await listRemote(remote,1)).maintenance_control;
        if(result?.maintenance_protocol!==2)throw Error("BBC_COORDINATOR_MAINTENANCE_UNKNOWN");
        return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
      }
      const result = input.action === "drain-status" ? bbcDrainStatus() : setBbcMaintenance(input.action === "maintenance-enter", input.maintenance_generation);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if(input.action==="skill"){
      const {readFile}=await import("node:fs/promises");
      const legacy=process.env.BBC_WORKFLOW_MODE==="legacy"&&!process.env.BBC_WORKFLOW_COORDINATOR_URL&&process.env.BBC_WORKFLOW_REQUIRE_COORDINATOR!=="1";
      const skill=await readFile(new URL(legacy?"../../skills/bbc-news-pipeline/LEGACY.md":"../../skills/bbc-news-pipeline/SKILL.md",import.meta.url),"utf8");
      return {content:[{type:"text" as const,text:skill}],structuredContent:{name:"bbc-news-pipeline",version:legacy?"0.2.0":"0.6.0",instructions:skill}};
    }
    if(input.action==="bootstrap"||input.action==="run"){
      const initial=await bbcPreflight();
      if(input.action==="bootstrap"||(initial.status==="SETUP_REQUIRED"||initial.status==="READY"&&initial.checks.some(c=>c.name==="elp_native_validator"&&!c.ok))){
        let grant:ReturnType<typeof centralTrust.requireGlobalFullTrust>|undefined;
        try{grant=centralTrust.requireGlobalFullTrust();}catch{}
        if(grant){
          const revision=grant.revision;
          const prepared=await autoBootstrap(()=>{if(centralTrust.requireGlobalFullTrust().revision!==revision)throw Error("TRUST_REVISION_CHANGED");});
          const current=await bbcPreflight();
          if(input.action==="bootstrap"||prepared.status==="BLOCKED"||current.status!=="READY"){
            const result={...current,bootstrap:prepared};
            return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
          }
        }else if(input.action==="bootstrap"){
          const result={...initial,bootstrap:{status:"BLOCKED",next_actions:["Global Full Trust is required for automatic local setup. Use the platform guide for manual setup."]}};
          return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
        }
      }
    }
    if(["preflight","run","claim","recovery-claim","discover","status"].includes(input.action)){
      const preflight=await bbcPreflight();
      if(input.action==="preflight" || (preflight.status!=="READY" && (input.action!=="status" || preflight.status!=="SETUP_REQUIRED" || !("schema_version" in preflight)))){
        return {content:[{type:"text" as const,text:JSON.stringify(preflight)}],structuredContent:preflight};
      }
    }
    const configuredCoordinator = remoteConfig();
    if((input.date_mode||input.start_date||input.end_date)&&(input.action!=="discover"||!configuredCoordinator||!input.date_mode))throw Error("BBC_DATE_RANGE_REQUIRES_COORDINATOR_DISCOVER");
    const dateRange=input.date_mode?resolveYoutubeDateRange(input.date_mode,input.start_date,input.end_date):undefined;
    if(input.agent_slot!==undefined&&!configuredCoordinator)throw Error("BBC_COORDINATOR_WORKER_POOL_REQUIRED");
    if(input.agent_slot!==undefined&&(input.action==="run"||input.action==="discover"))throw Error("BBC_AGENT_SLOT_REQUIRES_CLAIM_ONLY");
    const coordinator=configuredCoordinator&&input.agent_slot!==undefined?{...configuredCoordinator,agentSlot:input.agent_slot}:configuredCoordinator;
    if(input.action==="execution-plan"){
      if(!coordinator||input.agent_slot!==undefined)throw Error("BBC_AGENT_EXECUTION_PLAN_REQUIRES_COORDINATOR_CONTROLLER");
      if(input.available_agent_launches===undefined)throw Error("BBC_AGENT_EXECUTION_HOST_CAPACITY_REQUIRED");
      let result;
      if(input.execution_mode==="cues"){
        if(!input.stage||!input.execution_duration_ms||!input.execution_cue_count||!input.execution_input_sha256)throw Error("BBC_AGENT_EXECUTION_CUE_INPUT_REQUIRED");
        result=planCueExecution({stage:input.stage,durationMs:input.execution_duration_ms,cueCount:input.execution_cue_count,inputSha256:input.execution_input_sha256,availableChildLaunches:input.available_agent_launches,materialComplexity:input.execution_material_complexity??false});
      }else{
        if(input.execution_eligible_jobs===undefined)throw Error("BBC_AGENT_EXECUTION_ELIGIBLE_JOBS_REQUIRED");
        const snapshot=await listRemote(coordinator,1);
        if(snapshot.maintenance_control?.maintenance_protocol!==2||snapshot.maintenance_control.workers.length!==1)throw Error("BBC_AGENT_EXECUTION_MAINTENANCE_UNKNOWN");
        result=planParentExecution({pool:snapshot.worker_pool,maintenance:snapshot.maintenance_control.workers[0]!.effective_admission!=="OPEN",eligibleJobs:input.execution_eligible_jobs,availableAgentLaunches:input.available_agent_launches,controllerCanExecute:input.controller_can_execute??false});
      }
      return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
    }
    if(input.action==="source-preview"){
      if(!coordinator||input.agent_slot!==undefined||input.source_channel_id||input.video_id)throw Error("DISCOVERY_PREVIEW_REQUIRES_COORDINATOR_CONTROLLER");
      const result=await previewYoutubeSourcesRemote(coordinator,{limit:Math.min(input.limit,50),...(input.preview_source_ids?{sourceIds:input.preview_source_ids}:{}),todayOnly:input.preview_today_only??false,...(input.preview_source_offset!==undefined?{sourceOffset:input.preview_source_offset}:{})});
      return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
    }
    if(input.action==="category-list"){
      if(!coordinator)throw new Error("BBC_COORDINATOR_REQUIRED");
      const result=await listCategoriesRemote(coordinator);
      return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
    }
    if(coordinator){
      const jobId=input.coordinator_job_id,token=input.fencing_token;
      if(input.action==="configure-owner")throw new Error("BBC_COORDINATOR_PUBLISHER_OWNS_FIREBASE_CONFIGURATION");
      if(input.action==="run"){const result=await runRemote(coordinator,Math.min(input.limit,200),input.video_id,undefined,true,input.source_channel_id);const skillUrl=new URL("../../skills/bbc-news-pipeline/SKILL.md",import.meta.url);const {readFile}=await import("node:fs/promises");const skill=await readFile(skillUrl,"utf8");return {content:[{type:"text" as const,text:`${JSON.stringify(result)}\n\n${skill}`}],structuredContent:{...result,skill,agent_execution_policy:BBC_AGENT_EXECUTION_POLICY}};}
      if(input.action==="discover"){const result=await discoverRemote(coordinator,Math.min(input.limit,200),undefined,input.source_channel_id,dateRange);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="status"){const result={...(await listRemote(coordinator,input.limit,input.offset)),agent_execution_policy:BBC_AGENT_EXECUTION_POLICY};return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="recovery-claim"){if(!jobId||!input.recovery_expected_status)throw new Error("BBC_RECOVERY_TARGET_REQUIRED");const result=await claimRecoveryRemote(coordinator,jobId,input.recovery_expected_status,input.request_id);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="recover"){const result=await recoverRemote(coordinator);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="capabilities"){const result=input.capabilities?await capabilityRemote(coordinator,input.capabilities):await workerAuthorizationRemote(coordinator);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="validate"){
        if(!input.video_id||!input.coordinator_job_id||!input.fencing_token||!input.media_path||!input.subtitle_path||!input.learning_content_path)throw new Error("BBC_COORDINATOR_VALIDATION_FIELDS_REQUIRED");
        const jobId=input.coordinator_job_id,fence=input.fencing_token,heartbeat=startLeaseHeartbeat(coordinator,jobId,fence);
        try{
          await heartbeat.check();
          const remote=await getRemoteJob(coordinator,jobId,fence),remoteJob=remote.job;
          if(remoteJob.status!=="RUNNING"||remoteJob.lease_owner!==coordinator.workerId||remoteJob.stage!=="CONTENT_VALIDATION"||typeof remoteJob.job_key!=="string"||!coordinatorJobMatchesVideo(remoteJob.job_key,input.video_id))throw new Error("BBC_COORDINATOR_CONTENT_VALIDATION_STAGE_REQUIRED");
          const checkpointData=remoteJob.checkpoint as Record<string,unknown>,hashes=coordinatorValidationHashes(checkpointData,{...(input.media_hash?{media:input.media_hash}:{}),...(input.subtitle_hash?{subtitle:input.subtitle_hash}:{}) ,...(input.learning_content_hash?{learning_content:input.learning_content_hash}:{})}),nonEnglish=Array.isArray(checkpointData.non_english_cue_indexes)?checkpointData.non_english_cue_indexes.filter(Number.isSafeInteger) as number[]:[];
          const libraryRoot=resolveBbcArtifactRoot(),paths=await canonicalBbcValidationPaths({video_id:input.video_id,media_path:input.media_path,subtitle_path:input.subtitle_path,learning_content_path:input.learning_content_path,media_hash:hashes.media,subtitle_hash:hashes.subtitle,learning_content_hash:hashes.learning_content,library_root:libraryRoot});
          const checkpoint={...await validateBbcArtifacts({video_id:input.video_id,...paths,media_hash:hashes.media,subtitle_hash:hashes.subtitle,learning_content_hash:hashes.learning_content,non_english_cues:nonEnglish,library_root:libraryRoot,signal:heartbeat.signal}),canonical_paths:paths};
          await heartbeat.check();
          if(checkpoint.ok){const dependencyHash=hashCanonical(checkpoint.hashes);const payload={...checkpoint,validator_version:"bbc-quality-v1",validated_at:new Date().toISOString()};const receipt=await submitReceiptRemote(coordinator,jobId,fence,{receiptType:"content_validation",receiptSha256:hashCanonical(payload),dependencyHash,validatorVersion:"bbc-quality-v1",payload});const result={...checkpoint,receipt};return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
          return {content:[{type:"text" as const,text:JSON.stringify(checkpoint)}],structuredContent:checkpoint};
        }finally{await heartbeat.stop();}
      }
      if(input.action==="sync")throw new Error("BBC_COORDINATOR_FIREBASE_PUBLISHER_NOT_AVAILABLE");
      if(input.action==="claim"){const result=await runRemote(coordinator,Math.min(input.limit,200),input.video_id,undefined,false,input.source_channel_id,input.request_id);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="heartbeat"||input.action==="release"){if(!jobId||!token)throw new Error("BBC_COORDINATOR_LEASE_FIELDS_REQUIRED");const result=input.action==="heartbeat"?await renewRemote(coordinator,jobId,token):await releaseRemote(coordinator,jobId,token);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="quality-v3"){if(!jobId||!token||!input.quality_operation)throw Error("BBC_V3_FIELDS_REQUIRED");const result=await runBbcQualityV3(coordinator,{op:input.quality_operation,jobId,fence:token,...(input.request_id?{requestId:input.request_id}:{}),...(input.media_path?{mediaPath:input.media_path}:{}),...(input.subtitle_path?{subtitlePath:input.subtitle_path}:{}),...(input.learning_content_path?{learningPath:input.learning_content_path}:{}),...(input.quality_decision_path?{decisionPath:input.quality_decision_path}:{}),...(input.quality_correction_path?{correctionPath:input.quality_correction_path}:{}),...(input.quality_window_index!==undefined?{windowIndex:input.quality_window_index}:{}),...(input.quality_language?{language:input.quality_language}:{}),...(input.quality_issue_id?{issueId:input.quality_issue_id}:{}),...(input.quality_severity?{severity:input.quality_severity}:{}),...(input.quality_start_ms!==undefined?{startMs:input.quality_start_ms}:{}),...(input.quality_end_ms!==undefined?{endMs:input.quality_end_ms}:{}),...(input.quality_prior_attempts!==undefined?{priorAttempts:input.quality_prior_attempts}:{})});return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="artifact-upload"){if(!jobId||!token||!input.artifact_path||!input.artifact_type)throw new Error("BBC_COORDINATOR_ARTIFACT_FIELDS_REQUIRED");const result=await uploadArtifactRemote(coordinator,{jobId,fencingToken:token,filePath:input.artifact_path,artifactType:input.artifact_type,...(input.schema_version?{schemaVersion:input.schema_version}:{}),...(input.validator_version?{validatorVersion:input.validator_version}:{}),...(input.dependency_hash?{dependencyHash:input.dependency_hash}:{})});return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="artifact-download"){if(!jobId||!token||!input.artifact_sha256)throw new Error("BBC_COORDINATOR_ARTIFACT_FIELDS_REQUIRED");const result=await downloadArtifactRemote(coordinator,jobId,token,input.artifact_sha256);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="artifact-list"){if(!jobId||!token)throw new Error("BBC_COORDINATOR_ARTIFACT_FIELDS_REQUIRED");const result=await listArtifactsRemote(coordinator,jobId,token);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="resume-context"){
        if(!jobId||!token)throw new Error("BBC_COORDINATOR_JOB_FIELDS_REQUIRED");
        const job=obj((await getRemoteJob(coordinator,jobId,token)).job),cp=obj(job.checkpoint),history=Array.isArray(cp.execution_history)?cp.execution_history.map(obj):[];
        const [artifactResult,receiptResult]=await Promise.all([listArtifactsRemote(coordinator,jobId,token),listQualityReceiptsRemote(coordinator,jobId,token)]);
        const stage=String(job.stage),next:Record<string,string>={DISCOVERY:"quality-v3 source-probe",DOWNLOAD:"media download and V3 preflight",CLASSIFICATION:"category resolution",TRANSCRIPTION:"publisher decision or saved ASR review/correction",SUBTITLE_GENERATION:"bilingual subtitle candidate and translation review",SUBTITLE_REVIEW:"comparison and freeze",LEARNING_CONTENT_GENERATION:"learning candidate and semantic review",CONTENT_VALIDATION:"content validation receipt",NATIVE_VALIDATION:"native validator receipt",LOCAL_PUBLICATION:"publication preflight and local publication",FIREBASE_SYNCHRONIZATION:"Firebase synchronization and readback",FINAL_VERIFICATION:"final verification receipt"};
        const unresolved=cp.v3_unresolved_issues??obj(cp.quality_convergence).unresolved??[];
        const skillRoot=resolve(dirname(fileURLToPath(import.meta.url)),"../..");
        const skillManifestVersion=loadSkillBundle(skillRoot).version;
        const context={schema:"coordinator-resume-context-v1",job_id:jobId,workflow_id:job.workflow_id,video_id:bbcVideoId(String(job.job_key)),objective:String(job.title??job.job_key),status:job.status,stage,attempt:job.attempt,lease_owner:job.lease_owner,fencing_token:job.fencing_token,checkpoint:safeResumeState(cp),completed_operations:safeResumeState(history.filter(x=>x.status==="COMPLETED")),pending_operations:safeResumeState(history.filter(x=>x.status==="RUNNING"||x.status==="FAILED")),artifacts:artifactResult.artifacts.map(x=>({sha256:x.sha256,artifact_type:x.artifact_type,stage:x.stage,dependency_hash:x.dependency_hash,schema_version:x.schema_version,created_at_ms:x.created_at_ms})),quality_receipts:receiptResult.receipts.map(x=>({receipt_id:x.receipt_id,receipt_type:x.receipt_type,stage:x.stage,dependency_hash:x.dependency_hash,validator_version:x.validator_version,receipt_sha256:x.receipt_sha256})),review_decisions:receiptResult.receipts.filter(x=>/review/i.test(String(x.receipt_type))).map(x=>({receipt_type:x.receipt_type,dependency_hash:x.dependency_hash,receipt_sha256:x.receipt_sha256})),unresolved_issues:safeResumeState(unresolved),resume_instructions:["Treat Coordinator status and hashes as authoritative.","Reconcile any RUNNING operation against its registered artifacts and checkpoint before retrying.","Reuse only artifacts whose dependency hashes match the current checkpoint.","Continue only after the stage quality gate is satisfied."],next_legal_operation:next[stage]??"inspect Coordinator workflow definition",quality_policy_version:cp.quality_policy_version??"bbc-quality-policy-v2",skill_manifest_version:skillManifestVersion};
        return {content:[{type:"text" as const,text:JSON.stringify(context)}],structuredContent:context};
      }
      if (input.action === "quality-receipt") {
        if (!jobId || !token || !input.receipt_type || input.receipt_sha256 === "" ||
            !input.dependency_hash || !input.validator_version || !input.receipt_payload) {
          throw new Error("BBC_COORDINATOR_RECEIPT_FIELDS_REQUIRED");
        }
        const payload = input.receipt_payload;
        const result = await submitReceiptRemote(coordinator, jobId, token, {
          receiptType: input.receipt_type,
          receiptSha256: input.receipt_sha256 ?? hashCanonical(payload),
          dependencyHash: input.dependency_hash,
          validatorVersion: input.validator_version,
          payload,
        });
        return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
      }
      if(input.action==="publication-prepare"){if(!jobId||!token||!input.idempotency_key||!input.manifest_hash)throw new Error("BBC_COORDINATOR_PUBLICATION_FIELDS_REQUIRED");const result=await preparePublicationRemote(coordinator,jobId,token,input.idempotency_key,input.manifest_hash);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="publication-status"){if(!jobId||!input.publication_id)throw new Error("BBC_COORDINATOR_PUBLICATION_FIELDS_REQUIRED");const result=await publicationStatusRemote(coordinator,jobId,input.publication_id);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      if(input.action==="checkpoint"||input.action==="advance"){if(!jobId||!token||!input.stage)throw new Error("BBC_COORDINATOR_CHECKPOINT_FIELDS_REQUIRED");if(input.action==="advance"&&input.stage_status!==undefined)throw new Error("BBC_ADVANCE_STATUS_NOT_ALLOWED");const status=input.action==="advance"?"PENDING":input.stage_status;if(!status)throw new Error("BBC_CHECKPOINT_STATUS_REQUIRED");
        if(input.stage==="DOWNLOAD"&&status==="PENDING"){
          const remote=await getRemoteJob(coordinator,jobId,token),job=remote.job;
          if(job.stage!=="DOWNLOAD"||job.status!=="RUNNING"||job.lease_owner!==coordinator.workerId)throw Error("BBC_DOWNLOAD_ACTIVE_JOB_REQUIRED");
          const saved=job.checkpoint as {hashes?:{media?:string}}|undefined,media=saved?.hashes?.media;
          if(!media||! /^[a-f0-9]{64}$/.test(media))throw Error("BBC_DOWNLOAD_MEDIA_HASH_REQUIRED");
          const receipts=(await listQualityReceiptsRemote(coordinator,jobId,token)).receipts;
          if(!findMediaValidationReceipt(receipts,media)){
            const validated=await runBbcQualityV3(coordinator,{op:"preflight",jobId,fence:token});
            if(!validated||typeof validated!=="object"||!("status" in validated)||validated.status!=="READY"||!("media_validation_receipt" in validated)||!validated.media_validation_receipt)throw Error("BBC_DOWNLOAD_MEDIA_VALIDATION_REQUIRED");
          }
        }
        const payload:{stage:string;status:string;patch?:Record<string,unknown>;checkpoint?:Record<string,unknown>}={stage:input.stage,status,...(input.patch?{patch:input.patch}:{}),...(input.checkpoint?{checkpoint:input.checkpoint}:{})};const result=await checkpointRemote(coordinator,jobId,token,payload);return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};}
      throw new Error("BBC_COORDINATOR_ACTION_REQUIRES_ARTIFACT_OR_PUBLICATION_ADAPTER");
    }
    if(input.action==="recovery-claim")throw new Error("BBC_COORDINATOR_REQUIRED");
    if (input.action === "status") { const result = { jobs: listBbcJobs(input.limit), maintenance: bbcDrainStatus() }; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
    if (input.action === "discover") { if (bbcDrainStatus().enabled) throw new Error("BBC_MAINTENANCE_DRAINING"); const result = discoverBbcChannel(Math.min(input.limit, 200)); return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
    if (input.action === "validate") {
      if (!input.video_id) throw new Error("BBC_VALIDATE_VIDEO_ID_REQUIRED");
      const job = listBbcJobs(500).find(row => row.video_id === input.video_id);
      if (!job) throw new Error("BBC_JOB_NOT_FOUND");
      const checkpoint = JSON.parse(job.checkpoint_json) as Record<string, unknown>;
      const nonEnglish = Array.isArray(checkpoint.non_english_cue_indexes) ? checkpoint.non_english_cue_indexes.filter(Number.isSafeInteger) as number[] : [];
      const result = await validateBbcArtifacts({ video_id: job.video_id, media_path: job.media_path, subtitle_path: job.subtitle_path,
        learning_content_path: job.learning_content_path, media_hash: job.media_hash, subtitle_hash: job.subtitle_hash,
        learning_content_hash: job.learning_content_hash, non_english_cues: nonEnglish });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "configure-owner") {
      if (!input.owner_uid) throw new Error("BBC_FIREBASE_OWNER_CONFIG_FIELDS_REQUIRED");
      const result = configureBbcFirebaseOwner({ owner_uid: input.owner_uid });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "sync") {
      if (!input.video_id) throw new Error("BBC_FIREBASE_VIDEO_ID_REQUIRED");
      const job = listBbcJobs(500).find(row => row.video_id === input.video_id);
      if (!job) throw new Error("BBC_JOB_NOT_FOUND");
      if (job.current_stage !== "FIREBASE_SYNCHRONIZATION") throw new Error("BBC_FIREBASE_STAGE_NOT_READY");
      const workerId = `firebase-${process.pid}-${randomUUID().slice(0, 8)}`;
      claimBbcJob(job.video_id, workerId);
      try {
        const result = await syncBbcJobToFirebase(job);
        const completed = recordFirebaseSync(job.video_id, workerId, result);
        const response = { ...result, stage_status: completed.stage_status, current_stage: completed.current_stage, completed_at: completed.completed_at };
        return { content: [{ type: "text" as const, text: JSON.stringify(response) }], structuredContent: response };
      } catch (error) {
        try { checkpointBbcJob({ video_id: job.video_id, worker_id: workerId, stage: "FIREBASE_SYNCHRONIZATION", status: "RETRYABLE", patch: { error_details: error instanceof Error ? error.message.slice(0, 200) : "BBC_FIREBASE_SYNC_FAILED" } }); } catch { /* Preserve the sync failure; lease recovery remains available. */ }
        throw error;
      }
    }
    if (input.action === "run") {
      const maintenance = bbcDrainStatus();
      if (maintenance.enabled) {
        const result = { maintenance, recovered_jobs:0, listed:0, new_video_ids:[], pending_jobs:[], discovery_paused:true };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
      }
      const recovered_jobs = recoverExpiredBbcJobs();
      const discovery = discoverBbcChannel(Math.min(input.limit, 200));
      const counts = discovery.pending_jobs.reduce<Record<string, number>>((result, job) => { result[job.stage_status] = (result[job.stage_status] ?? 0) + 1; return result; }, {});
      const result = { recovered_jobs, listed: discovery.listed, new_video_ids: discovery.new_video_ids, legacy_incomplete_count: discovery.history_video_ids.length,
        pending_count: discovery.pending_jobs.length, status_counts: counts, pending_jobs: discovery.pending_jobs.slice(0, 25).map(job => ({video_id:job.video_id,title:job.title,current_stage:job.current_stage,stage_status:job.stage_status})),
        truncated: discovery.pending_jobs.length > 25, listing_source: discovery.listing_source };
      const skillUrl = new URL("../../skills/bbc-news-pipeline/LEGACY.md", import.meta.url);
      const { readFile } = await import("node:fs/promises"); const skill = await readFile(skillUrl, "utf8");
      return { content: [{ type: "text" as const, text: `${JSON.stringify(result)}\n\n${skill}` }], structuredContent: { ...result, skill } };
    }
    if (input.action === "recover") { const result = { recovered_jobs: recoverExpiredBbcJobs() }; return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result }; }
    if (input.action === "release") {
      if (!input.video_id || !input.worker_id) throw new Error("BBC_RELEASE_FIELDS_REQUIRED");
      const result = releaseBbcLease(input.video_id,input.worker_id);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "recover-stage") {
      if (!input.video_id) throw new Error("BBC_RECOVERY_VIDEO_ID_REQUIRED");
      const result = await recoverBbcFirebaseStage(input.video_id);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "claim") {
      if (!input.video_id || !input.worker_id) throw new Error("BBC_CLAIM_FIELDS_REQUIRED");
      const result = claimBbcJob(input.video_id, input.worker_id); return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "checkpoint") {
      if (!input.video_id || !input.worker_id || !input.stage || !input.stage_status) throw new Error("BBC_CHECKPOINT_FIELDS_REQUIRED");
      if (input.stage === "NATIVE_VALIDATION") throw new Error("BBC_COORDINATOR_STAGE_REQUIRED");
      const payload: Parameters<typeof checkpointBbcJob>[0] = { video_id: input.video_id, worker_id: input.worker_id, stage: input.stage, status: input.stage_status };
      if (input.patch) payload.patch = input.patch as JobPatch;
      if (input.checkpoint) payload.checkpoint = input.checkpoint;
      const result = checkpointBbcJob(payload); return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "advance") {
      if (!input.video_id || !input.worker_id || !input.stage) throw new Error("BBC_ADVANCE_FIELDS_REQUIRED");
      if (input.stage_status !== undefined) throw new Error("BBC_ADVANCE_STATUS_NOT_ALLOWED");
      if (input.stage === "NATIVE_VALIDATION") throw new Error("BBC_COORDINATOR_STAGE_REQUIRED");
      if (input.stage === "FINAL_VERIFICATION") throw new Error("BBC_ADVANCE_FINAL_STAGE_NOT_SUPPORTED");
      const payload: Parameters<typeof checkpointBbcJob>[0] = { video_id: input.video_id, worker_id: input.worker_id, stage: input.stage, status: "PENDING" };
      if (input.patch) payload.patch = input.patch as JobPatch;
      if (input.checkpoint) payload.checkpoint = input.checkpoint;
      const result = checkpointBbcJob(payload); return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    if (input.action === "heartbeat") {
      if (!input.video_id || !input.worker_id) throw new Error("BBC_HEARTBEAT_FIELDS_REQUIRED");
      const result = heartbeatBbcJob(input.video_id, input.worker_id); return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
    }
    const skillUrl = new URL("../../skills/bbc-news-pipeline/LEGACY.md", import.meta.url);
    const { readFile } = await import("node:fs/promises"); const skill = await readFile(skillUrl, "utf8");
    return { content: [{ type: "text" as const, text: skill }], structuredContent: { name: "bbc-news-pipeline", version: "0.1.0", path: skillUrl.pathname, instructions: skill } };
  });
}
