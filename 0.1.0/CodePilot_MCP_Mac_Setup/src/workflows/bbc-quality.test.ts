import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { assertBbcLibraryPath, validateBbcSrt } from "./bbc-quality.js";

test("bilingual SRT gate accepts sequential aligned cues and reports full structural coverage", () => {
  const srt = "\uFEFF1\r\n00:00:00,000 --> 00:00:02,000\r\nThe city council voted today.\r\n市議會今天表決。\r\n\r\n2\r\n00:00:02,100 --> 00:00:05,000\r\nThe measure takes effect next month.\r\n這項措施將於下個月生效。\r\n";
  const result = validateBbcSrt(srt, 5_000);
  assert.equal(result.ok, true);
  assert.equal(result.cue_count, 2);
  assert.deepEqual(result.errors, []);
});

test("SRT gate rejects sequence, timestamp, overlap, translation and duration failures", () => {
  const srt = "2\n00:00:00,000 --> 00:00:03,000\nThe first line.\n第一句。\n\n2\n00:00:02,000 --> 00:00:06,000\nSecond line.\n第二句。";
  const result = validateBbcSrt(srt, 4_500);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("SRT_INDEX_NOT_CONTIGUOUS:1"));
  assert.ok(result.errors.includes("SRT_OVERLAP_EXCESSIVE:2"));
  assert.ok(result.errors.includes("SRT_EXCEEDS_MEDIA_DURATION:2"));
  const missingChinese = validateBbcSrt("1\n00:00:00,000 --> 00:00:01,000\nEnglish only.", 1_000);
  assert.ok(missingChinese.errors.includes("SRT_CHINESE_TRANSLATION_MISSING:1"));
});

test("explicitly reviewed non-English cue IDs allow source-language-only transcript text", () => {
  const srt = "1\n00:00:00,000 --> 00:00:02,000\nЗдравствуйте.\n您好。";
  assert.ok(validateBbcSrt(srt, 2_000).errors.includes("SRT_ENGLISH_SOURCE_MISSING:1"));
  assert.equal(validateBbcSrt(srt, 2_000, [1]).ok, true);
});

test("artifact validation accepts an explicit isolated library root without Mac environment configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbc-artifact-root-")), outsideRoot = await mkdtemp(join(tmpdir(), "bbc-artifact-outside-"));
  try {
    const file = join(root, "[video].m4a");
    const outside = join(outsideRoot,"outside.m4a");
    await writeFile(file, "fixture");
    await writeFile(outside,"fixture");
    assert.equal(assertBbcLibraryPath(file, root), await realpath(file));
    assert.throws(() => assertBbcLibraryPath(outside, root), /BBC_LIBRARY_PATH_REQUIRED/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outsideRoot,{recursive:true,force:true}); }
});
