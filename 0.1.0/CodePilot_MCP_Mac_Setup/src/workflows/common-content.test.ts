import assert from "node:assert/strict";
import test from "node:test";
import { selectAlignment } from "./common-content.js";
import { ExecutionRegistry, executionRecovery } from "../muse/execution.js";

const media = "a".repeat(64), summarySha = "b".repeat(64);
const summary = (segments: unknown[], duration_ms = 300000) => ({
  schema: "bbc-full-asr-summary-v3", media_sha256: media, duration_ms,
  decoded_coverage: "full", windows: [{ sha256: "c".repeat(64) }, { sha256: "d".repeat(64) }],
  segments,
});

test("alignment auto-resolves ASR window seam duplicate and trim", () => {
  // Window 2 starts 2s before the 120s boundary: it re-hears the seam
  // sentence and its next segment overlaps the previous window's tail.
  const aligned = selectAlignment(summary([
    { start_ms: 115000, end_ms: 119500, text: "The ocean is warming faster than before" },
    { start_ms: 118000, end_ms: 121000, text: "ocean is warming faster than before" },
    { start_ms: 119000, end_ms: 124000, text: "Scientists measured the change last year" },
    { start_ms: 124000, end_ms: 128000, text: "The data surprised everyone involved" },
  ]), media, summarySha);
  assert.equal(aligned.segments.length, 3);
  assert.deepEqual(aligned.segments.map(s => s.sourceIndex), [0, 2, 3]);
  assert.equal(aligned.segments[1]!.start_ms, 119500);
  assert.ok(aligned.segments.every((s, i) => i === 0 || s.start_ms >= aligned.segments[i - 1]!.end_ms));
  assert.deepEqual(aligned.seamAdjustments?.map(a => a.action), ["dropped_seam_duplicate", "trimmed_start"]);
});

test("alignment fails closed on ambiguous contained overlap", () => {
  assert.throws(() => selectAlignment(summary([
    { start_ms: 10000, end_ms: 20000, text: "A long sentence about ocean currents" },
    { start_ms: 12000, end_ms: 15000, text: "Completely different words here now" },
  ]), media, summarySha), /CONTENT_ASR_OVERLAP_REVIEW_REQUIRED/);
});

test("alignment explicit selection trims but never drops selected segments", () => {
  const aligned = selectAlignment(summary([
    { start_ms: 10000, end_ms: 14000, text: "First selected segment here" },
    { start_ms: 13000, end_ms: 17000, text: "Second selected segment here" },
    { start_ms: 17000, end_ms: 20000, text: "Third segment to omit here" },
  ]), media, summarySha, [0, 1], "omit outro");
  assert.equal(aligned.segments.length, 2);
  assert.equal(aligned.segments[1]!.start_ms, 14000);
});

test("alignment clamps end within 100ms tolerance to duration", () => {
  const aligned = selectAlignment(summary([
    { start_ms: 1000, end_ms: 300050, text: "Ends slightly past the media" },
  ]), media, summarySha);
  assert.equal(aligned.segments[0]!.end_ms, 300000);
  assert.equal(aligned.seamAdjustments?.[0]?.action, "clamped_end");
});

test("execution status exposes CONTENT error code and stage instead of masking", async () => {
  const registry = new ExecutionRegistry();
  registry.start("k1", "job1", {}, async () => { throw Error("CONTENT_ASR_OVERLAP_REVIEW_REQUIRED"); },
    { stage: "ALIGNMENT", job_key: "content:abc" });
  await new Promise(r => setTimeout(r, 20));
  const status = registry.status("k1") as Record<string, any>;
  assert.equal(status.state, "FAILED");
  assert.equal(status.error_code, "CONTENT_ASR_OVERLAP_REVIEW_REQUIRED");
  assert.equal(status.stage, "ALIGNMENT");
  assert.equal(status.recovery.next_action, "INSPECT_SEGMENTS_AND_SELECT");
  assert.equal(executionRecovery("CONTENT_JOB_NOT_CLAIMABLE_SLOT_OR_LEASE").next_action, "RELEASE_OR_CHANGE_SLOT");
});
