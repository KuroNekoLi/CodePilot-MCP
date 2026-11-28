import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { approveProjectRegistration, requestProjectRegistration } from "../dist/workspace/registry.js";
import { buildMemoryContext } from "../dist/memory/context/builder.js";
import { estimateContextTokens } from "../dist/memory/context/budget.js";
import { listApprovedMemories, proposeMemory, reviewMemory } from "../dist/memory/decisions.js";
import { beginTask, getDatabasePath, openDatabase, updateTask } from "../dist/memory/tasks.js";

const scratch = await realpath(await mkdtemp(join(tmpdir(), "memory-context-bench-")));
const root = join(scratch, "project");
const settings = ["CODEPILOT_DATA_DIR", "CODEPILOT_MEMORY_LEXICAL_V2", "CODEPILOT_MEMORY_FRESHNESS_V2"];
const previous = Object.fromEntries(settings.map((setting) => [setting, process.env[setting]]));
process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
process.env.CODEPILOT_MEMORY_LEXICAL_V2 = "1";
process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = "1";
const items = [
  ["WAREHOUSE_721", "Warehouse snapshot"],
  ["COURIER_611", "Courier dispatch"],
  ["LEDGER_304", "Ledger reconciliation"],
  ["ARCHIVE_182", "Retention clock"],
  ["SCHEDULE_927", "Scheduler window"],
  ["ROUTING_492", "Route selection"],
  ["FORM_735", "Form restoration"],
  ["PACKET_830", "Packet checkpoint"],
  ["BILLING_468", "Invoice verification"],
  ["CACHE_537", "Cache state"],
];
const percentile = (values, p) => [...values].sort((a,b) => a-b)[Math.ceil(values.length*p)-1];
try {
  if (getDatabasePath() !== join(scratch, "data", "memory.sqlite3")) throw new Error("Benchmark isolation failed.");
  await mkdir(root);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore", windowsHide: true });
  git("init", "--quiet", "-b", "main");
  await writeFile(join(root, "evidence.txt"), "Synthetic benchmark evidence.\n");
  git("add", "evidence.txt");
  git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","--quiet","-m","fixture");
  const { project_id } = await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
  const make = async (title, body, evidence = [{ path: "evidence.txt" }], extra = {}) => {
    const proposed = await proposeMemory({ project_id, category: "api_fact", title, body, source_kind: "file", source_ref: "fixture",
      confidence: 1, sensitivity: "internal", scope: "project", evidence, ...extra });
    await reviewMemory(proposed.memory_id,"approve");
    return proposed.memory_id;
  };
  const labeled = [];
  for (const [symbol, topic] of items) labeled.push({ symbol, topic, id: await make(topic + " " + symbol, `Verified fixture for ${topic}.`) });
  const constraint = await make("Preserve primary checkpoint", "Use the stored checkpoint state.", [], { category: "constraint", source_kind: "user" });
  for (let i = 0; i < 7; i++) await make("Unrelated recent fixture " + i, "Recent administrative note.");
  const stale = await make("PACKET_830 obsolete", "Stale checkpoint.");
  await reviewMemory(stale, "deprecate");
  const unverified = await make("PACKET_830 unverified", "Unverified draft facts.", []);
  for (const query of labeled) {
    const task = await beginTask(project_id, `Inspect ${query.symbol}`, "inspect");
    query.task = task.task_id;
    query.next = `Read source for ${query.symbol}.`;
    await updateTask(project_id, task.task_id, "IN_PROGRESS", "Benchmark checkpoint.", query.next);
  }
  const warm = [], cases = [];
  let first = null;
  for (let round = 0; round < 4; round++) {
    for (const query of labeled) {
      const begin = performance.now();
      const context = await buildMemoryContext({ project_id, task_id: query.task });
      const duration = performance.now() - begin;
      if (round > 0) { warm.push(duration); continue; }
      first ??= duration;
      const baseline = await listApprovedMemories(project_id, 5);
      const facts = context.sections.relevant_knowledge;
      const relevant = facts.find(({ memory_id }) => memory_id === query.id);
      const citation = relevant && context.sections.evidence.some(({ evidence_id, path }) =>
        relevant.evidence_ids.includes(evidence_id) && path === "evidence.txt");
      cases.push({ query: query.symbol,
        recent_five_recall: Number(baseline.some(({ memory_id }) => memory_id === query.id)),
        task_aware_recall: Number(Boolean(relevant)),
        constraints_preserved: context.sections.constraints.some(({ memory_id }) => memory_id === constraint),
        citation_correct: Boolean(citation),
        next_action_preserved: context.sections.task_history?.next_action === query.next,
        stale_or_unknown_fact: facts.filter(({ memory_id }) => memory_id === stale || memory_id === unverified).length,
        duplicates: facts.length - new Set(facts.map(({ memory_id }) => memory_id)).size,
        tokens: context.estimated_tokens,
        serialized_measurement_correct: context.estimated_tokens === estimateContextTokens({ ok: true, project_id, data: context }),
        truncated: context.truncated, degraded: Boolean(context.degraded_reason),
      });
    }
  }
  const db = openDatabase();
  let sqlite;
  try { sqlite = db.prepare("SELECT sqlite_version() AS version").get().version; }
  finally { db.close(); }
  const average = (field) => cases.reduce((sum, row) => sum + Number(row[field]), 0) / cases.length;
  const metrics = {
    recent_five_recall_at_5: average("recent_five_recall"),
    task_aware_recall_at_5: average("task_aware_recall"),
    constraint_preservation: average("constraints_preserved"),
    citation_correctness: average("citation_correct"),
    next_action_fidelity: average("next_action_preserved"),
    stale_or_unknown_as_fact: cases.reduce((sum, row) => sum + row.stale_or_unknown_fact, 0),
    duplicate_rate: average("duplicates"),
    max_estimated_tokens: Math.max(...cases.map(({ tokens }) => tokens)),
    serialized_measurement: average("serialized_measurement_correct"),
    truncated_rate: average("truncated"),
    degraded_rate: average("degraded"),
  };
  process.stdout.write(JSON.stringify({
    run_id: `memory-context-${new Date().toISOString()}`,
    git_sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    build: { node: process.version, sqlite, cpu: cpus()[0]?.model, platform: platform(), arch: arch() },
    fixture: { query_count: cases.length, memory_count: 20, sha256: createHash("sha256").update(JSON.stringify(items)).digest("hex") },
    flags: { lexical: true, freshness: true, semantic: false },
    metrics, latency_ms: { first, warm_p50: percentile(warm,.5), warm_p95: percentile(warm,.95), warm_samples: warm.length }, cases,
  }, null, 2) + "\n");
  if (metrics.task_aware_recall_at_5 < .9 || metrics.constraint_preservation !== 1 || metrics.citation_correctness !== 1 ||
      metrics.next_action_fidelity !== 1 || metrics.stale_or_unknown_as_fact || metrics.max_estimated_tokens > 4_000) process.exitCode = 1;
} finally {
  for (const setting of settings) if (previous[setting] === undefined) delete process.env[setting]; else process.env[setting] = previous[setting];
  await rm(scratch, { recursive: true, force: true });
}
