import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, lstatSync, openSync, closeSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { getApprovedProject, type ApprovedProject } from "../workspace/registry.js";
import { getDataDirectory } from "../storage.js";
import { migrateRelations } from "./migrations/relations.js";
import { migrateEvidence } from "./migrations/evidence.js";
import { migrateSemantic } from "./migrations/semantic.js";
import { migrateLexical } from "./migrations/lexical.js";
import { MEMORY_SCHEMA_MAX } from "./safety.js";
import { applyMigration } from "./migrations/runner.js";

export type TaskStatus = "IN_PROGRESS" | "COMPLETED" | "BLOCKED" | "CANCELLED";
export type TaskMode = "inspect" | "implement" | "diagnose";

type TaskRow = {
  id: string;
  project_id: string;
  root_identity: string;
  goal: string;
  mode: TaskMode;
  status: TaskStatus;
  starting_branch: string | null;
  starting_head: string | null;
  next_action: string | null;
  created_at: string;
  updated_at: string;
};

type EventRow = { seq: number; kind: string; payload_json: string; occurred_at: string };

export function getDatabasePath(): string {
  const directory = getDataDirectory();
  return resolve(directory, "memory.sqlite3");
}

function databasePath(): string {
  const path = getDatabasePath();
  mkdirSync(resolve(path, ".."), { recursive: true, mode: 0o700 });
  // Create owner-only before SQLite can open it, including on a permissive umask.
  try {closeSync(openSync(path,"wx",0o600));}
  catch(error){if((error as {code?:string}).code!=="EEXIST")throw error;}
  for(const file of [path,path+"-wal",path+"-shm"]){
    try{
      const info=lstatSync(file);
      if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1)throw Error("MEMORY_DATABASE_PATH_UNSAFE");
      if(process.platform!=="win32"&&(info.mode&0o077)!==0)chmodSync(file,0o600);
    }catch(error){if(file===path||(error as {code?:string}).code!=="ENOENT")throw error;}
  }
  return path;
}

export function openDatabase(): Database.Database {
  // SQLite can reject concurrent first-time WAL initialization immediately
  // despite busy_timeout. Retry the whole idempotent migration/open sequence,
  // with a bounded overall retry window, only for lock contention.
  const deadline=Date.now()+5000;
  for(;;){
    try{return openDatabaseOnce();}
    catch(error){
      const code=(error as {code?:string}).code??"";
      if(!/^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(code)||Date.now()>=deadline)throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(50,Math.max(1,deadline-Date.now())));
    }
  }
}
function openDatabaseOnce(): Database.Database {
  const db = new Database(databasePath(), { timeout: 5000 });
  try {
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations' AND type='table'").get() &&
      db.prepare("SELECT 1 FROM schema_migrations WHERE version>? LIMIT 1").get(MEMORY_SCHEMA_MAX))throw Error("MEMORY_DATABASE_NEWER_SCHEMA");
    db.pragma("busy_timeout = 5000");
    if(db.pragma("journal_mode",{simple:true})!=="wal")db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("secure_delete = ON");
    db.pragma("busy_timeout = 5000");
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
    ) STRICT`);
    // Historical versions 1–4 describe one baseline schema. If v4 is present,
    // all of its preceding tables were created by the legacy initializer.
    applyMigration(db, { version: 4, apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          root_identity TEXT NOT NULL,
          goal TEXT NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('inspect','implement','diagnose')),
          status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','COMPLETED','BLOCKED','CANCELLED')),
          starting_branch TEXT,
          starting_head TEXT,
          next_action TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS tasks_project_updated ON tasks(project_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS task_events (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          PRIMARY KEY (task_id, seq)
        ) STRICT;
        INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'));
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('decision','constraint','bug_cause','api_fact','postman_sync')),
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('candidate','approved','active','stale','superseded','rejected')),
          confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
          sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public','internal')),
          source_kind TEXT NOT NULL CHECK (source_kind IN ('user','file','commit','task')),
          source_ref TEXT NOT NULL,
          scope TEXT NOT NULL CHECK (scope IN ('project','branch')),
          branch_scope TEXT,
          valid_from_sha TEXT,
          last_verified_sha TEXT,
          supersedes_id TEXT REFERENCES memories(id),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS memories_project_status_updated ON memories(project_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS memories_project_branch ON memories(project_id, branch_scope, status);
        CREATE TABLE IF NOT EXISTS memory_evidence (
          id TEXT PRIMARY KEY,
          memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          path TEXT,
          line_start INTEGER,
          line_end INTEGER,
          commit_sha TEXT,
          file_hash TEXT,
          evidence_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memory_events (
          id TEXT PRIMARY KEY,
          memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          occurred_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS activity_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          occurred_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS audit_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          target TEXT NOT NULL,
          decision TEXT NOT NULL,
          metadata_json TEXT NOT NULL,
          occurred_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS graph_index_state (
          project_id TEXT PRIMARY KEY,
          root_identity TEXT NOT NULL,
          branch TEXT NOT NULL,
          head TEXT NOT NULL,
          working_tree_sha256 TEXT NOT NULL,
          indexed_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS activity_events_project_time ON activity_events(project_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS activity_events_task_time ON activity_events(task_id, occurred_at DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, project_id UNINDEXED, title, body, tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS task_events_fts USING fts5(task_id UNINDEXED, project_id UNINDEXED, seq UNINDEXED, kind, payload, tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS activity_events_fts USING fts5(event_id UNINDEXED, project_id UNINDEXED, kind, payload, tokenize='unicode61');
        INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, datetime('now'));
        INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, datetime('now'));
      `);
    } });
    applyMigration(db, { version: 5, apply: (db) => {
      const taskColumns = db.pragma("table_info(tasks)") as Array<{ name: string }>;
      if (!taskColumns.some((column) => column.name === "next_action")) db.exec("ALTER TABLE tasks ADD COLUMN next_action TEXT");
    } });
    applyMigration(db, { version: 6, apply: (db) => {
      db.exec(`INSERT INTO task_events_fts(task_id, project_id, seq, kind, payload)
        SELECT e.task_id, t.project_id, e.seq, e.kind, e.payload_json FROM task_events e JOIN tasks t ON t.id = e.task_id`);
      db.exec(`INSERT INTO activity_events_fts(event_id, project_id, kind, payload)
        SELECT id, project_id, kind, payload_json FROM activity_events`);
    } });
    migrateLexical(db);
    migrateSemantic(db);
    migrateEvidence(db);
    migrateRelations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function gitIdentity(project: ApprovedProject): { branch: string | null; head: string | null } {
  try {
    const git = (args: string[]) => execFileSync("git", ["-C", project.canonical_root, ...args], {
      encoding: "utf8", timeout: 3000, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const rawBranch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = rawBranch.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) || null;
    const rawHead = git(["rev-parse", "HEAD"]);
    const head = /^[a-f0-9]{40,64}$/i.test(rawHead) ? rawHead : null;
    return { branch: branch || null, head: head || null };
  } catch {
    return { branch: null, head: null };
  }
}

export function scrub(value: string): string {
  return value
    .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"']+/ig, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|client[_-]?secret|secret)\s*[:=]\s*)[^\s,;"']+/ig, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
}

export async function recordProjectEvent(projectId: string, kind: string, payload: unknown): Promise<void> {
  const project = await getApprovedProject(projectId);
  const now = new Date().toISOString();
  const safePayload = scrub(JSON.stringify(payload)).slice(0, 8000);
  const db = openDatabase();
  try {
    const active = db.prepare("SELECT id FROM tasks WHERE project_id = ? AND root_identity = ? AND status = 'IN_PROGRESS' ORDER BY updated_at DESC LIMIT 2").all(projectId, project.canonical_root) as Array<{ id: string }>;
    const id = randomUUID();
    if (active.length === 1 && active[0]) {
      addEvent(db, active[0].id, `tool_${kind}`, JSON.parse(safePayload) as unknown, now);
    } else {
      db.prepare("INSERT INTO activity_events(id, project_id, task_id, kind, payload_json, occurred_at) VALUES (?, ?, NULL, ?, ?, ?)")
        .run(id, projectId, kind, safePayload, now);
      db.prepare("INSERT INTO activity_events_fts(event_id, project_id, kind, payload) VALUES (?, ?, ?, ?)").run(id, projectId, kind, safePayload);
    }
  } finally { db.close(); }
}

export function saveGraphIndexState(state: { projectId: string; root: string; branch: string; head: string; workingTreeSha256: string }): void {
  const db = openDatabase();
  try {
    db.prepare(`INSERT INTO graph_index_state(project_id, root_identity, branch, head, working_tree_sha256, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET root_identity=excluded.root_identity, branch=excluded.branch,
      head=excluded.head, working_tree_sha256=excluded.working_tree_sha256, indexed_at=excluded.indexed_at`)
      .run(state.projectId, state.root, state.branch, state.head, state.workingTreeSha256, new Date().toISOString());
  } finally { db.close(); }
}

export function getGraphIndexState(projectId: string, root: string) {
  const db = openDatabase();
  try {
    return db.prepare(`SELECT branch, head, working_tree_sha256, indexed_at FROM graph_index_state
      WHERE project_id = ? AND root_identity = ?`).get(projectId, root) as {
        branch: string; head: string; working_tree_sha256: string; indexed_at: string;
      } | undefined;
  } finally { db.close(); }
}

function addEvent(db: Database.Database, taskId: string, kind: string, payload: unknown, at: string): void {
  const next = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM task_events WHERE task_id = ?").get(taskId) as { seq: number };
  const payloadJson = JSON.stringify(payload);
  db.prepare("INSERT INTO task_events(task_id, seq, kind, payload_json, occurred_at) VALUES (?, ?, ?, ?, ?)")
    .run(taskId, next.seq, kind, payloadJson, at);
  const task = db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as { project_id: string } | undefined;
  if (task) db.prepare("INSERT INTO task_events_fts(task_id, project_id, seq, kind, payload) VALUES (?, ?, ?, ?, ?)").run(taskId, task.project_id, next.seq, kind, payloadJson);
}

export async function beginTask(projectId: string, goal: string, mode: TaskMode) {
  if (!goal.trim() || goal.length > 2000) throw new Error("INVALID_TASK_GOAL");
  const project = await getApprovedProject(projectId);
  const { branch, head } = gitIdentity(project);
  const id = `t_${randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  const db = openDatabase();
  try {
    const insert = db.transaction(() => {
      db.prepare(`INSERT INTO tasks(id, project_id, root_identity, goal, mode, status,
        starting_branch, starting_head, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?, ?, ?)`)
        .run(id, projectId, project.canonical_root, scrub(goal), mode, branch, head, now, now);
      addEvent(db, id, "task_started", { goal: scrub(goal), mode, branch, head }, now);
    });
    insert();
    return { task_id: id, project_id: projectId, goal: scrub(goal), mode, state: "IN_PROGRESS", branch, head, next_action: null, created_at: now };
  } finally {
    db.close();
  }
}

export async function updateTask(projectId: string, taskId: string, status: TaskStatus, summary: string, nextAction?: string) {
  if (summary.length > 1000) throw new Error("TASK_UPDATE_TOO_LARGE");
  if (nextAction !== undefined && nextAction.length > 1000) throw new Error("TASK_NEXT_ACTION_TOO_LARGE");
  const project = await getApprovedProject(projectId);
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM tasks WHERE id = ? AND project_id = ?").get(taskId, projectId) as TaskRow | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND");
    if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    if (row.status === "COMPLETED" || row.status === "CANCELLED" || (row.status === "BLOCKED" && status !== "IN_PROGRESS" && status !== "CANCELLED")) {
      throw new Error("TASK_STATE_TRANSITION_DENIED");
    }
    const now = new Date().toISOString();
    const safeSummary = scrub(summary);
    const safeNextAction = nextAction === undefined ? undefined : scrub(nextAction);
    const transaction = db.transaction(() => {
      if (safeNextAction === undefined) db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, now, taskId);
      else db.prepare("UPDATE tasks SET status = ?, next_action = ?, updated_at = ? WHERE id = ?").run(status, safeNextAction, now, taskId);
      addEvent(db, taskId, "task_updated", { status, summary: safeSummary, ...(safeNextAction === undefined ? {} : { next_action: safeNextAction }) }, now);
    });
    transaction();
    return { task_id: taskId, project_id: projectId, state: status, summary: safeSummary, next_action: safeNextAction ?? row.next_action, updated_at: now };
  } finally {
    db.close();
  }
}

export async function resumeTask(projectId: string, taskId?: string) {
  const project = await getApprovedProject(projectId);
  const { branch, head } = gitIdentity(project);
  const db = openDatabase();
  try {
    const row = (taskId
      ? db.prepare("SELECT * FROM tasks WHERE id = ? AND project_id = ?").get(taskId, projectId)
      : db.prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1").get(projectId)) as TaskRow | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND");
    if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    const events = db.prepare("SELECT seq, kind, payload_json, occurred_at FROM task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 5")
      .all(row.id) as EventRow[];
    return {
      task_id: row.id, project_id: row.project_id, goal: row.goal, mode: row.mode, state: row.status,
      starting_revision: { branch: row.starting_branch, head: row.starting_head },
      current_revision: { branch, head },
      stale: row.starting_branch !== branch || row.starting_head !== head,
      events: events.reverse().map((event) => ({ seq: event.seq, kind: event.kind, payload: JSON.parse(event.payload_json) as unknown, occurred_at: event.occurred_at })),
      next_action: row.next_action,
      updated_at: row.updated_at,
    };
  } finally {
    db.close();
  }
}

export async function assertRunnableTask(projectId: string, taskId: string): Promise<void> {
  const project = await getApprovedProject(projectId);
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT root_identity, status FROM tasks WHERE id = ? AND project_id = ?").get(taskId, projectId) as { root_identity: string; status: TaskStatus } | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND");
    if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    if (row.status !== "IN_PROGRESS") throw new Error("TASK_NOT_RUNNABLE");
  } finally {
    db.close();
  }
}
