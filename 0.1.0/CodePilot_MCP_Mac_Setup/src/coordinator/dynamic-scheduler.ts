import type Database from "better-sqlite3";
import { randomUUID, createHash } from "node:crypto";
import { effectiveSession } from "./maintenance.js";
import { youtubeDiscoveryPolicy, resolveYoutubeDateRange } from "./bbc-retention.js";
import { bbcVideoId } from "./job-key.js";
import { PHYSICAL_DAY_CAP, dayWindow, taipeiBusinessDate } from "./schedule-policy.js";
import { productionYoutubeChannels, youtubeCandidateAllowed } from "./youtube-admission.js";

const TAIPEI_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

export type DynamicScheduleMode = "interval" | "daily";
export type DynamicScheduleStatus = "DRAFT" | "ACTIVE" | "PAUSED" | "CANCELLED" | "COMPLETED";
export type DynamicControlAction = "ACTIVATE" | "START" | "PAUSE" | "RESUME" | "CANCEL" | "STOP";
export type DynamicRunStatus = "DUE" | "CLAIMED" | "ADMITTED" | "SKIPPED" | "EXPIRED" | "FAILED";

export type DynamicScheduleProgress = {
  business_date_taipei: string;
  today_admitted_count: number;
  daily_cap: number;
  remaining_today_capacity: number;
  total_admitted_count: number;
  completed_count: number;
  published_count: number;
  in_progress_count: number;
  failed_or_cancelled_count: number;
  total_target_count: number | null;
  remaining_total_target: number | null;
};

export type DynamicScheduleView = {
  scheduleId: string;
  revision: number;
  status: DynamicScheduleStatus;
  mode: DynamicScheduleMode;
  intervalMinutes: number | null;
  startMinute: number | null;
  time_taipei: string | null;
  perRunCount: number;
  targetCount: number;
  dailyCap: number;
  physicalDayCap: number;
  totalTargetCount: number | null;
  stopAtMs: number | null;
  stop_at_taipei: string | null;
  allowedChannelIds: string[];
  autoPublish: boolean;
  lastRunAtMs: number | null;
  last_run_at_taipei: string | null;
  nextRunAtMs: number | null;
  next_run_at_taipei: string | null;
  stopReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  progress: DynamicScheduleProgress;
};

export type DynamicRunRow = {
  run_id: string;
  schedule_id: string;
  business_date: string;
  scheduled_for_ms: number;
  target_count: number;
  admitted_count: number;
  status: DynamicRunStatus;
  claim_worker_id: string | null;
  claim_expires_at_ms: number | null;
  last_error_code: string | null;
  created_at_ms: number;
  updated_at_ms: number;
};

export type CreateDynamicScheduleInput = {
  schedule_id: string;
  mode?: DynamicScheduleMode | undefined;
  interval_minutes?: number | undefined;
  start_minute?: number | undefined;
  per_run_count?: number | undefined;
  target_count?: number | undefined;
  daily_cap?: number | undefined;
  total_target_count?: number | undefined;
  stop_at_ms?: number | undefined;
  allowed_channel_ids?: string[] | undefined;
  auto_publish?: boolean | undefined;
  activate?: boolean | undefined;
  run_immediately?: boolean | undefined;
};

export type EditDynamicScheduleInput = {
  expected_revision: number;
  mode?: DynamicScheduleMode | undefined;
  interval_minutes?: number | undefined;
  start_minute?: number | undefined;
  per_run_count?: number | undefined;
  target_count?: number | undefined;
  daily_cap?: number | undefined;
  total_target_count?: number | undefined;
  clear_total_target?: boolean | undefined;
  stop_at_ms?: number | undefined;
  clear_stop_at?: boolean | undefined;
  allowed_channel_ids?: string[] | undefined;
  auto_publish?: boolean | undefined;
  run_immediately?: boolean | undefined;
};

export type CandidateVideoInput = {
  video_id: string;
  title: string;
  source_channel_id: string;
  source_channel_name?: string | undefined;
  source_url?: string | undefined;
  published_at: string;
  live_status?: string | undefined;
};

export type CreateJobsBridge = (
  db: Database.Database,
  workflowId: string,
  items: Array<{
    job_key: string;
    title: string;
    stage?: string;
    priority?: number;
    max_attempts?: number;
    checkpoint?: Record<string, unknown>;
  }>,
  now: number,
) => {
  jobs: Array<{ job_id: string; job_key: string; title: string; stage: string; status: string }>;
  newly_created_job_keys: string[];
};

type ScheduleRecord = {
  schedule_id: string;
  revision: number;
  status: DynamicScheduleStatus;
  mode: DynamicScheduleMode;
  interval_minutes: number | null;
  start_minute: number | null;
  per_run_count: number;
  daily_cap: number;
  total_target_count: number | null;
  stop_at_ms: number | null;
  allowed_channel_ids_json: string;
  auto_publish: number;
  last_run_at_ms: number | null;
  next_run_at_ms: number | null;
  stop_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
  }
  return value;
}

function hashValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function validId(value: string): boolean {
  return ID_PATTERN.test(value);
}

export function formatTaipeiIso(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().replace("Z", "+08:00");
}

export function formatTimeTaipei(startMinute: number | null | undefined): string | null {
  if (startMinute === null || startMinute === undefined) return null;
  const hour = String(Math.floor(startMinute / 60)).padStart(2, "0");
  const minute = String(startMinute % 60).padStart(2, "0");
  return `${hour}:${minute}`;
}

export function parseStopAtTaipei(raw: string, now = Date.now()): number {
  const trimmed = raw.trim();
  const hhmm = /^(\d{2}):(\d{2})$/.exec(trimmed);
  if (hhmm) {
    const hour = Number(hhmm[1]);
    const minute = Number(hhmm[2]);
    if (hour > 23 || minute > 59) throw new Error("AUTONOMOUS_SCHEDULE_STOP_AT_INVALID");
    const today = taipeiBusinessDate(now);
    const todayDue = dayWindow(today, hour * 60 + minute).dueMs;
    return todayDue > now ? todayDue : todayDue + DAY_MS;
  }
  const dateTime = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (dateTime) {
    const parsed = Date.parse(`${dateTime[1]}T${dateTime[2]}:${dateTime[3]}:${dateTime[4] ?? "00"}+08:00`);
    if (!Number.isFinite(parsed)) throw new Error("AUTONOMOUS_SCHEDULE_STOP_AT_INVALID");
    return parsed;
  }
  const iso = Date.parse(trimmed);
  if (Number.isFinite(iso)) return iso;
  throw new Error("AUTONOMOUS_SCHEDULE_STOP_AT_INVALID");
}

export function initDynamicScheduler(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordinator_autonomous_schedules (
      schedule_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL CHECK(revision >= 1),
      status TEXT NOT NULL CHECK(status IN ('DRAFT','ACTIVE','PAUSED','CANCELLED','COMPLETED')),
      mode TEXT NOT NULL CHECK(mode IN ('interval','daily')),
      interval_minutes INTEGER CHECK(interval_minutes IS NULL OR (interval_minutes >= 1 AND interval_minutes <= 1440)),
      start_minute INTEGER CHECK(start_minute IS NULL OR (start_minute >= 0 AND start_minute <= 1439)),
      per_run_count INTEGER NOT NULL CHECK(per_run_count >= 1 AND per_run_count <= ${PHYSICAL_DAY_CAP}),
      daily_cap INTEGER NOT NULL CHECK(daily_cap >= 1 AND daily_cap <= ${PHYSICAL_DAY_CAP}),
      total_target_count INTEGER CHECK(total_target_count IS NULL OR (total_target_count >= 1 AND total_target_count <= 1000)),
      stop_at_ms INTEGER CHECK(stop_at_ms IS NULL OR stop_at_ms > 0),
      allowed_channel_ids_json TEXT NOT NULL,
      auto_publish INTEGER NOT NULL DEFAULT 0 CHECK(auto_publish IN (0,1)),
      last_run_at_ms INTEGER,
      next_run_at_ms INTEGER,
      stop_reason TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coordinator_autonomous_runs (
      run_id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL REFERENCES coordinator_autonomous_schedules(schedule_id),
      business_date TEXT NOT NULL,
      scheduled_for_ms INTEGER NOT NULL,
      target_count INTEGER NOT NULL CHECK(target_count >= 1 AND target_count <= ${PHYSICAL_DAY_CAP}),
      admitted_count INTEGER NOT NULL DEFAULT 0 CHECK(admitted_count >= 0),
      status TEXT NOT NULL CHECK(status IN ('DUE','CLAIMED','ADMITTED','SKIPPED','EXPIRED','FAILED')),
      claim_worker_id TEXT,
      claim_expires_at_ms INTEGER,
      last_error_code TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS coordinator_autonomous_runs_slot
      ON coordinator_autonomous_runs(schedule_id, scheduled_for_ms);
    CREATE INDEX IF NOT EXISTS coordinator_autonomous_runs_due
      ON coordinator_autonomous_runs(status, scheduled_for_ms, schedule_id);
    CREATE TABLE IF NOT EXISTS coordinator_autonomous_jobs (
      job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id),
      schedule_id TEXT NOT NULL REFERENCES coordinator_autonomous_schedules(schedule_id),
      run_id TEXT NOT NULL REFERENCES coordinator_autonomous_runs(run_id),
      business_date TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coordinator_autonomous_jobs_schedule
      ON coordinator_autonomous_jobs(schedule_id, business_date);
  `);
}

function defaultChannelIds(db: Database.Database, now: number): string[] {
  const ids = productionYoutubeChannels(db, now).filter((channel) => channel.enabled).map((channel) => channel.id);
  return ids.length ? [...new Set(ids)] : ["UC16niRr50-MSBwiO3YDb3RA"];
}

function validateAllowedChannels(ids: string[]): string[] {
  if (!ids.length || ids.length > 100 || ids.some((id) => !CHANNEL_ID_PATTERN.test(id))) {
    throw new Error("AUTONOMOUS_SCHEDULE_CHANNEL_INVALID");
  }
  return [...new Set(ids)];
}

export function computeNextRunMs(
  schedule: Pick<ScheduleRecord, "status" | "mode" | "interval_minutes" | "start_minute" | "last_run_at_ms" | "stop_at_ms">,
  now: number,
  options?: { runImmediately?: boolean; afterTriggeredAtMs?: number },
): number | null {
  if (schedule.status !== "ACTIVE") return null;
  if (schedule.stop_at_ms !== null && now >= schedule.stop_at_ms) return null;

  let nextMs: number;
  if (schedule.mode === "interval") {
    const stepMs = (schedule.interval_minutes ?? 60) * MINUTE_MS;
    if (options?.afterTriggeredAtMs !== undefined) {
      const stepped = options.afterTriggeredAtMs + stepMs;
      nextMs = stepped > now ? stepped : now + stepMs;
    } else if (options?.runImmediately) {
      nextMs = now;
    } else {
      nextMs = now + stepMs;
    }
  } else {
    const startMinute = schedule.start_minute ?? 480;
    if (options?.afterTriggeredAtMs !== undefined) {
      const tomorrow = taipeiBusinessDate(options.afterTriggeredAtMs + DAY_MS);
      nextMs = dayWindow(tomorrow, startMinute).dueMs;
      while (nextMs <= now) {
        nextMs = dayWindow(taipeiBusinessDate(nextMs + DAY_MS), startMinute).dueMs;
      }
    } else if (options?.runImmediately) {
      nextMs = now;
    } else {
      const today = taipeiBusinessDate(now);
      const todayDue = dayWindow(today, startMinute).dueMs;
      nextMs = todayDue > now ? todayDue : dayWindow(taipeiBusinessDate(now + DAY_MS), startMinute).dueMs;
    }
  }

  if (schedule.stop_at_ms !== null && nextMs >= schedule.stop_at_ms) return null;
  return nextMs;
}

export function getScheduleProgress(
  db: Database.Database,
  scheduleId: string,
  dailyCap: number,
  totalTargetCount: number | null,
  now = Date.now(),
): DynamicScheduleProgress {
  const businessDate = taipeiBusinessDate(now);
  const counts = db.prepare(`
    SELECT
      COUNT(*) AS total_admitted_count,
      SUM(CASE WHEN aj.business_date = ? THEN 1 ELSE 0 END) AS today_admitted_count,
      SUM(CASE WHEN j.status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_count,
      SUM(CASE WHEN j.status IN ('PENDING','RETRYABLE','RUNNING','BLOCKED') THEN 1 ELSE 0 END) AS in_progress_count,
      SUM(CASE WHEN j.status IN ('FAILED','CANCELLED','REVIEW_REQUIRED') THEN 1 ELSE 0 END) AS failed_or_cancelled_count,
      SUM(CASE WHEN EXISTS (
        SELECT 1 FROM coordinator_publications p WHERE p.job_id = j.job_id AND p.state = 'COMPLETED'
      ) THEN 1 ELSE 0 END) AS published_count
    FROM coordinator_autonomous_jobs aj
    JOIN coordinator_jobs j ON j.job_id = aj.job_id
    WHERE aj.schedule_id = ?
  `).get(businessDate, scheduleId) as {
    total_admitted_count: number | null;
    today_admitted_count: number | null;
    completed_count: number | null;
    in_progress_count: number | null;
    failed_or_cancelled_count: number | null;
    published_count: number | null;
  };

  const todayAdmitted = Number(counts.today_admitted_count ?? 0);
  const completedCount = Number(counts.completed_count ?? 0);
  return {
    business_date_taipei: businessDate,
    today_admitted_count: todayAdmitted,
    daily_cap: dailyCap,
    remaining_today_capacity: Math.max(0, dailyCap - todayAdmitted),
    total_admitted_count: Number(counts.total_admitted_count ?? 0),
    completed_count: completedCount,
    published_count: Number(counts.published_count ?? 0),
    in_progress_count: Number(counts.in_progress_count ?? 0),
    failed_or_cancelled_count: Number(counts.failed_or_cancelled_count ?? 0),
    total_target_count: totalTargetCount,
    remaining_total_target: totalTargetCount !== null ? Math.max(0, totalTargetCount - completedCount) : null,
  };
}

function toScheduleView(db: Database.Database, row: ScheduleRecord, now: number): DynamicScheduleView {
  return {
    scheduleId: row.schedule_id,
    revision: row.revision,
    status: row.status,
    mode: row.mode,
    intervalMinutes: row.interval_minutes,
    startMinute: row.start_minute,
    time_taipei: formatTimeTaipei(row.start_minute),
    perRunCount: row.per_run_count,
    targetCount: row.per_run_count,
    dailyCap: row.daily_cap,
    physicalDayCap: PHYSICAL_DAY_CAP,
    totalTargetCount: row.total_target_count,
    stopAtMs: row.stop_at_ms,
    stop_at_taipei: formatTaipeiIso(row.stop_at_ms),
    allowedChannelIds: JSON.parse(row.allowed_channel_ids_json) as string[],
    autoPublish: Boolean(row.auto_publish),
    lastRunAtMs: row.last_run_at_ms,
    last_run_at_taipei: formatTaipeiIso(row.last_run_at_ms),
    nextRunAtMs: row.next_run_at_ms,
    next_run_at_taipei: formatTaipeiIso(row.next_run_at_ms),
    stopReason: row.stop_reason,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    progress: getScheduleProgress(db, row.schedule_id, row.daily_cap, row.total_target_count, now),
  };
}

function readScheduleRecord(db: Database.Database, scheduleId: string): ScheduleRecord | undefined {
  return db
    .prepare("SELECT * FROM coordinator_autonomous_schedules WHERE schedule_id = ?")
    .get(scheduleId) as ScheduleRecord | undefined;
}

export function reconcileScheduleStopConditions(db: Database.Database, now = Date.now()): number {
  const rows = db
    .prepare("SELECT * FROM coordinator_autonomous_schedules WHERE status IN ('ACTIVE','PAUSED')")
    .all() as ScheduleRecord[];
  let changed = 0;
  for (const row of rows) {
    let reason: string | null = null;
    if (row.total_target_count !== null) {
      const progress = getScheduleProgress(db, row.schedule_id, row.daily_cap, row.total_target_count, now);
      const reachedTarget = row.auto_publish
        ? progress.published_count >= row.total_target_count && progress.completed_count >= row.total_target_count
        : progress.completed_count >= row.total_target_count;
      if (reachedTarget) {
        reason = "TOTAL_TARGET_REACHED";
      }
    }
    if (!reason && row.status === "ACTIVE" && row.stop_at_ms !== null && now >= row.stop_at_ms) {
      reason = "STOP_AT_REACHED";
    }
    if (!reason) continue;

    db.prepare(`
      UPDATE coordinator_autonomous_schedules
      SET status = 'COMPLETED', revision = revision + 1, next_run_at_ms = NULL, stop_reason = ?, updated_at_ms = ?
      WHERE schedule_id = ? AND status IN ('ACTIVE','PAUSED')
    `).run(reason, now, row.schedule_id);
    db.prepare(`
      UPDATE coordinator_autonomous_runs
      SET status = 'EXPIRED', last_error_code = ?, updated_at_ms = ?
      WHERE schedule_id = ? AND status = 'DUE'
    `).run(reason, now, row.schedule_id);
    changed++;
  }
  return changed;
}

export type AutonomousJobRecordView = {
  schedule_id: string;
  run_id: string;
  business_date: string;
  created_at_ms: number;
  job_id: string;
  job_key: string;
  video_id: string;
  title: string;
  stage: string;
  status: string;
  attempt: number;
  max_attempts: number;
  fencing_token: number;
  lease_owner: string | null;
  updated_at_ms: number;
  awaiting_reasoning: boolean;
  reasoning_pending: Record<string, unknown> | null;
  v3_transcript_path: string | null;
  caption_source_state: string | null;
  category: string | null;
  auto_publish_requested: boolean;
  hashes: Record<string, unknown> | null;
  publication_id: string | null;
  publication_state: string | null;
  manifest_hash: string | null;
  publication_updated_at_ms: number | null;
  publication_receipt: Record<string, unknown> | null;
};

export function listAutonomousJobs(
  db: Database.Database,
  options: { scheduleId?: string; status?: string; limit?: number } = {},
): AutonomousJobRecordView[] {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.scheduleId) {
    clauses.push("aj.schedule_id = ?");
    params.push(options.scheduleId);
  }
  if (options.status) {
    clauses.push("j.status = ?");
    params.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`
    SELECT
      aj.schedule_id,
      aj.run_id,
      aj.business_date,
      aj.created_at_ms,
      j.job_id,
      j.job_key,
      j.title,
      j.stage,
      j.status,
      j.attempt,
      j.max_attempts,
      j.fencing_token,
      j.lease_owner,
      j.checkpoint_json,
      j.updated_at_ms,
      p.publication_id,
      p.state AS publication_state,
      p.manifest_hash,
      p.receipt_json,
      p.updated_at_ms AS publication_updated_at_ms
    FROM coordinator_autonomous_jobs aj
    JOIN coordinator_jobs j ON j.job_id = aj.job_id
    LEFT JOIN coordinator_publications p ON p.publication_id = (
      SELECT p2.publication_id
      FROM coordinator_publications p2
      WHERE p2.job_id = j.job_id
      ORDER BY p2.publication_generation DESC, p2.updated_at_ms DESC
      LIMIT 1
    )
    ${where}
    ORDER BY aj.created_at_ms DESC, j.job_id DESC
    LIMIT ?
  `).all(...params, limit) as Array<{
    schedule_id: string;
    run_id: string;
    business_date: string;
    created_at_ms: number;
    job_id: string;
    job_key: string;
    title: string;
    stage: string;
    status: string;
    attempt: number;
    max_attempts: number;
    fencing_token: number;
    lease_owner: string | null;
    checkpoint_json: string;
    updated_at_ms: number;
    publication_id: string | null;
    publication_state: string | null;
    manifest_hash: string | null;
    receipt_json: string | null;
    publication_updated_at_ms: number | null;
  }>;

  return rows.map((row) => {
    let cp: Record<string, unknown> = {};
    try {
      cp = JSON.parse(row.checkpoint_json) as Record<string, unknown>;
    } catch {
      cp = {};
    }
    const reasoningPending =
      cp.autonomous_reasoning_pending &&
      typeof cp.autonomous_reasoning_pending === "object" &&
      !Array.isArray(cp.autonomous_reasoning_pending)
        ? (cp.autonomous_reasoning_pending as Record<string, unknown>)
        : null;
    const captionObj =
      cp.v3_source_caption && typeof cp.v3_source_caption === "object" && !Array.isArray(cp.v3_source_caption)
        ? (cp.v3_source_caption as Record<string, unknown>)
        : null;
    const hintObj =
      cp.v3_caption_hint && typeof cp.v3_caption_hint === "object" && !Array.isArray(cp.v3_caption_hint)
        ? (cp.v3_caption_hint as Record<string, unknown>)
        : null;
    const hashes =
      cp.hashes && typeof cp.hashes === "object" && !Array.isArray(cp.hashes)
        ? (cp.hashes as Record<string, unknown>)
        : null;
    let receipt: Record<string, unknown> | null = null;
    if (row.receipt_json) {
      try {
        receipt = JSON.parse(row.receipt_json) as Record<string, unknown>;
      } catch {
        receipt = null;
      }
    }
    const videoId = bbcVideoId(row.job_key) ?? row.job_key;
    return {
      schedule_id: row.schedule_id,
      run_id: row.run_id,
      business_date: row.business_date,
      created_at_ms: row.created_at_ms,
      job_id: row.job_id,
      job_key: row.job_key,
      video_id: videoId,
      title: row.title,
      stage: row.stage,
      status: row.status,
      attempt: row.attempt,
      max_attempts: row.max_attempts,
      fencing_token: row.fencing_token,
      lease_owner: row.lease_owner,
      updated_at_ms: row.updated_at_ms,
      awaiting_reasoning: Boolean(reasoningPending && row.status === "BLOCKED"),
      reasoning_pending: reasoningPending,
      v3_transcript_path: typeof cp.v3_transcript_path === "string" ? cp.v3_transcript_path : null,
      caption_source_state:
        typeof captionObj?.source_state === "string"
          ? captionObj.source_state
          : typeof hintObj?.source_state === "string"
            ? hintObj.source_state
            : null,
      category: typeof cp.category === "string" ? cp.category : null,
      auto_publish_requested: cp.auto_publish_requested === true,
      hashes,
      publication_id: row.publication_id,
      publication_state: row.publication_state,
      manifest_hash: row.manifest_hash,
      publication_updated_at_ms: row.publication_updated_at_ms,
      publication_receipt: receipt,
    };
  });
}

function withIdempotency<T>(
  db: Database.Database,
  scope: string,
  key: string,
  request: unknown,
  now: number,
  action: () => T & { outcome?: string },
): T {
  if (!validId(scope) || !validId(key)) throw new Error("COORDINATOR_IDEMPOTENCY_KEY_INVALID");
  const requestHash = hashValue(request);
  const tx = db.transaction(() => {
    const prior = db
      .prepare("SELECT request_hash, response_json FROM coordinator_idempotency WHERE scope = ? AND idempotency_key = ?")
      .get(scope, key) as { request_hash: string; response_json: string } | undefined;
    if (prior) {
      if (prior.request_hash !== requestHash) throw new Error("COORDINATOR_IDEMPOTENCY_CONFLICT");
      const parsed = JSON.parse(prior.response_json) as T & { outcome?: string };
      if (typeof parsed.outcome === "string" && !parsed.outcome.startsWith("REPLAY:")) {
        return { ...parsed, outcome: `REPLAY:${parsed.outcome}` };
      }
      return parsed;
    }
    const result = action();
    db.prepare("INSERT INTO coordinator_idempotency VALUES(?,?,?,?,?)").run(
      scope,
      key,
      requestHash,
      JSON.stringify(result),
      now,
    );
    return result;
  });
  return tx.immediate();
}

export function createDynamicSchedule(
  db: Database.Database,
  idempotencyKey: string,
  input: CreateDynamicScheduleInput,
  now = Date.now(),
): { outcome: string; schedule: DynamicScheduleView } {
  if (!validId(input.schedule_id)) throw new Error("AUTONOMOUS_SCHEDULE_ID_INVALID");
  const mode: DynamicScheduleMode =
    input.mode ?? (input.interval_minutes !== undefined ? "interval" : "daily");
  const intervalMinutes = mode === "interval" ? input.interval_minutes : null;
  if (mode === "interval") {
    if (!Number.isInteger(intervalMinutes) || intervalMinutes! < 1 || intervalMinutes! > 1440) {
      throw new Error("AUTONOMOUS_SCHEDULE_INTERVAL_INVALID");
    }
  }
  const startMinute = mode === "daily" ? (input.start_minute ?? 480) : null;
  if (mode === "daily" && (!Number.isInteger(startMinute) || startMinute! < 0 || startMinute! > 1439)) {
    throw new Error("AUTONOMOUS_SCHEDULE_TIME_INVALID");
  }

  const dailyCap = input.daily_cap ?? PHYSICAL_DAY_CAP;
  if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > PHYSICAL_DAY_CAP) {
    throw new Error("SCHEDULER_TARGET_COUNT_INVALID");
  }

  const defaultPerRun = mode === "daily" ? (input.target_count ?? dailyCap) : (input.per_run_count ?? input.target_count ?? 1);
  const perRunCount = input.per_run_count ?? input.target_count ?? defaultPerRun;
  if (!Number.isInteger(perRunCount) || perRunCount < 1 || perRunCount > PHYSICAL_DAY_CAP) {
    throw new Error("SCHEDULER_TARGET_COUNT_INVALID");
  }
  if (perRunCount > dailyCap) {
    throw new Error("AUTONOMOUS_SCHEDULE_COUNT_EXCEEDS_DAILY_CAP");
  }

  const totalTargetCount = input.total_target_count ?? null;
  if (totalTargetCount !== null && (!Number.isInteger(totalTargetCount) || totalTargetCount < 1 || totalTargetCount > 1000)) {
    throw new Error("AUTONOMOUS_SCHEDULE_TOTAL_TARGET_INVALID");
  }

  const stopAtMs = input.stop_at_ms ?? null;
  if (stopAtMs !== null && (!Number.isSafeInteger(stopAtMs) || stopAtMs <= now)) {
    throw new Error("AUTONOMOUS_SCHEDULE_STOP_AT_MUST_BE_FUTURE");
  }

  return withIdempotency(db, "dynamic-schedule-create", idempotencyKey, input, now, () => {
    const existing = readScheduleRecord(db, input.schedule_id);
    if (existing) throw new Error("SCHEDULER_ALREADY_EXISTS");

    const channels = validateAllowedChannels(input.allowed_channel_ids ?? defaultChannelIds(db, now));
    const activate = input.activate !== false;
    const status: DynamicScheduleStatus = activate ? "ACTIVE" : "DRAFT";
    const revision = activate ? 2 : 1;
    const nextRunAtMs = computeNextRunMs(
      { status, mode, interval_minutes: intervalMinutes ?? null, start_minute: startMinute, last_run_at_ms: null, stop_at_ms: stopAtMs },
      now,
      { runImmediately: input.run_immediately === true },
    );

    db.prepare(`
      INSERT INTO coordinator_autonomous_schedules(
        schedule_id, revision, status, mode, interval_minutes, start_minute,
        per_run_count, daily_cap, total_target_count, stop_at_ms,
        allowed_channel_ids_json, auto_publish, last_run_at_ms, next_run_at_ms,
        stop_reason, created_at_ms, updated_at_ms
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,NULL,?,?)
    `).run(
      input.schedule_id,
      revision,
      status,
      mode,
      intervalMinutes ?? null,
      startMinute,
      perRunCount,
      dailyCap,
      totalTargetCount,
      stopAtMs,
      JSON.stringify(channels),
      input.auto_publish ? 1 : 0,
      nextRunAtMs,
      now,
      now,
    );

    const created = readScheduleRecord(db, input.schedule_id)!;
    return { outcome: "APPLIED", schedule: toScheduleView(db, created, now) };
  });
}

export function editDynamicSchedule(
  db: Database.Database,
  idempotencyKey: string,
  scheduleId: string,
  input: EditDynamicScheduleInput,
  now = Date.now(),
): { outcome: string; schedule: DynamicScheduleView } {
  if (!validId(scheduleId)) throw new Error("AUTONOMOUS_SCHEDULE_ID_INVALID");
  if (!Number.isInteger(input.expected_revision) || input.expected_revision < 1) {
    throw new Error("SCHEDULER_REVISION_INVALID");
  }

  return withIdempotency(db, `dynamic-schedule-edit-${hashValue(scheduleId).slice(0, 32)}`, idempotencyKey, { scheduleId, ...input }, now, () => {
    reconcileScheduleStopConditions(db, now);
    const current = readScheduleRecord(db, scheduleId);
    if (!current) throw new Error("SCHEDULER_NOT_FOUND");
    if (current.revision !== input.expected_revision) throw new Error("SCHEDULER_REVISION_CONFLICT");
    if (current.status === "CANCELLED" || current.status === "COMPLETED") {
      throw new Error("SCHEDULER_TERMINAL_STATE");
    }

    const nextMode: DynamicScheduleMode =
      input.mode ?? (input.interval_minutes !== undefined ? "interval" : input.start_minute !== undefined ? "daily" : current.mode);
    const nextInterval =
      nextMode === "interval" ? (input.interval_minutes ?? current.interval_minutes ?? undefined) : null;
    if (nextMode === "interval" && (!Number.isInteger(nextInterval) || nextInterval! < 1 || nextInterval! > 1440)) {
      throw new Error("AUTONOMOUS_SCHEDULE_INTERVAL_INVALID");
    }

    const nextStartMinute =
      nextMode === "daily" ? (input.start_minute ?? current.start_minute ?? 480) : null;
    if (nextMode === "daily" && (!Number.isInteger(nextStartMinute) || nextStartMinute! < 0 || nextStartMinute! > 1439)) {
      throw new Error("AUTONOMOUS_SCHEDULE_TIME_INVALID");
    }

    const nextDailyCap = input.daily_cap ?? current.daily_cap;
    if (!Number.isInteger(nextDailyCap) || nextDailyCap < 1 || nextDailyCap > PHYSICAL_DAY_CAP) {
      throw new Error("SCHEDULER_TARGET_COUNT_INVALID");
    }

    const explicitPerRun = input.per_run_count ?? input.target_count;
    const nextPerRun =
      explicitPerRun !== undefined
        ? explicitPerRun
        : nextMode === "daily" && input.daily_cap !== undefined
          ? nextDailyCap
          : Math.min(current.per_run_count, nextDailyCap);
    if (!Number.isInteger(nextPerRun) || nextPerRun < 1 || nextPerRun > PHYSICAL_DAY_CAP) {
      throw new Error("SCHEDULER_TARGET_COUNT_INVALID");
    }
    if (nextPerRun > nextDailyCap) {
      throw new Error("AUTONOMOUS_SCHEDULE_COUNT_EXCEEDS_DAILY_CAP");
    }

    const nextTotalTarget = input.clear_total_target
      ? null
      : (input.total_target_count !== undefined ? input.total_target_count : current.total_target_count);
    if (nextTotalTarget !== null && (!Number.isInteger(nextTotalTarget) || nextTotalTarget < 1 || nextTotalTarget > 1000)) {
      throw new Error("AUTONOMOUS_SCHEDULE_TOTAL_TARGET_INVALID");
    }

    const nextStopAt = input.clear_stop_at
      ? null
      : (input.stop_at_ms !== undefined ? input.stop_at_ms : current.stop_at_ms);
    if (nextStopAt !== null && input.stop_at_ms !== undefined && (!Number.isSafeInteger(nextStopAt) || nextStopAt <= now)) {
      throw new Error("AUTONOMOUS_SCHEDULE_STOP_AT_MUST_BE_FUTURE");
    }

    const nextChannels = input.allowed_channel_ids
      ? validateAllowedChannels(input.allowed_channel_ids)
      : (JSON.parse(current.allowed_channel_ids_json) as string[]);
    const nextAutoPublish = input.auto_publish !== undefined ? (input.auto_publish ? 1 : 0) : current.auto_publish;
    const nextRunAtMs = computeNextRunMs(
      {
        status: current.status,
        mode: nextMode,
        interval_minutes: nextInterval ?? null,
        start_minute: nextStartMinute,
        last_run_at_ms: current.last_run_at_ms,
        stop_at_ms: nextStopAt,
      },
      now,
      {
        runImmediately:
          input.run_immediately === true ||
          (input.run_immediately === undefined &&
            current.next_run_at_ms !== null &&
            current.next_run_at_ms <= now),
      },
    );

    const updated = db.prepare(`
      UPDATE coordinator_autonomous_schedules
      SET revision = revision + 1,
          mode = ?,
          interval_minutes = ?,
          start_minute = ?,
          per_run_count = ?,
          daily_cap = ?,
          total_target_count = ?,
          stop_at_ms = ?,
          allowed_channel_ids_json = ?,
          auto_publish = ?,
          next_run_at_ms = ?,
          updated_at_ms = ?
      WHERE schedule_id = ? AND revision = ?
    `).run(
      nextMode,
      nextInterval ?? null,
      nextStartMinute,
      nextPerRun,
      nextDailyCap,
      nextTotalTarget,
      nextStopAt,
      JSON.stringify(nextChannels),
      nextAutoPublish,
      nextRunAtMs,
      now,
      scheduleId,
      input.expected_revision,
    );
    if (updated.changes !== 1) throw new Error("SCHEDULER_REVISION_CONFLICT");

    reconcileScheduleStopConditions(db, now);
    const saved = readScheduleRecord(db, scheduleId)!;
    return { outcome: "APPLIED", schedule: toScheduleView(db, saved, now) };
  });
}

export function controlDynamicSchedule(
  db: Database.Database,
  idempotencyKey: string,
  scheduleId: string,
  expectedRevision: number,
  action: DynamicControlAction,
  now = Date.now(),
): { outcome: string; schedule: DynamicScheduleView } {
  if (!validId(scheduleId)) throw new Error("AUTONOMOUS_SCHEDULE_ID_INVALID");
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new Error("SCHEDULER_REVISION_INVALID");
  }

  return withIdempotency(
    db,
    `dynamic-schedule-ctl-${hashValue(scheduleId).slice(0, 32)}`,
    idempotencyKey,
    { scheduleId, expectedRevision, action },
    now,
    () => {
      reconcileScheduleStopConditions(db, now);
      const current = readScheduleRecord(db, scheduleId);
      if (!current) throw new Error("SCHEDULER_NOT_FOUND");
      if (current.revision !== expectedRevision) throw new Error("SCHEDULER_REVISION_CONFLICT");

      let nextStatus: DynamicScheduleStatus;
      let stopReason: string | null = current.stop_reason;
      if (action === "ACTIVATE" || action === "START") {
        if (current.status === "CANCELLED" || current.status === "COMPLETED") {
          throw new Error("SCHEDULER_TERMINAL_STATE");
        }
        nextStatus = "ACTIVE";
        stopReason = null;
      } else if (action === "PAUSE") {
        if (current.status !== "ACTIVE") throw new Error("SCHEDULER_STATE_TRANSITION_INVALID");
        nextStatus = "PAUSED";
      } else if (action === "RESUME") {
        if (current.status !== "PAUSED") throw new Error("SCHEDULER_STATE_TRANSITION_INVALID");
        nextStatus = "ACTIVE";
      } else {
        if (current.status === "CANCELLED" || current.status === "COMPLETED") {
          throw new Error("SCHEDULER_TERMINAL_STATE");
        }
        nextStatus = "CANCELLED";
        stopReason = action === "STOP" ? "STOPPED_BY_USER" : "CANCELLED_BY_USER";
      }

      const nextRunAtMs =
        nextStatus === "ACTIVE"
          ? computeNextRunMs(
              {
                status: nextStatus,
                mode: current.mode,
                interval_minutes: current.interval_minutes,
                start_minute: current.start_minute,
                last_run_at_ms: current.last_run_at_ms,
                stop_at_ms: current.stop_at_ms,
              },
              now,
            )
          : null;

      const changed = db.prepare(`
        UPDATE coordinator_autonomous_schedules
        SET status = ?, revision = revision + 1, next_run_at_ms = ?, stop_reason = ?, updated_at_ms = ?
        WHERE schedule_id = ? AND revision = ?
      `).run(nextStatus, nextRunAtMs, stopReason, now, scheduleId, expectedRevision).changes;
      if (changed !== 1) throw new Error("SCHEDULER_REVISION_CONFLICT");

      if (nextStatus === "PAUSED" || nextStatus === "CANCELLED") {
        db.prepare(`
          UPDATE coordinator_autonomous_runs
          SET status = 'EXPIRED', last_error_code = ?, updated_at_ms = ?
          WHERE schedule_id = ? AND status = 'DUE'
        `).run(`SCHEDULE_${nextStatus}`, now, scheduleId);
      }

      const saved = readScheduleRecord(db, scheduleId)!;
      return { outcome: "APPLIED", schedule: toScheduleView(db, saved, now) };
    },
  );
}

export function listDynamicSchedules(db: Database.Database, now = Date.now()) {
  const tx = db.transaction(() => {
    reconcileScheduleStopConditions(db, now);
    const rows = db
      .prepare("SELECT * FROM coordinator_autonomous_schedules ORDER BY schedule_id")
      .all() as ScheduleRecord[];
    const schedules = rows.map((row) => toScheduleView(db, row, now));
    const timers = rows
      .filter((row) => row.status === "ACTIVE" && row.next_run_at_ms !== null)
      .map((row) => ({
        schedule_id: row.schedule_id,
        next_day: taipeiBusinessDate(row.next_run_at_ms!),
        next_due_ms: row.next_run_at_ms!,
        next_due_taipei: formatTaipeiIso(row.next_run_at_ms!),
      }));
    const recentRuns = db
      .prepare("SELECT * FROM coordinator_autonomous_runs ORDER BY created_at_ms DESC, run_id DESC LIMIT 30")
      .all() as DynamicRunRow[];
    return { schedules, timers, recent_runs: recentRuns };
  });
  return tx.immediate();
}

export function tickDynamicSchedules(db: Database.Database, now = Date.now()) {
  const tx = db.transaction(() => {
    const stoppedCount = reconcileScheduleStopConditions(db, now);
    // Recover expired worker claims on discovery runs so crash/restart never stalls a trigger.
    const recoveredClaims = db.prepare(`
      UPDATE coordinator_autonomous_runs
      SET status = 'DUE', claim_worker_id = NULL, claim_expires_at_ms = NULL, updated_at_ms = ?
      WHERE status = 'CLAIMED' AND claim_expires_at_ms IS NOT NULL AND claim_expires_at_ms <= ?
    `).run(now, now).changes;

    const maintenanceActive = Boolean(effectiveSession(db));
    const triggeredRuns: DynamicRunRow[] = [];

    if (!maintenanceActive) {
      const dueSchedules = db.prepare(`
        SELECT * FROM coordinator_autonomous_schedules
        WHERE status = 'ACTIVE' AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
        ORDER BY next_run_at_ms ASC, schedule_id ASC
      `).all(now) as ScheduleRecord[];

      for (const schedule of dueSchedules) {
        const triggeredAtMs = schedule.next_run_at_ms!;
        if (schedule.stop_at_ms !== null && triggeredAtMs >= schedule.stop_at_ms) {
          continue;
        }
        const openRun = db
          .prepare("SELECT 1 FROM coordinator_autonomous_runs WHERE schedule_id = ? AND status IN ('DUE','CLAIMED') LIMIT 1")
          .get(schedule.schedule_id);
        const progress = getScheduleProgress(
          db,
          schedule.schedule_id,
          schedule.daily_cap,
          schedule.total_target_count,
          now,
        );
        const activeOrCompleted = progress.completed_count + progress.in_progress_count;
        const hasRemainingTarget =
          schedule.total_target_count === null || activeOrCompleted < schedule.total_target_count;

        if (!openRun && progress.today_admitted_count < schedule.daily_cap && hasRemainingTarget) {
          const runId = randomUUID();
          const businessDate = taipeiBusinessDate(now);
          db.prepare(`
            INSERT OR IGNORE INTO coordinator_autonomous_runs(
              run_id, schedule_id, business_date, scheduled_for_ms, target_count,
              admitted_count, status, claim_worker_id, claim_expires_at_ms,
              last_error_code, created_at_ms, updated_at_ms
            ) VALUES (?,?,?,?,?,0,'DUE',NULL,NULL,NULL,?,?)
          `).run(runId, schedule.schedule_id, businessDate, triggeredAtMs, schedule.per_run_count, now, now);
          const inserted = db
            .prepare("SELECT * FROM coordinator_autonomous_runs WHERE schedule_id = ? AND scheduled_for_ms = ?")
            .get(schedule.schedule_id, triggeredAtMs) as DynamicRunRow | undefined;
          if (inserted && inserted.run_id === runId) {
            triggeredRuns.push(inserted);
          }
        }

        const nextMs = computeNextRunMs(schedule, now, { afterTriggeredAtMs: triggeredAtMs });
        db.prepare(`
          UPDATE coordinator_autonomous_schedules
          SET last_run_at_ms = ?, next_run_at_ms = ?, updated_at_ms = ?
          WHERE schedule_id = ?
        `).run(now, nextMs, now, schedule.schedule_id);
      }
    }

    return {
      stopped_count: stoppedCount,
      recovered_claims: recoveredClaims,
      maintenance_paused: maintenanceActive,
      triggered_runs: triggeredRuns,
    };
  });
  return tx.immediate();
}

export function claimDueAutonomousRun(
  db: Database.Database,
  workerId: string,
  leaseMs = 120_000,
  now = Date.now(),
): {
  run: DynamicRunRow | null;
  schedule: DynamicScheduleView | null;
  admit_budget: number;
  maintenance_blocked: boolean;
} {
  if (!Number.isInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 600_000) {
    throw new Error("COORDINATOR_LEASE_RANGE_INVALID");
  }
  tickDynamicSchedules(db, now);
  if (effectiveSession(db)) {
    return { run: null, schedule: null, admit_budget: 0, maintenance_blocked: true };
  }

  const tx = db.transaction(() => {
    const due = db.prepare(`
      SELECT r.*
      FROM coordinator_autonomous_runs r
      JOIN coordinator_autonomous_schedules s ON s.schedule_id = r.schedule_id
      WHERE r.status = 'DUE' AND s.status = 'ACTIVE'
      ORDER BY r.scheduled_for_ms ASC, r.created_at_ms ASC
      LIMIT 1
    `).get() as DynamicRunRow | undefined;

    if (!due) {
      return { run: null, schedule: null, admit_budget: 0, maintenance_blocked: false };
    }

    const scheduleRow = readScheduleRecord(db, due.schedule_id)!;
    const progress = getScheduleProgress(
      db,
      scheduleRow.schedule_id,
      scheduleRow.daily_cap,
      scheduleRow.total_target_count,
      now,
    );
    const activeOrCompleted = progress.completed_count + progress.in_progress_count;
    const targetBudget =
      scheduleRow.total_target_count !== null
        ? Math.max(0, scheduleRow.total_target_count - activeOrCompleted)
        : due.target_count;
    const admitBudget = Math.min(due.target_count, progress.remaining_today_capacity, targetBudget);

    if (admitBudget < 1) {
      db.prepare(`
        UPDATE coordinator_autonomous_runs
        SET status = 'SKIPPED', last_error_code = 'CAPACITY_OR_TARGET_EXHAUSTED', updated_at_ms = ?
        WHERE run_id = ?
      `).run(now, due.run_id);
      return { run: null, schedule: null, admit_budget: 0, maintenance_blocked: false };
    }

    const expiresAt = now + leaseMs;
    const updated = db.prepare(`
      UPDATE coordinator_autonomous_runs
      SET status = 'CLAIMED', claim_worker_id = ?, claim_expires_at_ms = ?, updated_at_ms = ?
      WHERE run_id = ? AND status = 'DUE'
    `).run(workerId, expiresAt, now, due.run_id);
    if (updated.changes !== 1) {
      return { run: null, schedule: null, admit_budget: 0, maintenance_blocked: false };
    }

    const claimedRun = db.prepare("SELECT * FROM coordinator_autonomous_runs WHERE run_id = ?").get(due.run_id) as DynamicRunRow;
    return {
      run: claimedRun,
      schedule: toScheduleView(db, scheduleRow, now),
      admit_budget: admitBudget,
      maintenance_blocked: false,
    };
  });
  return tx.immediate();
}

export function admitAutonomousRunCandidates(
  db: Database.Database,
  runId: string,
  workerId: string,
  candidates: CandidateVideoInput[],
  createJobsFn: CreateJobsBridge,
  now = Date.now(),
) {
  if (!validId(runId)) throw new Error("AUTONOMOUS_RUN_ID_INVALID");
  if (effectiveSession(db)) throw new Error("MAINTENANCE_DRAINING");

  const tx = db.transaction(() => {
    reconcileScheduleStopConditions(db, now);
    const run = db.prepare("SELECT * FROM coordinator_autonomous_runs WHERE run_id = ?").get(runId) as DynamicRunRow | undefined;
    if (!run) throw new Error("AUTONOMOUS_RUN_NOT_FOUND");
    if (run.status === "ADMITTED" || run.status === "SKIPPED") {
      const scheduleRow = readScheduleRecord(db, run.schedule_id)!;
      const existingJobs = db.prepare(`
        SELECT j.job_id, j.job_key, j.title, j.stage, j.status
        FROM coordinator_autonomous_jobs aj
        JOIN coordinator_jobs j ON j.job_id = aj.job_id
        WHERE aj.run_id = ?
      `).all(runId) as Array<{ job_id: string; job_key: string; title: string; stage: string; status: string }>;
      return {
        run,
        schedule: toScheduleView(db, scheduleRow, now),
        admitted_jobs: existingJobs,
        skipped_duplicates: [] as string[],
        skipped_ineligible: [] as Array<{ video_id: string; reason: string }>,
      };
    }
    if (run.status !== "CLAIMED" || run.claim_worker_id !== workerId) {
      throw new Error("AUTONOMOUS_RUN_CLAIM_CONFLICT");
    }
    if (!run.claim_expires_at_ms || run.claim_expires_at_ms <= now) {
      throw new Error("AUTONOMOUS_RUN_LEASE_EXPIRED");
    }

    const scheduleRow = readScheduleRecord(db, run.schedule_id);
    if (!scheduleRow) throw new Error("SCHEDULER_NOT_FOUND");
    if (scheduleRow.status !== "ACTIVE") {
      db.prepare("UPDATE coordinator_autonomous_runs SET status = 'EXPIRED', last_error_code = ?, updated_at_ms = ? WHERE run_id = ?")
        .run(`SCHEDULE_${scheduleRow.status}`, now, runId);
      throw new Error(`SCHEDULER_${scheduleRow.status}`);
    }

    const progress = getScheduleProgress(db, scheduleRow.schedule_id, scheduleRow.daily_cap, scheduleRow.total_target_count, now);
    const activeOrCompleted = progress.completed_count + progress.in_progress_count;
    const targetBudget =
      scheduleRow.total_target_count !== null
        ? Math.max(0, scheduleRow.total_target_count - activeOrCompleted)
        : run.target_count;
    const admitBudget = Math.min(run.target_count, progress.remaining_today_capacity, targetBudget);

    const allowedChannelIds = new Set(JSON.parse(scheduleRow.allowed_channel_ids_json) as string[]);
    const productionChannels = productionYoutubeChannels(db, now);
    const todayRange = resolveYoutubeDateRange("today", undefined, undefined, now);
    const retentionDays = youtubeDiscoveryPolicy().retention_days;
    const seenInBatch = new Set<string>();
    const skippedDuplicates: string[] = [];
    const skippedIneligible: Array<{ video_id: string; reason: string }> = [];
    const itemsToCreate: Array<{
      job_key: string;
      title: string;
      priority: number;
      checkpoint: Record<string, unknown>;
    }> = [];

    for (const candidate of candidates) {
      if (itemsToCreate.length >= admitBudget) break;
      const videoId = bbcVideoId(candidate.video_id) ?? candidate.video_id;
      if (!VIDEO_ID_PATTERN.test(videoId) || seenInBatch.has(videoId)) {
        skippedIneligible.push({ video_id: candidate.video_id, reason: "INVALID_OR_DUPLICATE_IN_BATCH" });
        continue;
      }
      seenInBatch.add(videoId);

      if (!allowedChannelIds.has(candidate.source_channel_id)) {
        skippedIneligible.push({ video_id: videoId, reason: "CHANNEL_NOT_IN_SCHEDULE" });
        continue;
      }
      const channel = productionChannels.find((entry) => entry.enabled && entry.id === candidate.source_channel_id);
      if (!channel) {
        skippedIneligible.push({ video_id: videoId, reason: "CHANNEL_NOT_ENABLED" });
        continue;
      }

      const duplicate = db.prepare(`
        SELECT 1 FROM coordinator_jobs WHERE workflow_id = 'bbc-pipeline-v1' AND job_key IN (?, ?) LIMIT 1
      `).get(videoId, `bbc-${videoId}`);
      if (duplicate) {
        skippedDuplicates.push(videoId);
        continue;
      }

      const checkpoint: Record<string, unknown> = {
        source_url: candidate.source_url ?? `https://www.youtube.com/watch?v=${videoId}`,
        source_channel_id: channel.id,
        source_channel_name: candidate.source_channel_name ?? channel.name,
        published_at: candidate.published_at,
        ...(candidate.live_status ? { live_status: candidate.live_status } : {}),
        autonomous_schedule_id: scheduleRow.schedule_id,
        autonomous_run_id: runId,
        auto_publish_requested: Boolean(scheduleRow.auto_publish),
        discovery_mode: "today_only",
        admitted_by: "dynamic_scheduler",
      };
      if (!youtubeCandidateAllowed(channel, checkpoint, videoId, now, retentionDays, todayRange)) {
        skippedIneligible.push({ video_id: videoId, reason: "NOT_TODAY_OR_LIVE_RESTRICTED" });
        continue;
      }

      itemsToCreate.push({
        job_key: videoId,
        title: candidate.title.trim().slice(0, 500) || videoId,
        // Manual workflow jobs default to priority >= 0; keep autonomous jobs strictly below manual priority.
        priority: -10,
        checkpoint,
      });
    }

    const created = itemsToCreate.length ? createJobsFn(db, "bbc-pipeline-v1", itemsToCreate, now) : { jobs: [], newly_created_job_keys: [] };
    const businessDate = taipeiBusinessDate(now);
    const insertAutonomousJob = db.prepare(`
      INSERT OR IGNORE INTO coordinator_autonomous_jobs(job_id, schedule_id, run_id, business_date, created_at_ms)
      VALUES(?,?,?,?,?)
    `);
    const admittedJobs: Array<{ job_id: string; job_key: string; title: string; stage: string; status: string }> = [];
    for (const job of created.jobs) {
      if (!created.newly_created_job_keys.includes(job.job_key)) {
        skippedDuplicates.push(job.job_key);
        continue;
      }
      insertAutonomousJob.run(job.job_id, scheduleRow.schedule_id, runId, businessDate, now);
      admittedJobs.push({
        job_id: job.job_id,
        job_key: job.job_key,
        title: job.title,
        stage: job.stage,
        status: job.status,
      });
    }

    const finalRunStatus: DynamicRunStatus = admittedJobs.length > 0 ? "ADMITTED" : "SKIPPED";
    db.prepare(`
      UPDATE coordinator_autonomous_runs
      SET status = ?, admitted_count = ?, last_error_code = ?, updated_at_ms = ?
      WHERE run_id = ?
    `).run(
      finalRunStatus,
      admittedJobs.length,
      admittedJobs.length > 0 ? null : "NO_NEW_TODAY_ELIGIBLE_CANDIDATES",
      now,
      runId,
    );

    const updatedRun = db.prepare("SELECT * FROM coordinator_autonomous_runs WHERE run_id = ?").get(runId) as DynamicRunRow;
    const latestSchedule = readScheduleRecord(db, scheduleRow.schedule_id)!;
    return {
      run: updatedRun,
      schedule: toScheduleView(db, latestSchedule, now),
      admitted_jobs: admittedJobs,
      skipped_duplicates: skippedDuplicates,
      skipped_ineligible: skippedIneligible,
    };
  });

  return tx.immediate();
}
