import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { approveProjectRegistration, requestProjectRegistration } from "../dist/workspace/registry.js";
import { proposeMemory, reviewMemory } from "../dist/memory/decisions.js";
import { validateMemories } from "../dist/memory/evidence/freshness.js";
import { getDatabasePath, openDatabase } from "../dist/memory/tasks.js";

const scratch = await realpath(await mkdtemp(join(tmpdir(), "memory-evidence-bench-")));
const previousData = process.env.CODEPILOT_DATA_DIR;
process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
const project = join(scratch, "fixture");
const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
const fixtureFiles = Array.from({ length: 8 }, (_, index) => ({ path: `artifact-${index}.txt`, prior: `synthetic original ${index}\n`, changed: `synthetic changed ${index}\n` }));
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];
try {
  if (getDatabasePath() !== join(scratch, "data", "memory.sqlite3")) throw new Error("Benchmark isolation failed.");
  await mkdir(project);
  git("init", "--quiet", "-b", "main");
  for (const file of fixtureFiles) await writeFile(join(project, file.path), file.prior);
  git("add", ".");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--quiet","-m","baseline");
  const { project_id } = await approveProjectRegistration((await requestProjectRegistration(project)).request_id);
  const ids = [];
  for (const [index, file] of fixtureFiles.entries()) {
    const candidate = await proposeMemory({ project_id, category: "api_fact", title: `Fixture artifact ${index}`,
      body: "Public synthetic observation.", source_kind: "file", source_ref: "fixture", confidence: 1, sensitivity: "internal", scope: "project",
      evidence: [{ path: file.path }] });
    await reviewMemory(candidate.memory_id,"approve");
    ids.push(candidate.memory_id);
  }
  const unknown = await proposeMemory({ project_id, category: "api_fact", title: "Unsupported proof", body: "Public synthetic observation.",
    source_kind: "task", source_ref: "fixture", confidence: 1, sensitivity: "internal", scope: "project", evidence: [] });
  await reviewMemory(unknown.memory_id, "approve");
  const expectedUnknown = (await validateMemories(project_id, [unknown.memory_id])).results[0].verification_status;
  const coldStart = performance.now();
  const before = await validateMemories(project_id, ids);
  const firstMs = performance.now() - coldStart;
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--quiet","--allow-empty","-m","unrelated");
  const unrelated = await validateMemories(project_id, ids);
  const warm = [];
  for (let i = 0; i < 30; i++) {
    const started = performance.now();
    await validateMemories(project_id, ids);
    warm.push(performance.now() - started);
  }
  for (const file of fixtureFiles) await writeFile(join(project, file.path), file.changed);
  const dirty = await validateMemories(project_id, ids);
  const db = openDatabase();
  let sqlite, foreignKeys;
  try {
    sqlite = db.prepare("SELECT sqlite_version() AS v").get().v;
    foreignKeys = db.pragma("foreign_key_check").length;
  } finally { db.close(); }
  const report = {
    run_id: `memory-evidence-${new Date().toISOString()}`,
    git_sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    build: { node: process.version, sqlite, all_local: true, cpu: cpus()[0]?.model, arch: arch(), platform: platform() },
    corpus: { count: fixtureFiles.length + 1, sha256: createHash("sha256").update(JSON.stringify(fixtureFiles)).digest("hex") },
    results: {
      initial_verified: before.results.filter((result) => result.usable_as_current_fact).length,
      total_expected_verified: fixtureFiles.length,
      unrelated_commit_false_stale: unrelated.results.filter((result) => !result.usable_as_current_fact).length,
      known_dirty_change_detected: dirty.results.filter((result) => result.verification_status === "needs_review"
        && result.verification_evidence.some((item) => item.result === "changed")).length,
      dirty_false_verified: dirty.results.filter((result) => result.usable_as_current_fact).length,
      missing_evidence_status: expectedUnknown,
      foreign_key_violations: foreignKeys,
    },
    latency_ms: { layer: "freshness service, including approved project and Git identity", first_batch: firstMs,
      batch_size: ids.length, warm_samples: warm.length, warm_p50: percentile(warm, .5), warm_p95: percentile(warm, .95) },
    notes: ["Synthetic local temp Git repository and SQLite only.", "Real project evidence coverage not evaluated."],
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (report.results.known_dirty_change_detected !== fixtureFiles.length || report.results.dirty_false_verified ||
      report.results.unrelated_commit_false_stale || expectedUnknown !== "unknown" || foreignKeys) process.exitCode = 1;
} finally {
  if (previousData === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = previousData;
  await rm(scratch, { recursive: true, force: true });
}
