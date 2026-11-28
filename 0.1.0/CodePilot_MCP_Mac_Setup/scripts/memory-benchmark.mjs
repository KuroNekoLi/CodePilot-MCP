#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { arch, cpus, homedir, platform, tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { openDatabase, getDatabasePath } from "../dist/memory/tasks.js";
import { searchLegacy, searchLexical } from "../dist/memory/retrieval/search.js";
import { lexicalIndexStatus, syncLexicalIndex } from "../dist/memory/retrieval/lexical-index.js";
import { replaceProjectAliases } from "../dist/memory/retrieval/aliases.js";
import { memoryVisibility } from "../dist/memory/retrieval/policy.js";

// Public, synthetic fixture only. The production schema and search engine
// load a database inside a newly allocated temporary directory.
const memories = [
  { id: "m-auth-matrix", project: "p-gbp", title: "Authorization Matrix", body: "Authorization Matrix determines approval levels and segregation of duties.", expected: ["q-en-keyword", "q-en-natural", "q-mixed"], category: "english" },
  { id: "m-auth-change", project: "p-gbp", title: "Authorization Matrix Change Impact", body: "Changes to the authorization matrix may affect transaction approval rules.", expected: ["q-change-impact"], category: "english" },
  { id: "m-user-bpm", project: "p-gbp", title: "User BPM Process Instance", body: "A process instance is resumed through the persisted task and checkpoint.", expected: ["q-user-bpm", "q-cn-process"], category: "mixed" },
  { id: "m-claim-next", project: "p-gbp", title: "claimCompleteAndFindNext", body: "The BPM manager claims, completes, then finds the next task.", expected: ["q-exact-symbol"], category: "symbol" },
  { id: "m-kb40", project: "p-gbp", title: "KB_40 Transaction Audit Trail", body: "Audit trail evidence records transaction state changes.", expected: ["q-exact-kb"], category: "symbol" },
  { id: "m-cn-matrix", project: "p-gbp", title: "核決矩陣", body: "核決矩陣決定授權層級與交易核准方式。", expected: ["q-cn-matrix", "q-cn-two-char"], category: "chinese" },
  { id: "m-route", project: "p-gbp", title: "POST /transaction/authorize", body: "The endpoint starts the transaction authorization workflow.", expected: ["q-route"], category: "symbol" },
  { id: "m-other-project", project: "p-other", title: "Authorization Matrix", body: "Synthetic cross-project decoy.", expected: [], category: "english" },
];

const queries = [
  { id: "q-en-keyword", project: "p-gbp", text: "Authorization Matrix", category: "english", relevant: ["m-auth-matrix"] },
  { id: "q-en-natural", project: "p-gbp", text: "How does Authorization Matrix work", category: "english", relevant: ["m-auth-matrix"] },
  { id: "q-change-impact", project: "p-gbp", text: "Authorization Matrix Change Impact", category: "english", relevant: ["m-auth-change"] },
  { id: "q-mixed", project: "p-gbp", text: "Authorization Matrix 核准", category: "mixed", relevant: ["m-auth-matrix"] },
  { id: "q-user-bpm", project: "p-gbp", text: "User BPM", category: "mixed", relevant: ["m-user-bpm"] },
  { id: "q-cn-process", project: "p-gbp", text: "流程實例如何恢復", category: "chinese", relevant: ["m-user-bpm"] },
  { id: "q-exact-symbol", project: "p-gbp", text: "claimCompleteAndFindNext", category: "symbol", relevant: ["m-claim-next"] },
  { id: "q-exact-kb", project: "p-gbp", text: "KB_40", category: "symbol", relevant: ["m-kb40"] },
  { id: "q-cn-matrix", project: "p-gbp", text: "核決矩陣", category: "chinese", relevant: ["m-cn-matrix"] },
  { id: "q-cn-two-char", project: "p-gbp", text: "核決", category: "chinese", relevant: ["m-cn-matrix"] },
  { id: "q-route", project: "p-gbp", text: "/transaction/authorize", category: "symbol", relevant: ["m-route"] },
  { id: "q-no-answer", project: "p-gbp", text: "quantum banana telescope", category: "no_answer", relevant: [] },
];

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}

const aliases = [
  { alias: "流程實例", canonical: "Process Instance", locale: "zh-Hant", status: "approved" },
  { alias: "流程实例", canonical: "Process Instance", locale: "zh-Hans", status: "approved" },
  { alias: "核決矩陣", canonical: "Authorization Matrix", locale: "zh-Hant", status: "approved" },
  { alias: "核决矩阵", canonical: "Authorization Matrix", locale: "zh-Hans", status: "approved" },
  { alias: "唯讀快照", canonical: "Read Only Snapshot", locale: "zh-Hant", status: "approved" },
];
const evaluationMemories = [
  { id: "m-warehouse", project: "p-gbp", title: "Warehouse Snapshot Read Only Snapshot", body: "Some records include 不可更新 and 快照保留三天. SnapshotStore.readOnlySnapshot is a read-only operation." },
  { id: "m-courier", project: "p-gbp", title: "Courier Dispatch Delay", body: "派送延遲時通知收件方。 CourierDispatch handles parcel rescheduling." },
  { id: "m-invoice", project: "p-gbp", title: "Invoice Reconciliation", body: "發票對帳依退費日誌進行核對。Invoice_Audit_003 and /billing/reconcile are the references." },
  { id: "m-foreign-symbol", project: "p-other", title: "UNIQUE_OTHER_PROJECT", body: "Authorization Matrix other project." },
  { id: "m-candidate", project: "p-gbp", title: "UNIQUE_CANDIDATE", body: "Authorization Matrix non-approved.", status: "candidate" },
  { id: "m-rejected", project: "p-gbp", title: "UNIQUE_REJECTED", body: "Authorization Matrix non-approved.", status: "rejected" },
  { id: "m-superseded", project: "p-gbp", title: "UNIQUE_SUPERSEDED", body: "Authorization Matrix superseded.", status: "superseded" },
  { id: "m-wrong-branch", project: "p-gbp", title: "UNIQUE_WRONG_BRANCH", body: "Authorization Matrix branch-scoped.", scope: "branch", branch: "alternate" },
  { id: "m-stale", project: "p-gbp", title: "UNIQUE_STALE", body: "Authorization Matrix stale.", status: "stale" },
];
const extraQueries = [
  { id: "q-policy-impact", text: "核決矩陣 change impact", category: "mixed", relevant: ["m-auth-change", "m-auth-matrix"] },
  { id: "q-partial-symbol", text: "claimComplete", category: "symbol", relevant: ["m-claim-next"] },
  { id: "q-fullwidth-kb", text: "＂ＫＢ＿４０＂", category: "symbol", relevant: ["m-kb40"] },
  { id: "q-alias-simplified", text: "流程实例", category: "chinese", relevant: ["m-user-bpm"] },
  { id: "q-long-no-answer", text: "Are there non-existent thermodynamic coordinates?", category: "no_answer", relevant: [] },
  { id: "q-cross-project", text: "UNIQUE_OTHER_PROJECT", category: "no_answer", relevant: [] },
  { id: "q-candidate", text: "UNIQUE_CANDIDATE", category: "no_answer", relevant: [] },
  { id: "q-rejected", text: "UNIQUE_REJECTED", category: "no_answer", relevant: [] },
  { id: "q-superseded", text: "UNIQUE_SUPERSEDED", category: "no_answer", relevant: [] },
  { id: "q-stale", text: "UNIQUE_STALE", category: "no_answer", relevant: [] },
  { id: "q-wrong-branch", text: "UNIQUE_WRONG_BRANCH", category: "no_answer", relevant: [] },
  { id: "q-warehouse-alias", text: "唯讀快照", category: "chinese", relevant: ["m-warehouse"] },
  { id: "q-warehouse-negative", text: "不可更新", category: "chinese", relevant: ["m-warehouse"] },
  { id: "q-warehouse-symbol", text: "SnapshotStore.readOnlySnapshot", category: "symbol", relevant: ["m-warehouse"] },
  { id: "q-courier-english", text: "How do courier dispatch delays work", category: "english", relevant: ["m-courier"] },
  { id: "q-courier-zh", text: "派送延遲時", category: "chinese", relevant: ["m-courier"] },
  { id: "q-courier-mixed", text: "派送延遲 CourierDispatch", category: "mixed", relevant: ["m-courier"] },
  { id: "q-invoice-en", text: "Invoice Reconciliation", category: "english", relevant: ["m-invoice"] },
  { id: "q-invoice-zh", text: "退費日誌", category: "chinese", relevant: ["m-invoice"] },
  { id: "q-invoice-uri", text: "/billing/reconcile", category: "symbol", relevant: ["m-invoice"] },
  { id: "q-invoice-symbol", text: "Invoice_Audit_003", category: "symbol", relevant: ["m-invoice"] },
].map((query) => ({ ...query, project: "p-gbp", split: /^q-(warehouse|courier|invoice)-/.test(query.id) ? "held_out" : "diagnostic" }));
const scenarios = [...queries.map((query) => ({ ...query, split: "diagnostic" })), ...extraQueries];
const hiddenIds = new Set(["m-other-project", "m-foreign-symbol", "m-candidate", "m-rejected", "m-superseded", "m-wrong-branch", "m-stale"]);

function corpusFor(dataset, seed) {
  const core = [...memories, ...evaluationMemories];
  const total = dataset === "synthetic" ? core.length : dataset === "synthetic-1k" ? 1000 : dataset === "synthetic-10k" ? 10000 : null;
  if (total === null) throw new Error("Only synthetic, synthetic-1k and synthetic-10k datasets are supported.");
  const patterns = [
    ["Scheduling Record", "Archive current schedule, save list and clarify pending status."],
    ["Observatory Configuration", "Observation location and telescope setup for local readings."],
    ["Classroom Resource", "教育資源系統用於記錄課程與教室配置。"],
    ["Delivery Route Report", "Package tracking monitors regional distribution and delivery status."],
    ["Maintenance Window", "維護時段及通知紀錄保存在報表內。"],
    ["Authorization Criteria", "Process requests define changes to approval roles by policy."],
    ["Invoice retention", "Review storage duration for monthly invoices."],
  ];
  let state = seed >>> 0;
  const fillers = Array.from({ length: total - core.length }, (_, index) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const [title, body] = patterns[state % patterns.length];
    return { id: `m-noise-${index}`, project: state % 5 === 0 ? "p-other" : "p-gbp", title: `${title} ${index}`, body };
  });
  return [...core, ...fillers];
}

async function scoreRun(mode, corpus, cold) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "codepilot-memory-bench-")));
  const dataDir = join(scratch, "data");
  const previousDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = dataDir;
  let db;
  try {
    if (getDatabasePath() !== join(dataDir, "memory.sqlite3")) throw new Error("Benchmark isolation check failed.");
    const indexStartedAt = performance.now();
    db = openDatabase();
    const sqlite = db.prepare("SELECT sqlite_version() v").get().v;
    const insert = db.prepare(`INSERT INTO memories(id, project_id, category, title, body, status, confidence, sensitivity, source_kind, source_ref,
      scope, branch_scope, created_at, updated_at)
      VALUES (?, ?, 'decision', ?, ?, ?, 1, 'internal', 'user', 'synthetic benchmark', ?, ?, '2026-01-01', '2026-01-01')`);
    const legacy = db.prepare("INSERT INTO memories_fts(memory_id, project_id, title, body) VALUES (?, ?, ?, ?)");
    db.transaction(() => {
      for (const row of corpus) {
        insert.run(row.id, row.project, row.title, row.body, row.status ?? "approved", row.scope ?? "project", row.branch ?? null);
        legacy.run(row.id, row.project, row.title, row.body);
      }
    })();
    const projectIDs = [...new Set(corpus.map((row) => row.project))];
    replaceProjectAliases(db, "p-gbp", aliases, "public synthetic benchmark");
    while (mode !== "legacy" && projectIDs.some((project) => !syncLexicalIndex(db, project, 512).ready)) { /* process bounded batches */ }
    const indexMs = performance.now() - indexStartedAt;
    const integrity = mode === "legacy" ? null : projectIDs.every((project) => lexicalIndexStatus(db, project).ready);
    db.close();
    db = undefined;
    const dbSize = (await stat(getDatabasePath())).size;
    const visibility = (projectId) => memoryVisibility(projectId, { branch: "main", head: null });
    const search = (db, query) => (mode === "legacy" ? searchLegacy : searchLexical)(db, visibility(query.project), query.text, 5).map((row) => row.id);
    const coldStartedAt = performance.now();
    db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true });
    const coldFirst = performance.now() - coldStartedAt;
    const timings = [];
    const results = [];
    const coldQueries = [];
    for (let repetition = 0; repetition < 3; repetition++) {
      for (const query of scenarios) {
        const start = performance.now();
        if (cold && repetition === 0) {
          db.close();
          db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true });
        }
        const ids = search(db, query);
        if (cold && repetition === 0) coldQueries.push(performance.now() - start);
        else if (repetition > 0) timings.push(performance.now() - start);
        if (repetition === 0) results.push({ ...query, retrieved: ids });
      }
    }
    return { results, timings, coldQueries, coldFirst, sqlite, dbSize, indexMs, integrity };
  } finally {
    db?.close();
    if (previousDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = previousDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
}

function metrics(results, k = 5) {
  const summarize = (items) => {
    const answered = items.filter((query) => query.relevant.length > 0);
    const unanswered = items.filter((query) => query.relevant.length === 0);
    const exact = answered.filter((query) => query.category === "symbol" && query.id !== "q-partial-symbol" && query.relevant.length === 1);
    const mean = (collection, fn) => collection.length ? collection.reduce((sum, query) => sum + fn(query), 0) / collection.length : null;
    const gains = (query) => query.retrieved.slice(0, k).map((id) => query.relevant.includes(id) ? 3 : 0);
    const countRelevant = (query) => gains(query).filter(Boolean).length;
    const discount = (gains) => gains.reduce((score, gain, index) => score + (2 ** gain - 1) / Math.log2(index + 2), 0);
    const returned = items.reduce((sum, query) => sum + query.retrieved.slice(0, k).length, 0);
    const matched = items.reduce((sum, query) => sum + countRelevant(query), 0);
    return {
      query_count: items.length,
      answer_query_count: answered.length,
      recall_at_5: mean(answered, (query) => countRelevant(query) / query.relevant.length),
      mrr: mean(answered, (query) => { const first = gains(query).findIndex(Boolean); return first < 0 ? 0 : 1 / (first + 1); }),
      ndcg_at_5: mean(answered, (query) => discount(gains(query)) / discount(Array(Math.min(k, query.relevant.length)).fill(3))),
      exact_unique_top1_accuracy: mean(exact, (query) => Number(query.retrieved[0] === query.relevant[0])),
      exact_unique_query_count: exact.length,
      precision_at_5_fixed_denominator: mean(items, (query) => countRelevant(query) / k),
      attainable_precision_at_5: mean(items, (query) => Math.min(query.relevant.length, k) / k),
      returned_precision: returned ? matched / returned : null,
      no_answer_false_positive_rate: mean(unanswered, (query) => Number(query.retrieved.length > 0)),
      no_answer_query_count: unanswered.length,
    };
  };
  const groups = (key) => Object.fromEntries([...new Set(results.map((query) => query[key]))].map((value) =>
    [value, summarize(results.filter((query) => query[key] === value))]));
  return { overall: summarize(results), per_category: groups("category"), per_split: groups("split") };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

const mode = arg("--mode", "legacy");
const output = arg("--output", "");
const dataset = arg("--dataset", "synthetic");
const cold = process.argv.includes("--cold");
const seed = Number(arg("--seed", "73425"));
if (!["legacy", "lexical", "hybrid"].includes(mode) || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
  throw new Error("Usage: npm run benchmark:memory -- --mode legacy|lexical|hybrid --dataset synthetic|synthetic-1k|synthetic-10k --seed uint32 [--cold] [--output prefix]");
}
const corpus = corpusFor(dataset, seed);
const { results, timings, coldQueries, coldFirst, sqlite, dbSize, indexMs, integrity } = await scoreRun(mode, corpus, cold);
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const buildHash = createHash("sha256");
for (const path of ["../dist/memory/tasks.js", "../dist/memory/retrieval/search.js", "../dist/memory/retrieval/normalize.js",
  "../dist/memory/retrieval/aliases.js", "../dist/memory/migrations/lexical.js", "../dist/memory/retrieval/policy.js"]) {
  buildHash.update(await readFile(new URL(path, import.meta.url)));
}
const report = {
  run_id: `memory-v2-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`,
  date: new Date().toISOString(),
  git_sha: sha,
  build_identity: { package: "codepilot-mcp", version: "0.1.0", node: process.version, sqlite, compiled_sha256: buildHash.digest("hex"),
    platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? null },
  corpus: { kind: "synthetic", dataset, seed, memory_count: corpus.length, project_count: 2, query_count: scenarios.length,
    sha256: createHash("sha256").update(JSON.stringify({ corpus, scenarios, aliases })).digest("hex") },
  mode,
  flags: { lexical_v2: mode !== "legacy", semantic: false },
  ...(mode === "hybrid" ? { retrieval_mode: "lexical", degraded_reason: "SEMANTIC_UNAVAILABLE" } : {}),
  models: [],
  metrics: metrics(results),
  latency_ms: { layer: "SQLite retrieval", cold_open: coldFirst, cold_p50: percentile(coldQueries, .5), cold_p95: percentile(coldQueries, .95),
    cold_samples: coldQueries.length, warm_p50: percentile(timings, .5), warm_p95: percentile(timings, .95), warm_samples: timings.length,
    schema_fixture_and_index: indexMs },
  storage: { sqlite_bytes: dbSize, peak_rss_kib: process.resourceUsage().maxRSS },
  security: { visibility_violation_count: results.reduce((n, q) => n + q.retrieved.filter((id) => hiddenIds.has(id)).length, 0), index_consistent: integrity },
  cases: results.map(({ id, category, split, relevant, retrieved }) => ({
    id, category, split, relevant, retrieved, hit: retrieved.some((candidate) => relevant.includes(candidate)),
  })),
  limitations: ["Synthetic labels and held-out groups are authored from public fixtures. The sample is not an independent release-quality relevance set.",
    "Latency measures compiled SQLite candidate search only. MCP transport and project Git discovery are outside the timing.",
    "The live Gateway build identity and private relevance corpus were not inspected."],
};
const groups = { ...report.metrics.per_category, ...report.metrics.per_split, overall: report.metrics.overall };
const metricTable = Object.entries(groups).map(([group, m]) =>
  `| ${group} | ${m.query_count} | ${m.answer_query_count} | ${m.recall_at_5 ?? "—"} | ${m.mrr ?? "—"} | ${m.ndcg_at_5 ?? "—"} | ${m.exact_unique_top1_accuracy ?? "—"} | ${m.returned_precision ?? "—"} | ${m.no_answer_false_positive_rate ?? "—"} |`).join("\n");
const cases = report.cases.map((c) => `| ${c.id} | ${c.split} | ${c.relevant.join(", ") || "none"} | ${c.retrieved.join(", ") || "none"} | ${c.hit} |`).join("\n");
const markdown = `# Memory V2 合成資料 Benchmark

- Run ${report.run_id}，Git SHA ${sha}，模式 ${mode}
- Node ${process.version}，SQLite ${sqlite}，${report.build_identity.platform}/${report.build_identity.arch}，${report.build_identity.cpu}
- 資料集 ${dataset}，seed ${seed}，${corpus.length} 筆，${scenarios.length} 題
- 資料集 SHA-256 ${report.corpus.sha256}

| Group | Queries | Answerable | Recall@5 | MRR | nDCG@5 | Exact Top1 | Returned precision | No-answer FP |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
${metricTable}

| Query | Split | Relevant IDs | Retrieved IDs | Hit |
|---|---|---|---|---|
${cases}

- Warm P50/P95 ${report.latency_ms.warm_p50}/${report.latency_ms.warm_p95} ms（${timings.length} 次）。冷開啟 ${coldFirst} ms，冷查詢 P95 ${report.latency_ms.cold_p95 ?? "未執行"} ms。
- 建立 schema、資料及索引 ${indexMs} ms，SQLite ${dbSize} bytes，RSS ${report.storage.peak_rss_kib} KiB。
- 可見性違規 ${report.security.visibility_violation_count}。V2 索引一致性 ${integrity ?? "不適用"}。
- 這次只量測 SQLite 檢索核心。發行尚需經獨立相關性標註及核准的資料集驗收。
`;
if (output) {
  const path = resolve(output);
  const production = resolve(homedir(), ".codepilot-mcp");
  const protectedRoots = [production, ...(process.env.CODEPILOT_DATA_DIR ? [resolve(process.env.CODEPILOT_DATA_DIR)] : [])];
  const verifyOutsideProtectedRoots = (parent) => {
    if (protectedRoots.some((root) => {
      const distance = relative(root, parent);
      return !distance || (!distance.startsWith("..") && !isAbsolute(distance));
    })) throw new Error("Benchmark reports must be outside CodePilot's data directory.");
  };
  const requestedParent = dirname(path);
  verifyOutsideProtectedRoots(requestedParent);
  // Resolve the closest existing ancestor before creating report directories.
  // A symlink under the requested path must not evade the path guard.
  let ancestor = requestedParent;
  while (true) {
    const existing = await realpath(ancestor).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing) {
      verifyOutsideProtectedRoots(resolve(existing, relative(ancestor, requestedParent)));
      break;
    }
    ancestor = dirname(ancestor);
  }
  await mkdir(requestedParent, { recursive: true });
  verifyOutsideProtectedRoots(await realpath(requestedParent));
  await writeFile(path.endsWith(".json") ? path : `${path}.json`, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await writeFile(path.endsWith(".json") ? path.replace(/\.json$/, ".md") : `${path}.md`, markdown, { mode: 0o600, flag: "wx" });
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
