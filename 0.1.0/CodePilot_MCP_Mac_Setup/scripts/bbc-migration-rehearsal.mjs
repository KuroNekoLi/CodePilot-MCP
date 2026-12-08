#!/usr/bin/env node
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const apply = process.argv.includes("--apply");
const startedAt = Date.now();
const inputIsVerifiedSnapshot = process.env.BBC_LEGACY_DB_IS_VERIFIED_SNAPSHOT === "true";
const sourceDb = resolve(process.env.BBC_LEGACY_DB ?? join(homedir(), ".codepilot-mcp/bbc-pipeline.sqlite3"));
const sourceCsv = resolve(process.env.BBC_PROGRESS_CSV ?? join(homedir(), "Desktop/BBCNews_progress.csv"));
const sourceLinks = resolve(process.env.BBC_LINKS_FILE ?? join(homedir(), "Desktop/BBCNews_links.txt"));
const snapshotDir = mkdtempSync(join(tmpdir(), "bbc-coordinator-migration-"));
chmodSync(snapshotDir, 0o700);
const snapshotDb = join(snapshotDir, "bbc-pipeline.sqlite3");
const snapshotCsv = join(snapshotDir, "BBCNews_progress.csv");
const snapshotLinks = join(snapshotDir, "BBCNews_links.txt");

function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function copyStable(source, target) {
  const before = statSync(source), bytes = readFileSync(source), after = statSync(source);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== after.size) throw new Error("BBC_MIGRATION_SOURCE_CHANGED_DURING_SNAPSHOT");
  writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
  return { size_bytes: bytes.length, sha256: sha(bytes) };
}
function parseCsv(text) {
  const rows = []; let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c; }
    else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (quoted) throw new Error("BBC_MIGRATION_CSV_QUOTE_UNCLOSED");
  if (field || row.length) { row.push(field.replace(/\r$/, "")); rows.push(row); }
  const [headers, ...values] = rows;
  if (!headers?.includes("video_id")) throw new Error("BBC_MIGRATION_CSV_VIDEO_ID_MISSING");
  return values.filter(value => value.length).map(value => Object.fromEntries(headers.map((key, i) => [key, value[i] ?? ""])));
}
function noSecretUrl(raw) {
  try { const url = new URL(raw); url.username = ""; url.password = ""; for (const key of [...url.searchParams.keys()]) if (!["v", "t", "list"].includes(key)) url.searchParams.delete(key); return url.toString(); }
  catch { return ""; }
}
function sanitizeHistorical(value, key = "", pathRefs = new Map()) {
  if (/(?:token|credential|password|secret|authorization|private.?key|api.?key)/i.test(key)) return "[redacted]";
  if (Array.isArray(value)) return value.map(item => sanitizeHistorical(item, key, pathRefs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, sanitizeHistorical(child, childKey, pathRefs)]));
  if (typeof value === "string" && (/^(?:\/|[A-Za-z]:\\)/.test(value) || /(?:^|\s)\/Users\//.test(value))) {
    const exact = pathRefs.get(value); if (exact) return exact;
    return `legacy-path://${basename(value)}`;
  }
  return value;
}

let db;
try {
  db = new Database(sourceDb, { readonly: true, fileMustExist: true });
  console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "source_opened", elapsed_ms: Date.now() - startedAt }));
  if (inputIsVerifiedSnapshot) {
    const sourceIntegrity = db.pragma("integrity_check");
    if (sourceIntegrity.length !== 1 || sourceIntegrity[0].integrity_check !== "ok") throw new Error("BBC_MIGRATION_SQLITE_INPUT_INTEGRITY_FAILED");
    copyStable(sourceDb, snapshotDb);
  } else await db.backup(snapshotDb);
  console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "sqlite_snapshot_complete", elapsed_ms: Date.now() - startedAt }));
  chmodSync(snapshotDb, 0o600);
  db.close(); db = null;
  const csv = copyStable(sourceCsv, snapshotCsv), linksMeta = copyStable(sourceLinks, snapshotLinks);
  console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "text_sources_copied", elapsed_ms: Date.now() - startedAt }));
  const manifest = { snapshot_id: randomUUID(), captured_at: new Date().toISOString(), sqlite: { source: "bbc-pipeline.sqlite3", consistent_online_backup: true, snapshot_method: inputIsVerifiedSnapshot ? "stable-copy-of-verified-online-backup" : "sqlite-online-backup", integrity_check: "pending" }, csv, links: linksMeta, global_atomicity: "SQLite is an online consistent backup; CSV and links are each copied only after a stable-file check, not an atomic cross-file snapshot." };
  db = new Database(snapshotDb, { readonly: true, fileMustExist: true });
  const integrity = db.pragma("integrity_check");
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") throw new Error("BBC_MIGRATION_SQLITE_INTEGRITY_FAILED");
  manifest.sqlite.integrity_check = "ok";
  const records = db.prepare("SELECT * FROM bbc_pipeline_jobs ORDER BY video_id").all();
  const eventCounts = new Map(db.prepare("SELECT video_id,event_type,COUNT(*) AS count FROM bbc_pipeline_events GROUP BY video_id,event_type").all().map(row => [`${row.video_id}\0${row.event_type}`, row.count]));
  const eventCountsByVideo = new Map();
  for (const [key, count] of eventCounts) {
    const separator = key.indexOf("\0"), videoId = key.slice(0, separator), eventType = key.slice(separator + 1);
    let counts = eventCountsByVideo.get(videoId);
    if (!counts) eventCountsByVideo.set(videoId, counts = new Map());
    counts.set(eventType, count);
  }
  const eventsByVideo = new Map();
  for (const event of db.prepare("SELECT event_id,video_id,event_type,payload_json,occurred_at FROM bbc_pipeline_events ORDER BY occurred_at,event_id").all()) {
    let events = eventsByVideo.get(String(event.video_id)); if (!events) eventsByVideo.set(String(event.video_id), events = []);
    events.push({ event_id: event.event_id, type: event.event_type, occurred_at: event.occurred_at, payload: sanitizeHistorical(JSON.parse(event.payload_json)) });
  }
  console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "source_loaded", elapsed_ms: Date.now() - startedAt, jobs: records.length, events: eventsByVideo.size }));
  const byId = new Map(records.map(row => [String(row.video_id), row]));
  const csvRows = parseCsv(readFileSync(snapshotCsv, "utf8"));
  const csvById = new Map(csvRows.map(row => [String(row.video_id), row]));
  const urlById = new Map();
  for (const match of readFileSync(snapshotLinks, "utf8").matchAll(/https?:\/\/[^\s,]+/g)) {
    try { const url = new URL(match[0]); const id = url.searchParams.get("v"); if (id && !urlById.has(id)) urlById.set(id, noSecretUrl(url.toString())); } catch {}
  }
  const ids = new Set([...byId.keys(), ...csvById.keys(), ...urlById.keys()]);
  const jobs = [...ids].sort().map(videoId => {
    const old = byId.get(videoId), csvRow = csvById.get(videoId);
    // Link-only rows have no local ledger, CSV, checkpoint or artifact evidence, so they
    // are safe to leave pending for normal discovery/claim. Anything with legacy state
    // remains isolated until its receipts and files are reconciled on a worker.
    const classification = old || csvRow ? "RECONCILE_REQUIRED" : "UNPROCESSED_LINK_ONLY";
    const safeTitle = String(old?.title || videoId).slice(0, 500);
    const checkpointJson = old?.checkpoint_json ? JSON.parse(old.checkpoint_json) : {};
    const artifactMeta = [
      ["media", old?.media_path, old?.media_hash],
      ["subtitle", old?.subtitle_path, old?.subtitle_hash],
      ["learning_content", old?.learning_content_path, old?.learning_content_hash],
    ].filter(([, path]) => path).map(([type, path, hash]) => ({ type, source_basename: basename(String(path)), sha256: typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : null }));
    const pathRefs = new Map();
    for (const [type, path, hash] of [["media", old?.media_path, old?.media_hash], ["subtitle", old?.subtitle_path, old?.subtitle_hash], ["learning_content", old?.learning_content_path, old?.learning_content_hash]]) {
      if (typeof path === "string") pathRefs.set(path, typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? `legacy-artifact://${type}/sha256/${hash}` : `legacy-artifact://${type}/${basename(path)}`);
    }
    const historicalCheckpoint = sanitizeHistorical(checkpointJson, "", pathRefs);
    const historicalCsv = sanitizeHistorical(csvRow ?? {}, "", pathRefs);
    if (typeof historicalCsv.url === "string") historicalCsv.url = noSecretUrl(historicalCsv.url);
    const provenance = {
      source_record_sha256: sha(JSON.stringify({ videoId, old, csvRow, source_url: old?.source_url || urlById.get(videoId) || "" })),
      legacy_video_id: videoId,
      legacy_stage: old?.current_stage ?? null,
      legacy_status: old?.stage_status ?? null,
      legacy_retry_count: old?.retry_count ?? null,
      legacy_firebase_sync_status: old?.firebase_sync_status ?? null,
      legacy_quality_review_status: old?.quality_review_status ?? null,
      legacy_updated_at: old?.updated_at ?? null,
      csv_status: csvRow?.status ?? null,
      historical_event_counts: Object.fromEntries(eventCountsByVideo.get(videoId) ?? []),
      checkpoint_field_names: Object.keys(checkpointJson).sort(),
      historical_artifact_metadata: artifactMeta,
      legacy_csv_row: historicalCsv,
      historical_checkpoint: historicalCheckpoint,
      historical_events: eventsByVideo.get(videoId) ?? [],
      migration_classification: classification,
      reconciliation_required: classification !== "UNPROCESSED_LINK_ONLY",
      completion_claimed: false,
    };
    const title = safeTitle || videoId;
    return { job_key: videoId, title, checkpoint: { source_url: noSecretUrl(String(old?.source_url || urlById.get(videoId) || "")), migration_provenance: provenance } };
  });
  const csvIds = new Set(csvById.keys()), ledgerIds = new Set(byId.keys()), linkIds = new Set(urlById.keys());
  const summary = {
    snapshot_id: manifest.snapshot_id,
    source: { ledger_jobs: records.length, ledger_events: db.prepare("SELECT COUNT(*) AS n FROM bbc_pipeline_events").get().n, csv_rows: csvRows.length, unique_link_video_ids: linkIds.size, union_video_ids: ids.size },
    differences: { csv_only: [...csvIds].filter(id => !ledgerIds.has(id)).length, ledger_only: [...ledgerIds].filter(id => !csvIds.has(id)).length, link_only: [...linkIds].filter(id => !ledgerIds.has(id)).length },
    migration: {
      planned_jobs: jobs.length,
      initially_pending_for_reconciliation: jobs.filter(job => job.checkpoint.migration_provenance.reconciliation_required).length,
      safely_claimable_unprocessed_link_only: jobs.filter(job => !job.checkpoint.migration_provenance.reconciliation_required).length,
      completion_claimed: 0, media_bytes_uploaded: 0, historical_checkpoint_and_event_metadata_included: true, resumable: true,
    },
    consistency: manifest.global_atomicity,
    snapshot_manifest: manifest,
  };
  console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "jobs_prepared", elapsed_ms: Date.now() - startedAt, planned_jobs: jobs.length }));
  const base = (process.env.COORDINATOR_URL ?? "").replace(/\/$/, ""), adminToken = process.env.COORDINATOR_ADMIN_TOKEN ?? "", workerToken = process.env.COORDINATOR_WORKER_TOKEN ?? "";
  if (apply) {
    if (!base || adminToken.length < 32 || workerToken.length < 32) throw new Error("BBC_MIGRATION_APPLY_REQUIRES_COORDINATOR_URL_AND_SCOPED_CREDENTIALS");
    if (!process.env.COORDINATOR_MIGRATION_WORKER_ID) throw new Error("BBC_MIGRATION_APPLY_REQUIRES_WORKER_ID_FOR_REVOCATION");
    const u = new URL(base); if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "::1"].includes(u.hostname)) throw new Error("BBC_MIGRATION_HTTPS_REQUIRED");
    const get = async offset => {
      const res = await fetch(`${base}/api/v1/admin/jobs?workflow_id=bbc-pipeline-v1&limit=500&offset=${offset}`, { headers: { "x-coordinator-admin-token": adminToken } });
      if (!res.ok) throw new Error(`BBC_MIGRATION_LIST_FAILED_${res.status}`); return (await res.json()).jobs;
    };
    const existing = new Map();
    for (let offset = 0;; offset += 500) { const batch = await get(offset); for (const job of batch) existing.set(/^bbc-[A-Za-z0-9_-]{11}$/.test(job.job_key)?job.job_key.slice(4):job.job_key, job); if (batch.length < 500) break; }
    console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "target_read", elapsed_ms: Date.now() - startedAt, existing_jobs: existing.size }));
    const conflicts = jobs.filter(job => existing.has(job.job_key) && existing.get(job.job_key).checkpoint?.migration_provenance?.source_record_sha256 !== job.checkpoint.migration_provenance.source_record_sha256);
    const conflictsSet = new Set(conflicts.map(job => job.job_key));
    const missing = jobs.filter(job => !existing.has(job.job_key) && !conflictsSet.has(job.job_key));
    summary.differences.target_source_conflicts = conflicts.length;
    let batch = [], batchBytes = 0, imported = 0;
    const submit = async items => {
      if (!items.length) return;
      const body = { jobs: items.map(job => ({ ...job, stage: "DISCOVERY", max_attempts: 1 })) };
      const key = `migration-${sha(JSON.stringify(body)).slice(0, 48)}`;
      const res = await fetch(`${base}/api/v1/workflows/bbc-pipeline-v1/jobs`, { method: "POST", headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`BBC_MIGRATION_BATCH_FAILED_${imported}_${res.status}`);
      imported += items.length;
      if (imported % 250 < items.length || imported === missing.length) console.error("BBC_MIGRATION_PROGRESS " + JSON.stringify({ stage: "import_batches", elapsed_ms: Date.now() - startedAt, imported, total: missing.length }));
    };
    for (const job of missing) {
      const size = Buffer.byteLength(JSON.stringify(job));
      if (batch.length >= 25 || (batch.length && batchBytes + size > 180_000)) { await submit(batch); batch = []; batchBytes = 0; }
      if (size > 180_000) throw new Error("BBC_MIGRATION_JOB_EXCEEDS_SAFE_REQUEST_SIZE");
      batch.push(job); batchBytes += size;
    }
    await submit(batch);
    summary.migration.imported_new = imported;
    summary.migration.already_present = jobs.length - missing.length - conflicts.length;
    const migrationWorkerId = process.env.COORDINATOR_MIGRATION_WORKER_ID;
    const revoked = await fetch(`${base}/api/v1/admin/workers/${encodeURIComponent(migrationWorkerId)}`, { method: "DELETE", headers: { "x-coordinator-admin-token": adminToken } });
    if (!revoked.ok) throw new Error(`BBC_MIGRATION_WORKER_REVOCATION_FAILED_${revoked.status}`);
    summary.migration.migration_worker_revoked = true;
  }
  writeFileSync(join(snapshotDir, "migration-manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  writeFileSync(join(snapshotDir, "migration-report.json"), JSON.stringify(summary, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry_run", ...summary, private_report_dir: snapshotDir }));
} finally { db?.close(); }
