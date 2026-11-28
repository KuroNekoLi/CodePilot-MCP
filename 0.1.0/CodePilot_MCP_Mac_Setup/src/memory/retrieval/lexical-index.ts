import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { scrubMemoryText } from "./redaction.js";
import { LEXICAL_INDEX_VERSION, normalizeDocument } from "./normalize.js";

type IndexRow = { id: string; project_id: string; title: string; body: string; source_ref: string };

export function projectToken(projectId: string) {
  return "project" + createHash("sha256").update(projectId).digest("hex");
}

export function syncLexicalIndex(db: Database.Database, projectId: string, limit = 128) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 512) throw new Error("INVALID_MEMORY_INDEX_BATCH");
  const hasPending = db.prepare("SELECT 1 FROM memory_lexical_pending WHERE project_id = ? LIMIT 1");
  if (!hasPending.get(projectId)) return { indexed: 0, ready: true };
  return db.transaction(() => {
    const rows = db.prepare(`SELECT m.id, m.project_id, m.title, m.body, m.source_ref
      FROM memory_lexical_pending p JOIN memories m ON m.id = p.memory_id AND m.project_id = p.project_id
      WHERE p.project_id = ? ORDER BY p.memory_id LIMIT ?`).all(projectId, limit) as IndexRow[];
    const insertState = db.prepare("INSERT INTO memory_lexical_state(memory_id, project_id, index_version) VALUES (?, ?, ?)");
    const insertFts = db.prepare(`INSERT INTO memories_lexical_v2(rowid, title, body, identifiers, aliases, cjk_tokens, project_token, project_id, memory_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertIdentifier = db.prepare("INSERT OR IGNORE INTO memory_identifiers VALUES (?, ?, ?, ?, ?)");
    const removePending = db.prepare("DELETE FROM memory_lexical_pending WHERE memory_id = ? AND project_id = ?");
    const token = projectToken(projectId);
    for (const row of rows) {
      const document = normalizeDocument(scrubMemoryText(row.title), scrubMemoryText(row.body), scrubMemoryText(row.source_ref));
      const state = insertState.run(row.id, projectId, LEXICAL_INDEX_VERSION);
      insertFts.run(state.lastInsertRowid, document.title, document.body, document.identifierTokens, "", document.cjk, token, projectId, row.id);
      for (const entry of document.entries) {
        insertIdentifier.run(projectId, entry.normalized, row.id, entry.field, entry.original);
      }
      removePending.run(row.id, projectId);
    }
    return { indexed: rows.length, ready: !hasPending.get(projectId) };
  }).immediate();
}

export function resetLexicalIndex(db: Database.Database, projectId: string) {
  return db.transaction(() => {
    db.prepare("DELETE FROM memory_lexical_state WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM memories_lexical_v2 WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM memory_lexical_pending WHERE project_id = ?").run(projectId);
    return db.prepare(`INSERT INTO memory_lexical_pending
      SELECT id, project_id FROM memories WHERE project_id = ? AND status IN ('approved','active','stale','superseded')`).run(projectId).changes;
  }).immediate();
}

export function lexicalIndexStatus(db: Database.Database, projectId: string) {
  const migration = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_lexical_state'").get();
  if (!migration) return { ready: false, index_version: null, reason: "migration_required" };
  const counts = db.prepare(`SELECT
    (SELECT count(*) FROM memory_lexical_pending WHERE project_id = @projectId) AS pending,
    (SELECT count(*) FROM memory_lexical_state WHERE project_id = @projectId AND index_version = @version) AS indexed,
    (SELECT count(*) FROM memories WHERE project_id = @projectId AND status IN ('approved','active','stale','superseded')) AS eligible,
    (SELECT count(*) FROM memories_lexical_v2 f LEFT JOIN memory_lexical_state s
        ON s.rowid = f.rowid AND s.memory_id = f.memory_id AND s.project_id = f.project_id
        WHERE f.project_id = @projectId AND s.rowid IS NULL) AS orphan,
    (SELECT count(*) FROM memory_lexical_state s LEFT JOIN memories_lexical_v2 f
        ON s.rowid = f.rowid AND s.memory_id = f.memory_id AND s.project_id = f.project_id
        WHERE s.project_id = @projectId AND f.rowid IS NULL) AS missing`).get({ projectId, version: LEXICAL_INDEX_VERSION }) as
    { pending: number; indexed: number; eligible: number; orphan: number; missing: number };
  return { ready: counts.pending === 0 && counts.indexed === counts.eligible && counts.orphan === 0 && counts.missing === 0, index_version: LEXICAL_INDEX_VERSION, ...counts };
}
