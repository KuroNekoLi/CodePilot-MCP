import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { createOriginalJob } from "./original-ingest.js";
import { idempotent, issueWorker, openCoordinatorDatabase, registerArtifact, registerWorkflow, type WorkerIdentity } from "./store.js";

const NOW = 1_800_000_000_000;
const SCRIPT_SHA = "a".repeat(64);
const MEDIA_SHA = "b".repeat(64);

function worker(id: string, capabilities: string[] = ["bbc.pipeline"]): WorkerIdentity {
  return { worker_id: id, device_id: `device-${id}`, runtime_id: "codepilot", session_id: "session-1", instance_id: `instance-${id}`, platform: "linux", capabilities };
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "original-ingest-test-"));
  const db = openCoordinatorDatabase(join(root, "db", "coordinator.sqlite3"));
  registerWorkflow(db, BBC_COORDINATOR_WORKFLOW, NOW);
  issueWorker(db, worker("muse"), NOW);
  return { root, db, close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}
function input(overrides: Record<string, unknown> = {}) {
  return {
    agent_slot: 1,
    title: "美國年輕人為什麼放下手機、開始打麻將？",
    level: "B1-B2",
    category_hint: "英文學習/生活會話",
    script_sha256: SCRIPT_SHA,
    media_sha256: MEDIA_SHA,
    media_size_bytes: 1_971_428,
    media_duration_ms: 121_880,
    rights: {
      script: "original",
      voice: "tts",
      tts_provider: "example-tts",
      voice_license: "commercial-distribution-terms-v1",
      source_inspiration_url: "https://www.aljazeera.com/features/longform/2026/12/19/mahjong-revival-why-young-americans-are-trading-phones-for-tiles",
    },
    ...overrides,
  };
}
const muse = { worker_id: "muse", capabilities: ["bbc.pipeline"] };

test("original create lands at CLASSIFICATION with creator lease and checkpoint provenance", () => {
  const f = fixture(); try {
    const result = createOriginalJob(f.db, muse, input(), NOW);
    assert.equal(result.created, true);
    assert.equal(result.deduped, false);
    assert.equal(result.material_id, `orig_${SCRIPT_SHA.slice(0, 16)}`);
    assert.equal(result.job.stage, "CLASSIFICATION");
    assert.equal(result.job.status, "RUNNING");
    assert.equal(result.job.lease_owner, "muse");
    assert.ok(result.job.fencing_token > 0);
    assert.ok(result.job.lease_until_ms !== null && result.job.lease_until_ms > NOW);
    assert.equal(result.job.job_key, `orig-${SCRIPT_SHA}`);
    const cp = result.job.checkpoint as { source_type?: string; quality_pipeline_version?: number; original?: Record<string, unknown> };
    assert.equal(cp.source_type, "original");
    assert.equal(cp.quality_pipeline_version, 3);
    assert.deepEqual(cp.original?.skipped_stages, ["DISCOVERY", "DOWNLOAD", "TRANSCRIPTION"]);
    assert.equal(cp.original?.script_sha256, SCRIPT_SHA);
    // Artifact types register through the existing flow under the creator lease.
    const lease = { worker_id: "muse", fencing_token: result.job.fencing_token };
    const script = registerArtifact(f.db, result.job.job_id, lease,
      { sha256: SCRIPT_SHA, size_bytes: 4096, artifact_type: "original_script", storage_key: `${SCRIPT_SHA.slice(0, 2)}/${SCRIPT_SHA}` }, NOW + 1);
    assert.equal(script.created, true);
    const media = registerArtifact(f.db, result.job.job_id, lease,
      { sha256: MEDIA_SHA, size_bytes: 1_971_428, artifact_type: "original_media", storage_key: `${MEDIA_SHA.slice(0, 2)}/${MEDIA_SHA}` }, NOW + 2);
    assert.equal(media.created, true);
  } finally { f.close(); }
});

test("rights are fail-closed: unconfirmed voice license and non-original script are rejected", () => {
  const f = fixture(); try {
    // The mahjong acceptance case as-is: voice license unconfirmed -> rejected.
    assert.throws(() => createOriginalJob(f.db, muse, input({
      rights: { script: "original", voice: "tts_preview_only", voice_license: "unconfirmed_for_publication" },
    }), NOW), /ORIGINAL_RIGHTS_UNDECLARED/);
    assert.throws(() => createOriginalJob(f.db, muse, input({
      rights: { script: "third_party", voice: "tts", tts_provider: "x", voice_license: "terms" },
    }), NOW), /ORIGINAL_RIGHTS_UNDECLARED/);
    assert.throws(() => createOriginalJob(f.db, muse, input({
      rights: { script: "original", voice: "tts", voice_license: "terms" },
    }), NOW), /ORIGINAL_RIGHTS_UNDECLARED/);
    const count = f.db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get() as { n: number };
    assert.equal(count.n, 0);
  } finally { f.close(); }
});

test("invalid SHA, over-long title and over-limit duration are rejected", () => {
  const f = fixture(); try {
    assert.throws(() => createOriginalJob(f.db, muse, input({ script_sha256: "not-a-hash" }), NOW), /ORIGINAL_SHA256_INVALID/);
    assert.throws(() => createOriginalJob(f.db, muse, input({ media_sha256: "Z".repeat(64) }), NOW), /ORIGINAL_SHA256_INVALID/);
    assert.throws(() => createOriginalJob(f.db, muse, input({ title: "題".repeat(81) }), NOW), /TITLE_TOO_LONG_FOR_ELP_INDEX/);
    assert.throws(() => createOriginalJob(f.db, muse, input({ media_duration_ms: 600_001 }), NOW), /ORIGINAL_DURATION_LIMIT_EXCEEDED/);
  } finally { f.close(); }
});

test("same script_sha256 dedupes to the existing job without stealing its lease", () => {
  const f = fixture(); try {
    issueWorker(f.db, worker("other"), NOW);
    const first = createOriginalJob(f.db, muse, input(), NOW);
    const second = createOriginalJob(f.db, { worker_id: "other", capabilities: ["bbc.pipeline"] }, input(), NOW + 1000);
    assert.equal(second.created, false);
    assert.equal(second.deduped, true);
    assert.equal(second.job.job_id, first.job.job_id);
    assert.equal(second.job.lease_owner, "muse");
    const count = f.db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get() as { n: number };
    assert.equal(count.n, 1);
  } finally { f.close(); }
});

test("request_id idempotency returns the same result and conflicts on a different payload", () => {
  const f = fixture(); try {
    const run = (payload: unknown) => idempotent(f.db, "original-create-test", "req-1", payload, NOW,
      () => createOriginalJob(f.db, muse, payload, NOW));
    const first = run(input());
    const replay = run(input());
    assert.equal(replay.job.job_id, first.job.job_id);
    assert.equal(replay.job.fencing_token, first.job.fencing_token);
    assert.throws(() => run(input({ title: "另一篇" })), /COORDINATOR_IDEMPOTENCY_CONFLICT/);
  } finally { f.close(); }
});

test("worker without bbc.pipeline access cannot create original jobs", () => {
  const f = fixture(); try {
    assert.throws(() => createOriginalJob(f.db, { worker_id: "muse", capabilities: ["workflow.other"] }, input(), NOW),
      /COORDINATOR_WORKFLOW_FORBIDDEN/);
  } finally { f.close(); }
});
