import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase, getDatabasePath } from "../memory/tasks.js";
import { backupMemoryDatabase } from "../memory/decisions.js";
import Database from "better-sqlite3";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { loadSourceSnapshot, saveSourceSnapshot, type SourceSnapshot } from "./store.js";

const evidence = { path: "src/component.ts", sha256: "a".repeat(64), line_start: 2, line_end: 4 };
const snapshot: SourceSnapshot = { source_path: evidence.path, analyzer_version: "fixture-1",
  dependency_complete: false, dependencies: [evidence], endpoints: [{ method: "POST",
    base_variable: "middlewareBaseUrl", route_template: "/twct-api/dcisi/list-dci-otmbp-setting-4002",
    resolution: "resolved", evidence: [evidence] }] };

async function fixture(run: (project: string, root: string) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), "ppi-store-"));
  const prior = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  try {
    const root = join(scratch, "project"); await mkdir(root);
    const request = await requestProjectRegistration(root);
    const project = await approveProjectRegistration(request.request_id, "read_only");
    await run(project.project_id, root);
  } finally {
    if (prior === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = prior;
    await rm(scratch, { recursive: true, force: true });
  }
}

test("snapshot survives a separate process and remains explicitly unvalidated", () => fixture(async project => {
  const saved = await saveSourceSnapshot(project, snapshot);
  const code = `import {loadSourceSnapshot} from ${JSON.stringify(new URL("./store.js", import.meta.url).href)};
    process.stdout.write(JSON.stringify(await loadSourceSnapshot(process.argv[1],process.argv[2])));`;
  const reloaded = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code, project, evidence.path], { encoding: "utf8", env: process.env }));
  assert.deepEqual(reloaded, saved);
  assert.equal(reloaded.cache_state, "UNVALIDATED"); assert.equal(reloaded.validation_state, "UNKNOWN");
}));

test("append-only revisions reject competing writers and retain prior evidence", () => fixture(async project => {
  await saveSourceSnapshot(project, snapshot);
  const results = await Promise.allSettled([saveSourceSnapshot(project, snapshot, 1), saveSourceSnapshot(project, snapshot, 1)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failure = results.find(result => result.status === "rejected") as PromiseRejectedResult;
  assert.match(failure.reason.message, /PPI_CONCURRENT_UPDATE/);
  assert.equal((await loadSourceSnapshot(project, evidence.path))?.revision, 2);
  const db = openDatabase();
  try { assert.equal((db.prepare("SELECT count(*) AS n FROM ppi_source_snapshots").get() as { n: number }).n, 2); }
  finally { db.close(); }
}));

test("project isolation, approval rotation and revocation apply to persisted reads", () => fixture(async (project, root) => {
  await saveSourceSnapshot(project, snapshot);
  const other = join(root, "other"); await mkdir(other);
  const second = await approveProjectRegistration((await requestProjectRegistration(other)).request_id);
  assert.equal(await loadSourceSnapshot(second.project_id, evidence.path), null);
  await assert.rejects(loadSourceSnapshot("not-approved", evidence.path), /PROJECT_NOT_APPROVED/);
  await assert.rejects(saveSourceSnapshot("not-approved", snapshot), /PROJECT_NOT_APPROVED/);
  await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
  assert.equal(await loadSourceSnapshot(project, evidence.path), null);
  await writeFile(join(process.env.CODEPILOT_DATA_DIR!, "registry.json"), JSON.stringify({ requests: [], projects: [] }));
  await assert.rejects(loadSourceSnapshot(project, evidence.path), /PROJECT_NOT_APPROVED/);
}));

test("strict metadata schema rejects secret fields, literal URLs, traversal and oversized results", () => fixture(async project => {
  for (const input of [
    { ...snapshot, password: "secret-sentinel-do-not-store" },
    { ...snapshot, source_path: "../escape" },
    { ...snapshot, source_path: "C:/escape" },
    { ...snapshot, endpoints: [{ ...snapshot.endpoints[0], route_template: "https://user:password@host/api?token=value" }] },
    { ...snapshot, endpoints: [{ ...snapshot.endpoints[0], headers: { Authorization: "secret-sentinel-do-not-store" } }] },
    { ...snapshot, dependencies: Array(501).fill(evidence) },
  ]) await assert.rejects(saveSourceSnapshot(project, input as SourceSnapshot), /PPI_SNAPSHOT_INVALID/);
  await saveSourceSnapshot(project, snapshot);
  assert.equal((await readFile(getDatabasePath())).includes(Buffer.from("secret-sentinel-do-not-store")), false);
  for (const path of ["../escape", "/absolute", "a\\b", "a/./b", "a\0b"]) {
    await assert.rejects(loadSourceSnapshot(project, path), /PPI_PATH_INVALID/);
  }
}));

test("missing or inconsistent evidence and failed updates preserve the last snapshot", () => fixture(async project => {
  const saved = await saveSourceSnapshot(project, snapshot);
  await assert.rejects(saveSourceSnapshot(project, { ...snapshot, dependencies: [{ ...evidence, path: "other.ts" }] }, 1), /PPI_SOURCE_EVIDENCE_REQUIRED/);
  await assert.rejects(saveSourceSnapshot(project, { ...snapshot, dependencies: [{ ...evidence, sha256: "b".repeat(64) }] }, 1), /PPI_EVIDENCE_CONFLICT/);
  assert.deepEqual(await loadSourceSnapshot(project, evidence.path), saved);
}));

test("migration is idempotent and coexists with memory schema", () => fixture(async project => {
  assert.equal(await loadSourceSnapshot(project, evidence.path), null);
  assert.equal(await loadSourceSnapshot(project, evidence.path), null);
  const db = openDatabase();
  try {
    assert.equal((db.prepare("SELECT count(*) AS n FROM ppi_schema_migrations").get() as { n: number }).n, 3);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='tasks'").get());
    db.prepare("INSERT INTO ppi_schema_migrations VALUES (4, datetime('now'))").run();
  } finally { db.close(); }
  await assert.rejects(loadSourceSnapshot(project, evidence.path), /PPI_SCHEMA_VERSION_UNSUPPORTED/);
}));

test("SQLite insertion failure rolls back and the existing online backup includes PPI", () => fixture(async project => {
  const saved = await saveSourceSnapshot(project, snapshot);
  const db = openDatabase();
  try { db.exec(`CREATE TRIGGER ppi_test_failure BEFORE INSERT ON ppi_source_snapshots
    WHEN NEW.revision=2 BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`); } finally { db.close(); }
  await assert.rejects(saveSourceSnapshot(project, snapshot, 1), /PPI_DATABASE_UNAVAILABLE/);
  assert.deepEqual(await loadSourceSnapshot(project, evidence.path), saved);
  const backup = await backupMemoryDatabase();
  const copy = new Database(backup.backup_file, { readonly: true });
  try {
    assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
    assert.equal((copy.prepare("SELECT analysis_id FROM ppi_source_snapshots").get() as { analysis_id: string }).analysis_id, saved.analysis_id);
  } finally { copy.close(); }
}));

test("corrupt database and malformed stored payload fail closed without automatic deletion", () => fixture(async project => {
  await saveSourceSnapshot(project, snapshot);
  const db = openDatabase();
  try { db.prepare("UPDATE ppi_source_snapshots SET snapshot_json='{}'").run(); } finally { db.close(); }
  await assert.rejects(loadSourceSnapshot(project, evidence.path), /PPI_DATABASE_CORRUPT/);
  await writeFile(getDatabasePath(), "corrupt-database-sentinel");
  await assert.rejects(loadSourceSnapshot(project, evidence.path), /PPI_DATABASE_CORRUPT/);
  assert.equal(await readFile(getDatabasePath(), "utf8"), "corrupt-database-sentinel");
}));
