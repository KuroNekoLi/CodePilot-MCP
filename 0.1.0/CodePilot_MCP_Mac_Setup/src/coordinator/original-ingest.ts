import { z } from "zod";
import type Database from "better-sqlite3";
import { BBC_WORKFLOW_ID, claimNextJob, createJobs, getJob, hasBbcWorkflowAccess, type CoordinatorJob } from "./store.js";
import { BBC_PUBLICATION_MAX_TITLE_LENGTH } from "../workflows/bbc-publication-limits.js";
import { taipeiBusinessDate } from "./schedule-policy.js";

/**
 * Original-material ingest (yt_original_create).
 *
 * Creates a first-class job in the existing bbc-pipeline-v1 workflow so every
 * downstream quality gate (classification, subtitle generation/review, learning,
 * content/native validation, local publication, Firebase sync) is reused
 * unchanged. DISCOVERY/DOWNLOAD/TRANSCRIPTION are skipped: the media is
 * caller-supplied TTS/recorded audio and the transcript is the original script.
 * The job lands at CLASSIFICATION with a lease held by the creating worker.
 *
 * Capability: reuses bbc.pipeline (hasBbcWorkflowAccess) for v1, because the
 * downstream stages already require it; a dedicated original.pipeline grant can
 * be split out later without changing the job shape.
 *
 * Artifact types (register via the existing artifact transfer/register flow
 * after creation): original_script (script JSON, sha = script_sha256),
 * original_media (audio, sha = media_sha256), original_transcript (candidate
 * transcript derived from script EN turns; translation-review
 * hashes.transcript binds this candidate SHA on the original path).
 */
export const ORIGINAL_ARTIFACT_TYPES = ["original_script", "original_media", "original_transcript"] as const;
export const ORIGINAL_MAX_DURATION_MS = 600_000;
export const ORIGINAL_MAX_MEDIA_BYTES = 256 * 1024 * 1024;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const short = z.string().trim().min(1).max(500);

export const originalCreateSchema = z.object({
  agent_slot: z.number().int().min(1).max(5),
  lease_ms: z.number().int().min(30_000).max(3_600_000).optional(),
  title: short,
  level: z.string().trim().min(1).max(20),
  category_hint: short.optional(),
  script_sha256: hash,
  media_sha256: hash,
  media_size_bytes: z.number().int().positive().max(ORIGINAL_MAX_MEDIA_BYTES),
  media_duration_ms: z.number().int().positive().max(ORIGINAL_MAX_DURATION_MS),
  rights: z.object({
    script: z.string().trim().min(1).max(100),
    voice: z.string().trim().min(1).max(100),
    tts_provider: short.optional(),
    voice_license: short.optional(),
    source_inspiration_url: z.url().refine(u => new URL(u).protocol === "https:").optional(),
  }).strict(),
}).strict();
export type OriginalCreateInput = z.infer<typeof originalCreateSchema>;

export type OriginalCreateResult = {
  job: CoordinatorJob;
  created: boolean;
  deduped: boolean;
  material_id: string;
};

const UNCONFIRMED_LICENSE = /unconfirmed|unknown|pending|none/i;

export function createOriginalJob(
  db: Database.Database,
  worker: { worker_id: string; capabilities: string[] },
  rawInput: unknown,
  now = Date.now(),
): OriginalCreateResult {
  const parsed = originalCreateSchema.safeParse(rawInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    if (path.endsWith("sha256")) throw new Error("ORIGINAL_SHA256_INVALID");
    if (path === "media_duration_ms") throw new Error("ORIGINAL_DURATION_LIMIT_EXCEEDED");
    if (path === "media_size_bytes") throw new Error("ORIGINAL_MEDIA_SIZE_LIMIT_EXCEEDED");
    throw new Error("ORIGINAL_INPUT_INVALID");
  }
  const input = parsed.data;
  if ([...input.title].length > BBC_PUBLICATION_MAX_TITLE_LENGTH) throw new Error("TITLE_TOO_LONG_FOR_ELP_INDEX");
  if (!hasBbcWorkflowAccess(worker.capabilities)) throw new Error("COORDINATOR_WORKFLOW_FORBIDDEN");

  // Rights are fail-closed: undeclared or unconfirmed rights never create a job.
  const rights = input.rights;
  if (rights.script !== "original") throw new Error("ORIGINAL_RIGHTS_UNDECLARED");
  if (!["tts", "recorded"].includes(rights.voice)) throw new Error("ORIGINAL_RIGHTS_UNDECLARED");
  if (!rights.voice_license || UNCONFIRMED_LICENSE.test(rights.voice_license)) throw new Error("ORIGINAL_RIGHTS_UNDECLARED");
  if (rights.voice === "tts" && !rights.tts_provider) throw new Error("ORIGINAL_RIGHTS_UNDECLARED");

  const jobKey = `orig-${input.script_sha256}`;
  const materialId = `orig_${input.script_sha256.slice(0, 16)}`;
  const checkpoint: Record<string, unknown> = {
    source_type: "original",
    quality_pipeline_version: 3,
    // Downstream V3 gates bind these exact fields; the transcript source is
    // the original script (translation-review hashes.transcript = script SHA).
    v3_transcript_path: "ORIGINAL",
    hashes: { media: input.media_sha256, subtitle: null, learning_content: null },
    v3_preflight: { status: "DECLARED", media_sha256: input.media_sha256, duration_ms: input.media_duration_ms },
    original: {
      material_id: materialId,
      level: input.level,
      ...(input.category_hint ? { category_hint: input.category_hint } : {}),
      script_sha256: input.script_sha256,
      media_sha256: input.media_sha256,
      media_size_bytes: input.media_size_bytes,
      media_duration_ms: input.media_duration_ms,
      rights,
      skipped_stages: ["DISCOVERY", "DOWNLOAD", "TRANSCRIPTION"],
      skip_reason: "original material: caller-supplied script and TTS/recorded media replace discovery, download and ASR",
      business_date: taipeiBusinessDate(now),
      created_by_worker_id: worker.worker_id,
    },
  };

  const { jobs, newly_created_job_keys } = createJobs(db, BBC_WORKFLOW_ID, [
    { job_key: jobKey, title: input.title, stage: "CLASSIFICATION", checkpoint },
  ], now, undefined, false, undefined, worker.worker_id);
  const created = newly_created_job_keys.includes(jobKey);
  let job = jobs[0]!;
  if (!created) {
    // Backfill downstream V3 fields for jobs created before they existed, so
    // a deduped create can resume the same job instead of stranding it.
    const cp = job.checkpoint as Record<string, unknown>;
    const hashes = (cp.hashes ?? {}) as Record<string, unknown>;
    if (cp.v3_transcript_path !== "ORIGINAL" || hashes.media !== input.media_sha256 || !cp.v3_preflight) {
      const merged = {
        ...cp,
        v3_transcript_path: "ORIGINAL",
        hashes: { subtitle: null, learning_content: null, ...hashes, media: input.media_sha256 },
        v3_preflight: cp.v3_preflight ?? { status: "DECLARED", media_sha256: input.media_sha256, duration_ms: input.media_duration_ms },
      };
      db.prepare("UPDATE coordinator_jobs SET checkpoint_json=?,updated_at_ms=? WHERE job_id=? AND status<>'RUNNING'")
        .run(JSON.stringify(merged), now, job.job_id);
      job = getJob(db, job.job_id) ?? job;
    }
  }
  // Claim a lease for the creator when the job is claimable; a deduped job
  // already running under another worker is returned as-is (no lease theft).
  if (job.status === "PENDING" || job.status === "RETRYABLE") {
    const claimed = claimNextJob(db, worker.worker_id, BBC_WORKFLOW_ID, input.lease_ms ?? 3_600_000, now, jobKey, input.agent_slot);
    if (claimed) job = claimed;
  } else if (job.lease_owner === worker.worker_id) {
    job = getJob(db, job.job_id) ?? job;
  }
  return { job, created, deduped: !created, material_id: materialId };
}
