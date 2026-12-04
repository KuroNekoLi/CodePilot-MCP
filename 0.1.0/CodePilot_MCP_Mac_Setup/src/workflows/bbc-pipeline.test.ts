import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { after, before, test } from "node:test";
import { claimBbcJob, checkpointBbcJob, heartbeatBbcJob, listBbcJobs, recoverExpiredBbcJobs, upsertDiscoveredJob } from "./bbc-pipeline.js";

const scratch = await mkdtemp(join(tmpdir(), "bbc-pipeline-test-"));
const priorDataDir = process.env.CODEPILOT_DATA_DIR;
function claimNext(videoId: string, workerId: string) {
  const stage = listBbcJobs().find(job => job.video_id === videoId)?.current_stage;
  return claimBbcJob(videoId, workerId);
}
before(() => { process.env.CODEPILOT_DATA_DIR = join(scratch, "data"); });
after(async () => { if (priorDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = priorDataDir; await rm(scratch, { recursive: true, force: true }); });

test("BBC jobs are idempotent by Video ID and atomically leased", () => {
  const first = upsertDiscoveredJob({ video_id: "AbcDef12345", title: "BBC sample" });
  const again = upsertDiscoveredJob({ video_id: "AbcDef12345", title: "BBC updated title" });
  assert.equal(first.video_id, again.video_id);
  assert.equal(again.title, "BBC updated title");
  const claimed = claimBbcJob("AbcDef12345", "worker-a");
  assert.equal(claimed.stage_status, "RUNNING");
  assert.equal(claimed.worker_id, "worker-a");
  assert.throws(() => claimBbcJob("AbcDef12345", "worker-b"), /ALREADY_CLAIMED/);
});

test("stage checkpoints advance in order and require final quality gate", () => {
  upsertDiscoveredJob({ video_id: "ZyxWvu98765", title: "Checkpoint case" });
  claimBbcJob("ZyxWvu98765", "worker-checkpoint");
  assert.throws(() => checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DOWNLOAD", status: "PENDING" }), /OUT_OF_ORDER/);
  const next = checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DISCOVERY", status: "PENDING", checkpoint: { seen: true } });
  assert.equal(next.current_stage, "DOWNLOAD");
  assert.equal(next.stage_status, "PENDING");
  const downloadClaim = claimBbcJob("ZyxWvu98765", "worker-checkpoint");
  assert.equal(downloadClaim.current_stage, "DOWNLOAD");
  assert.equal(downloadClaim.stage_status, "RUNNING");
  assert.throws(() => checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DOWNLOAD", status: "COMPLETED" }), /ONLY_FINAL_STAGE/);
  const jobs = listBbcJobs();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => JSON.parse(job.checkpoint_json)));
});

test("worker heartbeat extends only its own live lease and expired work is recoverable", () => {
  upsertDiscoveredJob({ video_id: "LeaseJob1234", title: "Lease recovery case" });
  claimBbcJob("LeaseJob1234", "worker-lease", 30);
  const beat = heartbeatBbcJob("LeaseJob1234", "worker-lease", 60);
  assert.equal(beat.stage_status, "RUNNING");
  assert.throws(() => heartbeatBbcJob("LeaseJob1234", "worker-other"), /LEASE_LOST/);
  const db = new Database(join(scratch, "data", "bbc-pipeline.sqlite3"));
  db.prepare("UPDATE bbc_pipeline_jobs SET lease_until=? WHERE video_id=?").run("2000-01-01T00:00:00.000Z", "LeaseJob1234");
  db.close();
  assert.equal(recoverExpiredBbcJobs(), 1);
  const recovered = listBbcJobs().find(job => job.video_id === "LeaseJob1234");
  assert.equal(recovered?.stage_status, "RETRYABLE");
  assert.equal(recovered?.current_stage, "DISCOVERY");
  assert.equal(recovered?.retry_count, 1);
});

test("concurrent workers cannot both claim one Video ID", async () => {
  upsertDiscoveredJob({ video_id: "RaceCheck123", title: "Concurrent claim case" });
  const claims = await Promise.allSettled([
    Promise.resolve().then(() => claimBbcJob("RaceCheck123", "worker-race-a")),
    Promise.resolve().then(() => claimBbcJob("RaceCheck123", "worker-race-b")),
  ]);
  assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(claims.filter(result => result.status === "rejected").length, 1);
});

test("artifact hash fields reject malformed values", () => {
  upsertDiscoveredJob({ video_id: "HashCheck123", title: "Hash case" });
  claimBbcJob("HashCheck123", "worker-hash");
  assert.throws(() => checkpointBbcJob({ video_id: "HashCheck123", worker_id: "worker-hash", stage: "DISCOVERY", status: "PENDING", patch: { media_hash: "not-a-hash" } }), /ARTIFACT_HASH_INVALID/);
});

test("final completion cannot bypass reviewed quality acceptance", () => {
  upsertDiscoveredJob({ video_id: "FinalGate123", title: "Gate case" });
  claimBbcJob("FinalGate123", "worker-gate");
  for (const stage of ["DISCOVERY", "DOWNLOAD", "CLASSIFICATION", "TRANSCRIPTION", "SUBTITLE_GENERATION", "SUBTITLE_REVIEW", "LEARNING_CONTENT_GENERATION", "CONTENT_VALIDATION", "LOCAL_PUBLICATION", "FIREBASE_SYNCHRONIZATION"] as const) {
    checkpointBbcJob({ video_id: "FinalGate123", worker_id: "worker-gate", stage, status: "PENDING" });
    claimNext("FinalGate123", "worker-gate");
  }
  assert.throws(() => checkpointBbcJob({ video_id: "FinalGate123", worker_id: "worker-gate", stage: "FINAL_VERIFICATION", status: "COMPLETED" }), /FINAL_GATE_NOT_PASSED/);
  assert.throws(() => checkpointBbcJob({ video_id: "FinalGate123", worker_id: "worker-gate", stage: "FINAL_VERIFICATION", status: "COMPLETED", patch: { quality_review_status: "PASSED" } }), /FIREBASE_VERIFICATION_REQUIRED/);
  const completed = checkpointBbcJob({ video_id: "FinalGate123", worker_id: "worker-gate", stage: "FINAL_VERIFICATION", status: "COMPLETED", patch: {
    quality_review_status: "PASSED", firebase_sync_status: "VERIFIED",
    media_path: "/validated/media.m4a", subtitle_path: "/validated/source.srt", learning_content_path: "/validated/source.learning.json",
    media_hash: "a".repeat(64), subtitle_hash: "b".repeat(64), learning_content_hash: "c".repeat(64),
  }, checkpoint: { quality_gate: {
    media_decoded: true, subtitle_reviewed: true, learning_reviewed: true, content_validation: true,
    local_publication: true, firebase_objects_readback: true, firebase_index_readback: true, receipt_sha256: "d".repeat(64),
  } } });
  assert.equal(completed.stage_status, "COMPLETED");
  assert.ok(completed.completed_at);
});

test("changed subtitle hash invalidates downstream learning content", () => {
  upsertDiscoveredJob({ video_id: "Invalidate123", title: "Subtitle dependency case" });
  claimBbcJob("Invalidate123", "worker-invalidate");
  for (const stage of ["DISCOVERY", "DOWNLOAD", "CLASSIFICATION", "TRANSCRIPTION", "SUBTITLE_GENERATION"] as const) {
    checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage, status: "PENDING" });
    claimNext("Invalidate123", "worker-invalidate");
  }
  checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "SUBTITLE_REVIEW", status: "PENDING", patch: { subtitle_hash: "a".repeat(64) } });
  claimNext("Invalidate123", "worker-invalidate");
  checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "LEARNING_CONTENT_GENERATION", status: "PENDING", patch: { learning_content_hash: "b".repeat(64) } });
  claimNext("Invalidate123", "worker-invalidate");
  const invalidated = checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "CONTENT_VALIDATION", status: "PENDING", patch: {
    subtitle_hash: "c".repeat(64), learning_content_path: "/stale/source.learning.json", firebase_sync_status: "VERIFIED",
  } });
  assert.equal(invalidated.current_stage, "SUBTITLE_REVIEW");
  assert.equal(invalidated.stage_status, "STALE");
  assert.equal(invalidated.learning_content_hash, null);
  assert.equal(invalidated.learning_content_path, null);
  assert.equal(invalidated.firebase_sync_status, null);
  assert.equal(invalidated.quality_review_status, null);
  assert.equal("quality_gate" in JSON.parse(invalidated.checkpoint_json), false);
});
