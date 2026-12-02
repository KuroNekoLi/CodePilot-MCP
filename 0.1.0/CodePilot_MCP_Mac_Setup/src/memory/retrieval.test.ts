import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { getMemory, proposeMemory, queryMemories, reviewMemory } from "./decisions.js";
import { applyMigration } from "./migrations/runner.js";
import { getDatabasePath, openDatabase } from "./tasks.js";
import { createTaskPlan } from "./task-plans.js";
import { replaceProjectAliases } from "./retrieval/aliases.js";
import { lexicalIndexStatus, resetLexicalIndex, syncLexicalIndex } from "./retrieval/lexical-index.js";
import { importMemoryAliases, readLexicalIndexStatus } from "./retrieval/maintenance.js";
import { normalizeDocument, normalizeQuery } from "./retrieval/normalize.js";
import { scrubMemoryText } from "./retrieval/redaction.js";

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function isolated<T>(run: (scratch: string) => Promise<T>) {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-lexical-"));
  const previous = process.env.CODEPILOT_DATA_DIR;
  const priorFlag = process.env.CODEPILOT_MEMORY_LEXICAL_V2;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  delete process.env.CODEPILOT_MEMORY_LEXICAL_V2;
  try { return await run(scratch); }
  finally {
    if (previous === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = previous;
    if (priorFlag === undefined) delete process.env.CODEPILOT_MEMORY_LEXICAL_V2; else process.env.CODEPILOT_MEMORY_LEXICAL_V2 = priorFlag;
    await rm(scratch, { recursive: true, force: true });
  }
}

async function register(root: string) {
  await mkdir(root);
  git(root, "init", "--quiet", "-b", "main");
  await writeFile(join(root, "source.txt"), "Public synthetic code evidence.\n");
  git(root, "add", "source.txt");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "initial");
  return (await approveProjectRegistration((await requestProjectRegistration(root)).request_id)).project_id;
}
function propose(project_id: string, title: string, body: string, options: Partial<Parameters<typeof proposeMemory>[0]> = {}) {
  return proposeMemory({ project_id, title, body, category: "decision", source_kind: "user", source_ref: "synthetic fixture",
    confidence: 1, sensitivity: "internal", scope: "project", ...options });
}
async function approved(...args: Parameters<typeof propose>) {
  const entry = await propose(...args);
  await reviewMemory(entry.memory_id, "approve");
  return entry.memory_id;
}

test("normalization preserves original identifiers, negation and graphemes", () => {
  const result = normalizeQuery('“ＫＢ＿４０”、不核准 no timeout');
  assert.deepEqual(result.identifiers, ["KB_40"]);
  assert.ok(result.terms.includes("不"));
  assert.ok(result.terms.includes("no"));
  assert.equal(normalizeQuery(" 🐈‍⬛ ").terms.length, 0);
  assert.throws(() => normalizeQuery(" ".repeat(10)), /INVALID_MEMORY_QUERY/);
  assert.throws(() => normalizeQuery("𠮷".repeat(250) + "𠮷"), /INVALID_MEMORY_QUERY/);
  assert.throws(() => normalizeQuery(Array.from({ length: 49 }, (_, n) => "t" + n).join(" ")), /INVALID_MEMORY_QUERY/);
  const doc = normalizeDocument("TaxFlow.validate", "HTTPServer claimCompleteAndFindNext /transaction/authorize HBC_TXN_DTL_AUD", "KB_40");
  assert.ok(doc.entries.some((entry) => entry.original === "TaxFlow.validate" && entry.field === "title"));
  assert.ok(doc.entries.some((entry) => entry.normalized === "/transaction/authorize"));
  assert.ok(doc.identifierTokens.includes("claim complete and find next"));
  assert.ok(doc.identifierTokens.includes("http server"));
});

test("legacy and lexical use approved project scope and exclude hidden lifecycle states", async () => isolated(async (scratch) => {
  const root = join(scratch, "A");
  const project = await register(root);
  const other = await register(join(scratch, "B"));
  const matrix = await approved(project, "Authorization Matrix", "Determines tiers and includes 核決矩陣決定授權層級。", { evidence: [{ path: "source.txt", line_start: 1 }] });
  const change = await approved(project, "Authorization Matrix Change Impact", "Review policy impact for this document.");
  const processInstance = await approved(project, "Process Instance", "A persisted process can be resumed.");
  const symbol = await approved(project, "claimCompleteAndFindNext", "Claim the next item.");
  const kb = await approved(project, "KB_40 HBC_TXN_DTL_AUD", "Audit evidence from /transaction/authorize, TaxFlow.validate.");
  await approved(project, "KB40", "Different identifier.");
  const decoy = await approved(other, "Authorization Matrix KB_40", "核決矩陣決定授權層級。");
  const scoped = await approved(project, "KB_40 Wrong branch", "Authorization Matrix.", { scope: "branch" });
  const rejected = await propose(project, "Authorization Matrix rejected", "Authorization Matrix.");
  await reviewMemory(rejected.memory_id, "reject");
  const candidate = await propose(project, "Authorization Matrix candidate", "Authorization Matrix.");
  const stale = await approved(project, "Authorization Matrix stale", "Authorization Matrix.");
  await reviewMemory(stale, "deprecate");
  const superseded = await approved(project, "Authorization Matrix superseded", "Authorization Matrix.");
  await approved(project, "Replacement", "Latest choice.", { supersedes_id: superseded });
  git(root, "checkout", "--quiet", "-b", "different");

  const db = openDatabase();
  try {
    replaceProjectAliases(db, project, [
      { alias: "流程實例", canonical: "Process Instance", locale: "zh-Hant", status: "approved" },
      { alias: "流程实例", canonical: "Process Instance", locale: "zh-Hans", status: "approved" },
      { alias: "核決矩陣", canonical: "Authorization Matrix", locale: "zh-Hant", status: "approved" },
    ], "fixture");
    replaceProjectAliases(db, other, [{ alias: "孤立詞", canonical: "Authorization Matrix", locale: "zh-Hant", status: "approved" }], "fixture");
  } finally { db.close(); }
  const tests = [
    ["核決", matrix], ["核決矩陣決定", matrix], ["核決矩陣 change impact", change],
    ["How does Authorization Matrix work", matrix], ["流程實例如何恢復", processInstance], ["流程实例", processInstance],
    ["claimComplete", symbol], ["ＨＢＣ＿ＴＸＮ＿ＤＴＬ＿ＡＵＤ", kb], ['"ＫＢ＿４０"', kb],
    ["/transaction/authorize", kb], ["TaxFlow.validate", kb],
  ] as const;
  for (const [query, id] of tests) {
    const result = await queryMemories(project, query, 10, { mode: "lexical" });
    assert.equal(result.retrieval_mode, "lexical", query);
    assert.equal(result.memories[0]?.memory_id, id, query);
  }
  for (const mode of ["legacy", "lexical"] as const) {
    const result = await queryMemories(project, "Authorization Matrix", 20, { mode });
    const ids = result.memories.map((row) => row.memory_id);
    for (const hidden of [decoy, scoped, candidate.memory_id, rejected.memory_id, stale, superseded]) assert.ok(!ids.includes(hidden), hidden);
    const historical = await queryMemories(project, "Authorization Matrix", 20, { mode, include_historical: true });
    assert.ok(historical.memories.find((row) => row.memory_id === stale)?.historical);
    assert.ok(historical.memories.find((row) => row.memory_id === superseded)?.historical);
    assert.ok(!historical.memories.some((row) => row.memory_id === scoped));
  }
  for (const hidden of [decoy, scoped, candidate.memory_id, rejected.memory_id]) {
    await assert.rejects(getMemory(project, hidden, true), /MEMORY_NOT_FOUND/);
  }
  assert.equal((await getMemory(project, matrix)).evidence[0]?.path, "source.txt");
  for (const query of ["孤立詞", 'title:*" OR NEAR (', "😺", "***", "\" | ( NOT )"]) {
    const result = await queryMemories(project, query, 5, { mode: "lexical" });
    assert.deepEqual(result.memories, [], query);
  }
  const legacyDefault = await queryMemories(project, "Authorization Matrix");
  assert.deepEqual(Object.keys(legacyDefault).sort(), ["events", "memories"]);
  process.env.CODEPILOT_MEMORY_LEXICAL_V2 = "0";
  assert.equal((await queryMemories(project, "核決", 5, { mode: "lexical" })).degraded_reason, "LEXICAL_DISABLED");
  process.env.CODEPILOT_MEMORY_LEXICAL_V2 = "1";
  assert.equal((await queryMemories(project, "核決")).retrieval_mode, "lexical");
}));

test("versioned migration rolls back failed DDL and can resume index batches", async () => isolated(async (scratch) => {
  const project = await register(join(scratch, "root"));
  const db = openDatabase();
  try {
    assert.throws(() => applyMigration(db, { version: 1000, apply: (db) => {
      db.exec("CREATE TABLE intentional_failure(id);");
      throw new Error("SIMULATED_MIGRATION_FAILURE");
    } }), /SIMULATED_MIGRATION_FAILURE/);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'intentional_failure'").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM schema_migrations WHERE version = 1000").get(), undefined);
  } finally { db.close(); }
  const id = await approved(project, "AAA_MARKER", "Initial.");
  const secondId = await approved(project, "BBB_MARKER", "Second.");
  let writer = openDatabase();
  assert.deepEqual(syncLexicalIndex(writer, project, 1), { indexed: 1, ready: false });
  writer.close();
  writer = openDatabase();
  try {
    assert.deepEqual(syncLexicalIndex(writer, project, 1), { indexed: 1, ready: true });
    assert.deepEqual(syncLexicalIndex(writer, project, 1), { indexed: 0, ready: true });
    assert.deepEqual(lexicalIndexStatus(writer, project), { index_version: 1, ready: true, pending: 0, indexed: 2, eligible: 2, orphan: 0, missing: 0 });
    writer.prepare("UPDATE memories SET title = 'CCC_MARKER' WHERE id = ?").run(id);
    assert.equal(writer.prepare("SELECT count(*) n FROM memory_identifiers WHERE normalized_identifier = 'aaa_marker'").pluck().get(), 0);
    assert.equal(lexicalIndexStatus(writer, project).ready, false);
  } finally { writer.close(); }
  assert.equal((await queryMemories(project, "CCC_MARKER", 5, { mode: "lexical" })).memories[0]?.memory_id, id);
  assert.equal((await queryMemories(project, "AAA_MARKER", 5, { mode: "lexical" })).memories.length, 0);
  await reviewMemory(secondId, "delete");
  const backup = join(scratch, "snapshot.sqlite3");
  writer = openDatabase();
  try {
    assert.deepEqual(lexicalIndexStatus(writer, project), { index_version: 1, ready: true, pending: 0, indexed: 1, eligible: 1, orphan: 0, missing: 0 });
    assert.equal(resetLexicalIndex(writer, project), 1);
    assert.equal(lexicalIndexStatus(writer, project).ready, false);
    assert.equal(syncLexicalIndex(writer, project).ready, true);
    assert.equal(writer.pragma("quick_check", { simple: true }), "ok");
    assert.deepEqual(writer.pragma("foreign_key_check"), []);
    await writer.backup(backup);
  } finally { writer.close(); }
  const restored = new Database(backup, { readonly: true, fileMustExist: true });
  try {
    assert.equal(restored.pragma("quick_check", { simple: true }), "ok");
    assert.ok(restored.prepare("SELECT 1 FROM memories_fts WHERE memory_id = ?").get(id));
    assert.equal(lexicalIndexStatus(restored, project).ready, true);
  } finally { restored.close(); }
}));

test("v9 migration backfills a legacy v8 snapshot with memory, evidence and task plans intact", async () => isolated(async (scratch) => {
  const root = join(scratch, "root");
  const project = await register(root);
  const legacyId = await approved(project, "LEGACY_LEDGER_003", "A known historical checkpoint.", { evidence: [{ path: "source.txt" }] });
  await createTaskPlan({ projectId: project, goal: "Inspect the synthetic checkpoint", mode: "inspect", constraints: [],
    packets: [{ key: "read", title: "Read fixture", acceptance: ["Has evidence"] }] });
  let db = openDatabase();
  try {
    const backup = join(scratch, "legacy-v8-backup.sqlite3");
    // Remove only v9 objects in this synthetic fixture to recreate the
    // pre-upgrade schema. Preserve the real legacy task plan and memory rows.
    db.exec(`DROP TABLE memory_relation_events; DROP TABLE memory_relations; DROP INDEX memories_project_id_unique;
      DROP TRIGGER memory_lexical_insert; DROP TRIGGER memory_lexical_update; DROP TRIGGER memory_lexical_state_delete;
      DROP TABLE memory_identifiers; DROP TABLE memory_lexical_pending; DROP TABLE memory_lexical_state;
      DROP TABLE memory_aliases; DROP TABLE memories_lexical_v2;
      DROP INDEX memory_evidence_memory_v2; DROP INDEX memory_events_memory_v2;
      DROP TRIGGER embedding_memory_insert; DROP TRIGGER embedding_memory_update;
      DROP TABLE memory_embedding_chunks; DROP TABLE embedding_jobs; DROP TABLE memory_embedding_models;
      DROP TABLE memory_evidence_verifications;
      ALTER TABLE memory_evidence DROP COLUMN evidence_type;
      ALTER TABLE memory_evidence DROP COLUMN locator_json;
      ALTER TABLE memory_evidence DROP COLUMN fingerprint_algorithm;
      ALTER TABLE memory_evidence DROP COLUMN fingerprint;
      ALTER TABLE memory_evidence DROP COLUMN observed_at;
      ALTER TABLE memory_evidence DROP COLUMN expires_at;
      ALTER TABLE memory_evidence DROP COLUMN verification_method;
      ALTER TABLE memory_evidence DROP COLUMN schema_version;
      DELETE FROM schema_migrations WHERE version IN (9, 10, 11, 12);`);
    assert.deepEqual(db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all(), [1,2,3,4,5,6,7,8]);
    assert.equal(db.pragma("quick_check", { simple: true }), "ok");
    await db.backup(backup);
    const snapshot = new Database(backup, { readonly: true, fileMustExist: true });
    try {
      assert.equal(snapshot.prepare("SELECT status FROM memories WHERE id = ?").pluck().get(legacyId), "approved");
      assert.equal(snapshot.prepare("SELECT count(*) FROM task_packets").pluck().get(), 1);
      assert.equal(lexicalIndexStatus(snapshot, project).ready, false);
    } finally { snapshot.close(); }
  } finally { db.close(); }
  assert.equal((await queryMemories(project, "LEGACY_LEDGER_003", 5, { mode: "lexical" })).memories[0]?.memory_id, legacyId);
  db = openDatabase();
  try {
    assert.equal(db.prepare("SELECT count(*) FROM task_packets").pluck().get(), 1);
    assert.equal(db.prepare("SELECT count(*) FROM memory_evidence WHERE memory_id = ?").pluck().get(legacyId), 1);
    assert.equal(db.prepare("SELECT status FROM memories WHERE id = ?").pluck().get(legacyId), "approved");
    assert.deepEqual(db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all(), [1,2,3,4,5,6,7,8,9,10,11,12]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.equal(lexicalIndexStatus(db, project).ready, true);
  } finally { db.close(); }
}));

test("glossary refresh is atomic, project scoped and constrained to approved paths", async () => isolated(async (scratch) => {
  const root = join(scratch, "root");
  const project = await register(root);
  const other = await register(join(scratch, "other"));
  const id = await approved(project, "Execution Journal", "A synthetic record.");
  await approved(other, "Execution Journal", "A synthetic record.");
  const path = join(root, "glossary.json");
  await writeFile(path, JSON.stringify({ schema_version: 1, aliases: [{ canonical: "Execution Journal", alias: "執行日誌", locale: "zh-Hant" }] }));
  assert.deepEqual(await importMemoryAliases(project, "glossary.json"), { alias_count: 1 });
  assert.equal((await queryMemories(project, "執行日誌", 5, { mode: "lexical" })).memories[0]?.memory_id, id);
  assert.equal((await queryMemories(project, "如何查詢執行日誌的資料", 5, { mode: "lexical" })).memories[0]?.memory_id, id);
  assert.deepEqual((await queryMemories(other, "如何查詢執行日誌的資料", 5, { mode: "lexical" })).memories, []);
  assert.deepEqual((await queryMemories(other, "執行日誌", 5, { mode: "lexical" })).memories, []);
  await writeFile(path, JSON.stringify({ schema_version: 1, aliases: [{ canonical: "Execution Journal", alias: "執行日志", locale: "zh-Hans" }] }));
  await importMemoryAliases(project, "glossary.json");
  assert.deepEqual((await queryMemories(project, "執行日誌", 5, { mode: "lexical" })).memories, []);
  assert.equal((await queryMemories(project, "執行日志", 5, { mode: "lexical" })).memories[0]?.memory_id, id);
  await writeFile(path, JSON.stringify({ schema_version: 1, aliases: [{ canonical: "password=unapproved", alias: "執行日誌", locale: "zh-Hant" }] }));
  await assert.rejects(importMemoryAliases(project, "glossary.json"), /MEMORY_SENSITIVE_CONTENT_REJECTED/);
  assert.equal((await queryMemories(project, "執行日志", 5, { mode: "lexical" })).memories[0]?.memory_id, id);
  await writeFile(join(scratch, "outside.json"), "{}");
  await symlink(join(scratch, "outside.json"), join(root, "escape.json"));
  await assert.rejects(importMemoryAliases(project, "escape.json"), /PATH/);
  assert.equal((await readLexicalIndexStatus(project)).ready, true);
}));

test("MCP memory tool contracts return the same not-found error for unknown or cross-project IDs", async () => isolated(async (scratch) => {
  const project = await register(join(scratch, "root"));
  const other = await register(join(scratch, "other"));
  const id = await approved(project, "LedgerKeeper", "The body remains searchable.");
  const foreign = await approved(other, "LedgerKeeper", "Cross-project.");
  assert.ok(getDatabasePath().startsWith(scratch));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js")], cwd: process.cwd(),
    env: { ...process.env as Record<string, string>, CODEPILOT_DATA_DIR: process.env.CODEPILOT_DATA_DIR!, CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS: "0", CODEPILOT_MEMORY_SEMANTIC: "disabled", CODEPILOT_MEMORY_LEXICAL_V2: "1" }, stderr: "pipe",
  });
  const client = new Client({ name: "memory-lexical-test", version: "1" });
  try {
    await client.connect(transport);
    // Assert host discovery as well as direct invocation.
    const { tools } = await client.listTools();
    const queryTool = tools.find(tool => tool.name === "memory_query");
    assert.ok(queryTool);
    const schema = queryTool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    for (const name of ["project_id", "query", "limit", "mode", "query_expansions", "detail"]) {
      assert.ok(schema.properties?.[name], "memory_query schema missing " + name);
    }
    assert.deepEqual(new Set(schema.required), new Set(["project_id", "query"]));
    const getTool = tools.find(tool => tool.name === "memory_get");
    assert.ok(getTool);
    assert.ok(getTool.inputSchema.properties?.memory_id);
    assert.ok(tools.some(tool => tool.name === "memory_review_candidates"));
    const compatible = await client.callTool({ name: "memory_query", arguments: { project_id: project, query: "LedgerKeeper", limit: 1 } });
    assert.equal(compatible.isError, undefined);
    assert.deepEqual((compatible.structuredContent as { data: { memories: Array<{ memory_id: string }> } }).data.memories.map(row => row.memory_id), [id]);
    const tooManyExpansions = await client.callTool({ name: "memory_query", arguments: { project_id: project, query: "LedgerKeeper", mode: "auto", query_expansions: ["one", "two", "three", "four"] } });
    assert.equal(tooManyExpansions.isError, true);
    const hit = await client.callTool({ name: "memory_query", arguments: { project_id: project, query: "LedgerKeeper", mode: "lexical", detail: "summary" } });
    assert.equal(hit.isError, undefined);
    assert.deepEqual((hit.structuredContent as { data: { memories: Array<{ memory_id: string }> } }).data.memories.map((row) => row.memory_id), [id]);
    const expanded = await client.callTool({ name: "memory_query", arguments: { project_id: project, query: "未知帳本管理", mode: "auto", query_expansions: ["LedgerKeeper"] } });
    assert.equal(expanded.isError, undefined);
    const expandedData = (expanded.structuredContent as { data: { memories: Array<{ memory_id: string }>; adaptive: { expansion_count: number; strategy_used: string } } }).data;
    assert.deepEqual(expandedData.memories.map(row => row.memory_id), [id]);
    assert.equal(expandedData.adaptive.expansion_count, 1);
    assert.equal(expandedData.adaptive.strategy_used, "lexical");
    const one = await client.callTool({ name: "memory_get", arguments: { project_id: project, memory_id: id } });
    assert.equal(one.isError, undefined);
    const denied = await client.callTool({ name: "memory_get", arguments: { project_id: project, memory_id: foreign } });
    const unknown = await client.callTool({ name: "memory_get", arguments: { project_id: project, memory_id: "unrecognized-memory" } });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied.structuredContent, unknown.structuredContent);
  } finally { await client.close(); }
}));

test("common credential and structured PII guard covers proposal and index inputs", async () => isolated(async (scratch) => {
  const project = await register(join(scratch, "root"));
  for (const text of [
    '{"password":"fixture-example"}', '{"email":"sample@example.invalid"}', "https://fixture:passwd@example.invalid/api",
    "Bearer abcdefghijklmnop", "Authorization: Basic YWJjZGUtZml4dHVyZQ==", '{"customer_id":548371234}', "eyJtesttest1234.abcdefgh.abcdefgh", "-----BEGIN PRIVATE KEY-----\nsample\n-----END PRIVATE KEY-----",
  ]) {
    assert.notEqual(scrubMemoryText(text), text);
    await assert.rejects(propose(project, "Credentials", text), /MEMORY_SENSITIVE_CONTENT_REJECTED/);
  }
  assert.equal(scrubMemoryText("Basic retrieval can find an approved decision."), "Basic retrieval can find an approved decision.");
  const id = await approved(project, "NORDIC_LEDGER", "Initial.");
  const db = openDatabase();
  try { db.prepare("UPDATE memories SET body = ? WHERE id = ?").run('{"password":"PastSecretFixture"}', id); }
  finally { db.close(); }
  assert.equal((await queryMemories(project, "PastSecretFixture", 5, { mode: "lexical" })).memories.length, 0);
  assert.doesNotMatch((await getMemory(project, id)).body, /PastSecretFixture/);
}));
