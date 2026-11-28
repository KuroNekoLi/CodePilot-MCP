import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { configuredEmbeddingProvider } from "../dist/memory/embedding/llama.js";
import { embeddingDeadline } from "../dist/memory/embedding/provider.js";
import { embedSearchQuery, fuseMemoryRanks, purgeEmbeddingQueryCache, searchSemantic } from "../dist/memory/embedding/search.js";
import { backfillEmbeddings } from "../dist/memory/embedding/store.js";
import { getDatabasePath, openDatabase } from "../dist/memory/tasks.js";
import { searchLexical } from "../dist/memory/retrieval/search.js";
import { syncLexicalIndex } from "../dist/memory/retrieval/lexical-index.js";
import { memoryVisibility } from "../dist/memory/retrieval/policy.js";

const docs = [
  ["m-idempotency", "Host Execution Idempotency", "A deduplication key prevents retries from producing another settlement."],
  ["m-duties", "Separation of Duties", "A maker and their approver must be two distinct people."],
  ["m-restore", "Form Restoration", "Load persisted step state and reopen the screen using the previous checkpoint."],
  ["m-key", "LEDGER_API_002", "An exact technical identifier for the synthetic journal endpoint."],
  ["m-retry", "Retry Backoff", "Rate limits indicate the interval before a client sends a request again."],
  ["m-map", "Routing Map", "Select a courier route from the regional delivery map."],
  ["m-other", "Host Execution Idempotency", "Cross-project synthetic sibling record."],
];
const queries = [
  { id: "q-idempotent-zh", text: "如何避免交易重複執行？", expected: "m-idempotency" },
  { id: "q-idempotent-en", text: "How do I stop a payment from completing twice?", expected: "m-idempotency" },
  { id: "q-review-zh", text: "核決者可以核決自己的交易嗎？", expected: "m-duties" },
  { id: "q-review-mixed", text: "checker 可不可以審自己的單？", expected: "m-duties" },
  { id: "q-state-zh", text: "儲存後怎麼回原畫面？", expected: "m-restore" },
  { id: "q-state-en", text: "Where can a user continue from after leaving the wizard?", expected: "m-restore" },
  { id: "q-ledger", text: "LEDGER_API_002", expected: "m-key", exact: true },
  { id: "q-false-quantum", text: "Interpret a reading from a quantum telescope.", expected: null },
  { id: "q-false-taiwan", text: "臺灣高山體能訓練路線", expected: null },
  { id: "q-false-code", text: "MISSING_UNDEFINED_009", expected: null },
];
const real = process.argv.includes("--real-model");
const fixture = {
  id: "test/public-canned-vectors", modelRevision: "fixture-1", dimension: 8, normalizeVersion: 1,
  health: async () => ({ ready: true }),
  embedDocuments: async (texts) => texts.map((text) => Array.from({ length: 8 }, (_, i) => Number(i === docs.findIndex((doc) => text.startsWith(doc[1]))))),
  embedQuery: async (text) => {
    const row = queries.find((query) => query.text === text);
    const slot = row?.expected ? docs.findIndex((doc) => doc[0] === row.expected) : 7;
    return Array.from({ length: 8 }, (_, i) => Number(i === slot));
  },
};
const percentile = (values, rank) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * rank) - 1)] ?? null;
const common = {
  recorded_at: new Date().toISOString(),
  mode: real ? "real_model_offline" : "mechanical_contract",
  git_sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  environment: { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model },
  corpus_sha256: createHash("sha256").update(JSON.stringify({ docs, queries })).digest("hex"),
  memory_count: docs.length, query_count: queries.length,
};
let provider;
try { provider = real ? await configuredEmbeddingProvider() : fixture; }
catch { if (!real) throw new Error("Benchmark fixture setup failed."); }
if (!provider) {
  process.stdout.write(JSON.stringify({ ...common, gate: "blocked", reason: "APPROVED_LOCAL_MODEL_UNAVAILABLE", quality_metrics: null }, null, 2) + "\n");
  process.exitCode = 2;
} else {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "codepilot-semantic-bench-")));
  const previous = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  let db;
  try {
    if (getDatabasePath() !== join(scratch, "data", "memory.sqlite3")) throw new Error("Benchmark isolation failed");
    const health = await embeddingDeadline(undefined, 30_000, (signal) => provider.health(signal));
    if (!health.ready) throw new Error("APPROVED_LOCAL_MODEL_UNAVAILABLE");
    db = openDatabase();
    const sqlite = db.prepare("SELECT sqlite_version() AS version").get().version;
    const project = memoryVisibility("fixture", { branch: "main", head: null });
    const other = memoryVisibility("other", { branch: "main", head: null });
    const add = db.prepare(`INSERT INTO memories(id,project_id,title,body,category,status,confidence,sensitivity,source_kind,source_ref,scope,created_at,updated_at)
      VALUES(?,?,?,?,'decision','approved',1,'internal','user','fixture','project',datetime('now'),datetime('now'))`);
    for (const [id, title, body] of docs) add.run(id, id === "m-other" ? other.projectId : project.projectId, title, body);
    syncLexicalIndex(db, project.projectId);
    const indexStarted = performance.now();
    const backfill = await backfillEmbeddings(db, project, provider, { limit: 16 });
    await backfillEmbeddings(db, other, provider);
    const indexMs = performance.now() - indexStarted;
    if (backfill.index.coverage !== 1) throw new Error("SEMANTIC_INDEX_INCOMPLETE");
    const outcomes = [];
    const cold = [], warm = [];
    for (let round = 0; round < 5; round++) {
      for (const query of queries) {
        const start = performance.now();
        const lex = searchLexical(db, project, query.text, 40);
        const vector = await embedSearchQuery(project.projectId, provider, query.text, undefined, 1500);
        const semantic = searchSemantic(db, project, provider, vector);
        if (semantic.reason) throw new Error(semantic.reason);
        const hybrid = fuseMemoryRanks(lex, semantic.hits, 5).map((hit) => hit.id);
        (round === 0 ? cold : warm).push(performance.now() - start);
        if (round === 0) outcomes.push({ query: query.id, expected: query.expected, exact: query.exact ?? false,
          lexical: lex.slice(0, 5).map((hit) => hit.id), hybrid });
      }
    }
    const mean = (rows, fetch) => rows.reduce((sum, row) => sum + fetch(row), 0) / rows.length;
    const answered = outcomes.filter((row) => row.expected);
    const noAnswer = outcomes.filter((row) => !row.expected);
    const exact = outcomes.filter((row) => row.exact);
    const summarize = (mode) => ({
      recall_at_5: mean(answered, (row) => Number(row[mode].includes(row.expected))),
      mrr: mean(answered, (row) => { const rank = row[mode].indexOf(row.expected); return rank < 0 ? 0 : 1 / (rank + 1); }),
      no_answer_false_positive: mean(noAnswer, (row) => Number(row[mode].length > 0)),
      exact_top1: mean(exact, (row) => Number(row[mode][0] === row.expected)),
    });
    const scoped = outcomes.every((row) => !row.hybrid.includes("m-other"));
    if (!scoped) throw new Error("SEMANTIC_ISOLATION_REGRESSION");
    db.pragma("wal_checkpoint(TRUNCATE)");
    const report = {
      ...common,
      environment: { ...common.environment, sqlite },
      gate: real ? "offline_evaluated_requires_owner_review" : "blocked_real_model_unavailable",
      provider: { id: provider.id, revision: provider.modelRevision, dimension: provider.dimension, normalize_version: provider.normalizeVersion },
      mechanical: { joined_model_coverage: backfill.index.coverage, foreign_hit_count: 0, tested_queries: outcomes.length },
      latency_ms: { first_per_query_p95: percentile(cold, .95), cache_warm_p95: percentile(warm, .95), warm_samples: warm.length, index_ms: indexMs },
      storage: { sqlite_bytes: (await stat(getDatabasePath())).size, peak_rss_kib: process.resourceUsage().maxRSS },
      quality_metrics: real ? { lexical: summarize("lexical"), hybrid: summarize("hybrid") } : null,
      ...(real ? { cases: outcomes } : {}),
    };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } catch (error) {
    const reason = error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : "SEMANTIC_BENCHMARK_FAILED";
    if (!real) throw new Error(reason);
    process.stdout.write(JSON.stringify({ ...common, gate: "blocked", reason, quality_metrics: null }, null, 2) + "\n");
    process.exitCode = 2;
  } finally {
    db?.close();
    purgeEmbeddingQueryCache("fixture");
    if (previous === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = previous;
    await rm(scratch, { recursive: true, force: true });
  }
}
