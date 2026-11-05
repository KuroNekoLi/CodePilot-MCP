import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getApprovedProject, resolveProjectFilePath } from "../workspace/registry.js";
import { getDataDirectory } from "../storage.js";
import { getDatabasePath, openDatabase, scrub } from "./tasks.js";

export type MemoryCategory = "decision" | "constraint" | "bug_cause" | "api_fact" | "postman_sync";
export type MemorySourceKind = "user" | "file" | "commit" | "task";
export type MemoryScope = "project" | "branch";

type Revision = { branch: string | null; head: string | null };
type MemoryRow = {
  id: string; project_id: string; category: MemoryCategory; title: string; body: string;
  status: string; confidence: number; sensitivity: "public" | "internal"; source_kind: MemorySourceKind;
  source_ref: string; scope: MemoryScope; branch_scope: string | null; valid_from_sha: string | null;
  last_verified_sha: string | null; supersedes_id: string | null; created_at: string; updated_at: string;
};

export type MemoryEvidenceInput = { path?: string; line_start?: number; line_end?: number; commit_sha?: string; notes?: string };

function revision(root: string): Revision {
  try {
    const run = (args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" } }).trim();
    const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) || null;
    const rawHead = run(["rev-parse", "HEAD"]);
    return { branch, head: /^[a-f0-9]{40,64}$/i.test(rawHead) ? rawHead : null };
  } catch { return { branch: null, head: null }; }
}

function assertNoSecret(value: string): string {
  const clean = scrub(value);
  if (clean !== value) throw new Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  return clean;
}

export async function proposeMemory(input: {
  project_id: string; category: MemoryCategory; title: string; body: string; source_kind: MemorySourceKind;
  source_ref: string; confidence: number; sensitivity: "public" | "internal"; scope: MemoryScope; supersedes_id?: string; evidence?: MemoryEvidenceInput[];
}) {
  const project = await getApprovedProject(input.project_id);
  if (!input.title.trim() || input.title.length > 200 || !input.body.trim() || input.body.length > 4000 || !input.source_ref.trim() || input.source_ref.length > 1000) throw new Error("INVALID_MEMORY_INPUT");
  if (!Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) throw new Error("INVALID_MEMORY_CONFIDENCE");
  const title = assertNoSecret(input.title.trim());
  const body = assertNoSecret(input.body.trim());
  const sourceRef = assertNoSecret(input.source_ref.trim());
  const evidence = input.evidence ?? [];
  if (evidence.length > 20) throw new Error("MEMORY_EVIDENCE_LIMIT_EXCEEDED");
  const checkedEvidence = [] as Array<{ path: string | null; line_start: number | null; line_end: number | null; commit_sha: string | null; file_hash: string | null; evidence_json: string }>;
  for (const item of evidence) {
    const notes = item.notes ? assertNoSecret(item.notes) : "";
    let fileHash: string | null = null;
    if (item.path) {
      const resolved = await resolveProjectFilePath(input.project_id, item.path);
      const fileStat = await stat(resolved.realFile);
      if (fileStat.size > 2 * 1024 * 1024) throw new Error("MEMORY_EVIDENCE_FILE_TOO_LARGE");
      const content = await readFile(resolved.realFile);
      fileHash = createHash("sha256").update(content).digest("hex");
      const lineCount = content.toString("utf8").split("\n").length;
      if (item.line_start !== undefined && item.line_start > lineCount) throw new Error("MEMORY_EVIDENCE_RANGE_OUT_OF_BOUNDS");
      if (item.line_end !== undefined && item.line_end > lineCount) throw new Error("MEMORY_EVIDENCE_RANGE_OUT_OF_BOUNDS");
    }
    if ((item.line_start !== undefined && (!Number.isInteger(item.line_start) || item.line_start < 1)) ||
        (item.line_end !== undefined && (!Number.isInteger(item.line_end) || item.line_end < 1)) ||
        (item.line_start !== undefined && item.line_end !== undefined && item.line_end < item.line_start)) throw new Error("INVALID_MEMORY_EVIDENCE_RANGE");
    if (item.commit_sha !== undefined && !/^[a-f0-9]{40,64}$/i.test(item.commit_sha)) throw new Error("INVALID_MEMORY_EVIDENCE_COMMIT");
    checkedEvidence.push({ path: item.path ?? null, line_start: item.line_start ?? null, line_end: item.line_end ?? null, commit_sha: item.commit_sha ?? null, file_hash: fileHash, evidence_json: JSON.stringify({ notes }) });
  }
  const current = revision(project.canonical_root);
  const id = `m_${randomUUID().replaceAll("-", "")}`;
  const now = new Date().toISOString();
  const db = openDatabase();
  try {
    const transaction = db.transaction(() => {
      if (input.supersedes_id) {
        const prior = db.prepare("SELECT id FROM memories WHERE id = ? AND project_id = ? AND status IN ('approved','active','stale')").get(input.supersedes_id, input.project_id);
        if (!prior) throw new Error("MEMORY_SUPERSESSION_TARGET_INVALID");
      }
      db.prepare(`INSERT INTO memories(id, project_id, category, title, body, status, confidence, sensitivity,
        source_kind, source_ref, scope, branch_scope, valid_from_sha, last_verified_sha, supersedes_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.project_id, input.category, title, body, input.confidence, input.sensitivity, input.source_kind,
          sourceRef, input.scope, input.scope === "branch" ? current.branch : null, current.head, current.head, input.supersedes_id ?? null, now, now);
      db.prepare("INSERT INTO memories_fts(memory_id, project_id, title, body) VALUES (?, ?, ?, ?)").run(id, input.project_id, title, body);
      for (const item of checkedEvidence) db.prepare(`INSERT INTO memory_evidence(id, memory_id, path, line_start, line_end, commit_sha, file_hash, evidence_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), id, item.path, item.line_start, item.line_end, item.commit_sha, item.file_hash, item.evidence_json);
      db.prepare("INSERT INTO memory_events(id, memory_id, project_id, action, actor, occurred_at) VALUES (?, ?, ?, 'proposed', 'mcp', ?)")
        .run(randomUUID(), id, input.project_id, now);
    });
    transaction();
    return { memory_id: id, project_id: input.project_id, category: input.category, title, status: "candidate", source: { kind: input.source_kind, ref: sourceRef }, scope: input.scope, branch: current.branch, commit: current.head, created_at: now };
  } finally { db.close(); }
}

export async function getMemoryCandidate(memoryId: string) {
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM memories WHERE id = ? AND status = 'candidate'").get(memoryId) as MemoryRow | undefined;
    if (!row) throw new Error("MEMORY_CANDIDATE_NOT_FOUND");
    await getApprovedProject(row.project_id);
    return row;
  } finally { db.close(); }
}

export async function getMemoryForReview(memoryId: string) {
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(memoryId) as MemoryRow | undefined;
    if (!row) throw new Error("MEMORY_NOT_FOUND");
    await getApprovedProject(row.project_id);
    return row;
  } finally { db.close(); }
}

export async function reviewMemory(memoryId: string, action: "approve" | "reject" | "deprecate" | "delete", actor = "local-cli") {
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(memoryId) as MemoryRow | undefined;
    if (!row) throw new Error("MEMORY_NOT_FOUND");
    const project = await getApprovedProject(row.project_id);
    const now = new Date().toISOString();
    const current = revision(project.canonical_root);
    const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "stale";
    const transaction = db.transaction(() => {
      if (action === "delete") {
        db.prepare("INSERT INTO audit_events(id, project_id, actor, action, target, decision, metadata_json, occurred_at) VALUES (?, ?, ?, 'memory_delete', ?, 'approved', ?, ?)")
          .run(randomUUID(), row.project_id, actor, memoryId, JSON.stringify({ category: row.category, title_hash: createHash("sha256").update(row.title).digest("hex") }), now);
        db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(memoryId);
        db.prepare("DELETE FROM memories WHERE id = ?").run(memoryId);
        return;
      }
      if (action === "approve") {
        if (row.status !== "candidate") throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        if (Date.now() - Date.parse(row.created_at) > 30 * 24 * 60 * 60 * 1000) throw new Error("MEMORY_CANDIDATE_EXPIRED");
        if (row.scope === "branch" && row.branch_scope !== current.branch) throw new Error("MEMORY_BRANCH_CHANGED");
        if (row.supersedes_id) {
          const prior = db.prepare("SELECT id FROM memories WHERE id = ? AND project_id = ? AND status IN ('approved','active','stale')").get(row.supersedes_id, row.project_id);
          if (!prior) throw new Error("MEMORY_SUPERSESSION_TARGET_INVALID");
          db.prepare("UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, row.supersedes_id);
        }
        db.prepare("UPDATE memories SET status = 'approved', last_verified_sha = ?, updated_at = ? WHERE id = ?").run(current.head, now, memoryId);
      } else {
        if (row.status !== "candidate" && action !== "deprecate") throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        if (action === "deprecate" && !["approved", "active", "stale"].includes(row.status)) throw new Error("MEMORY_REVIEW_TRANSITION_DENIED");
        db.prepare("UPDATE memories SET status = ?, updated_at = ? WHERE id = ?").run(status, now, memoryId);
      }
      db.prepare("INSERT INTO memory_events(id, memory_id, project_id, action, actor, occurred_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), memoryId, row.project_id, action, actor, now);
    });
    transaction();
    return { memory_id: memoryId, project_id: row.project_id, status: action === "delete" ? "deleted" : status, action, reviewed_at: now };
  } finally { db.close(); }
}

export async function exportMemories(projectId: string) {
  await getApprovedProject(projectId);
  const db = openDatabase();
  try {
    const memories = db.prepare("SELECT * FROM memories WHERE project_id = ? ORDER BY created_at").all(projectId) as MemoryRow[];
    return { schema_version: 1, project_id: projectId, exported_at: new Date().toISOString(), memories: memories.map((row) => ({
      memory_id: row.id, category: row.category, title: row.title, body: row.body, status: row.status, confidence: row.confidence,
      sensitivity: row.sensitivity, source: { kind: row.source_kind, ref: row.source_ref }, scope: row.scope, branch_scope: row.branch_scope,
      valid_from_sha: row.valid_from_sha, last_verified_sha: row.last_verified_sha, supersedes_id: row.supersedes_id,
      created_at: row.created_at, updated_at: row.updated_at,
      evidence: db.prepare("SELECT path, line_start, line_end, commit_sha, file_hash, evidence_json FROM memory_evidence WHERE memory_id = ?").all(row.id).map((entry) => ({ ...(entry as Record<string, unknown>), evidence: JSON.parse((entry as { evidence_json: string }).evidence_json) })),
    })) };
  } finally { db.close(); }
}

export async function backupMemoryDatabase() {
  const directory = resolve(getDataDirectory(), "backups");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(directory, `memory-${stamp}.sqlite3`);
  const db = openDatabase();
  try {
    await db.backup(target);
    return { backup_file: target, source_file: getDatabasePath(), created_at: new Date().toISOString() };
  } finally { db.close(); }
}

export async function queryMemories(projectId: string, query: string, limit = 10) {
  if (!query.trim() || query.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("INVALID_MEMORY_QUERY");
  const project = await getApprovedProject(projectId);
  const current = revision(project.canonical_root);
  const terms = query.trim().split(/\s+/).map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
  const db = openDatabase();
  try {
    const rows = db.prepare(`SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts
      JOIN memories m ON m.id = memories_fts.memory_id
      WHERE memories_fts MATCH ? AND memories_fts.project_id = ? AND m.project_id = ?
        AND m.status IN ('approved','active','stale')
      ORDER BY rank, m.updated_at DESC LIMIT ?`).all(terms, projectId, projectId, limit) as Array<MemoryRow & { rank: number }>;
    const memories = rows.map((row) => ({
      memory_id: row.id, category: row.category, title: row.title, body: row.body, status: row.status,
      confidence: row.confidence, sensitivity: row.sensitivity, scope: row.scope, branch_scope: row.branch_scope,
      stale: isStale(row, current),
      stale_reason: staleReason(row, current),
      revision: { valid_from: row.valid_from_sha, last_verified: row.last_verified_sha, current: current.head },
      source: { kind: row.source_kind, ref: row.source_ref }, supersedes_id: row.supersedes_id, updated_at: row.updated_at,
      evidence: db.prepare("SELECT path, line_start, line_end, commit_sha, file_hash, evidence_json FROM memory_evidence WHERE memory_id = ?").all(row.id).map((entry) => ({ ...(entry as Record<string, unknown>), evidence: JSON.parse((entry as { evidence_json: string }).evidence_json) })),
    }));
    const taskEvents = db.prepare(`SELECT task_events_fts.task_id, task_events_fts.seq, task_events_fts.kind, task_events_fts.payload, e.occurred_at
      FROM task_events_fts JOIN task_events e ON e.task_id = task_events_fts.task_id AND e.seq = task_events_fts.seq
      JOIN tasks t ON t.id = task_events_fts.task_id
      WHERE task_events_fts MATCH ? AND task_events_fts.project_id = ? AND t.project_id = ? ORDER BY e.occurred_at DESC LIMIT ?`)
      .all(terms, projectId, projectId, limit).map((entry) => ({ type: "task_event", ...(entry as Record<string, unknown>) }));
    const activityEvents = db.prepare(`SELECT activity_events_fts.event_id, activity_events_fts.kind, activity_events_fts.payload, e.occurred_at
      FROM activity_events_fts JOIN activity_events e ON e.id = activity_events_fts.event_id
      WHERE activity_events_fts MATCH ? AND activity_events_fts.project_id = ? AND e.project_id = ? ORDER BY e.occurred_at DESC LIMIT ?`)
      .all(terms, projectId, projectId, limit).map((entry) => ({ type: "project_event", ...(entry as Record<string, unknown>) }));
    const events = [...taskEvents, ...activityEvents].sort((a, b) => String((b as { occurred_at?: string }).occurred_at ?? "").localeCompare(String((a as { occurred_at?: string }).occurred_at ?? ""))).slice(0, limit);
    return { memories, events };
  } finally { db.close(); }
}

export async function listApprovedMemories(projectId: string, limit = 5) {
  const project = await getApprovedProject(projectId);
  const current = revision(project.canonical_root);
  const db = openDatabase();
  try {
    const rows = db.prepare("SELECT * FROM memories WHERE project_id = ? AND status IN ('approved','active') ORDER BY updated_at DESC LIMIT ?").all(projectId, limit) as MemoryRow[];
    return rows.map((row) => ({ memory_id: row.id, category: row.category, title: row.title, status: row.status, source: { kind: row.source_kind, ref: row.source_ref }, stale: isStale(row, current), stale_reason: staleReason(row, current) }));
  } finally { db.close(); }
}

function staleReason(row: MemoryRow, current: Revision): string | null {
  if (row.status === "stale") return "marked_stale";
  if (row.scope === "branch" && row.branch_scope !== current.branch) return "branch_changed";
  if (["api_fact", "postman_sync", "bug_cause"].includes(row.category) && row.last_verified_sha && current.head && row.last_verified_sha !== current.head) return "source_revision_changed";
  return null;
}

function isStale(row: MemoryRow, current: Revision): boolean { return staleReason(row, current) !== null; }
