import type Database from "better-sqlite3";
import { applyMigration } from "./runner.js";

export const LEXICAL_SCHEMA_VERSION = 9;

export function migrateLexical(db: Database.Database) {
  applyMigration(db, {
    version: LEXICAL_SCHEMA_VERSION,
    apply: (db) => db.exec(`
      CREATE INDEX memory_evidence_memory_v2 ON memory_evidence(memory_id);
      CREATE INDEX memory_events_memory_v2 ON memory_events(memory_id);
      CREATE TABLE memory_lexical_pending (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX memory_lexical_pending_project ON memory_lexical_pending(project_id, memory_id);
      CREATE TABLE memory_lexical_state (
        rowid INTEGER PRIMARY KEY,
        memory_id TEXT NOT NULL UNIQUE REFERENCES memories(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL,
        index_version INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX memory_lexical_state_project ON memory_lexical_state(project_id, memory_id);
      CREATE TABLE memory_identifiers (
        project_id TEXT NOT NULL,
        normalized_identifier TEXT NOT NULL,
        memory_id TEXT NOT NULL REFERENCES memory_lexical_state(memory_id) ON DELETE CASCADE,
        field TEXT NOT NULL CHECK (field IN ('title','body','source_ref')),
        original_identifier TEXT NOT NULL,
        PRIMARY KEY (project_id, normalized_identifier, memory_id, field, original_identifier)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX memory_identifiers_memory ON memory_identifiers(memory_id);
      CREATE TABLE memory_aliases (
        project_id TEXT NOT NULL,
        canonical TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        alias TEXT NOT NULL,
        alias_key TEXT NOT NULL,
        locale TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('approved','disabled')),
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id, canonical_key, alias_key, locale)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX memory_aliases_alias ON memory_aliases(project_id, alias_key, status);
      CREATE VIRTUAL TABLE memories_lexical_v2 USING fts5(
        title, body, identifiers, aliases, cjk_tokens, project_token, project_id UNINDEXED, memory_id UNINDEXED,
        tokenize='unicode61 remove_diacritics 2'
      );
      INSERT INTO memories_lexical_v2(memories_lexical_v2, rank) VALUES('secure-delete', 1);
      CREATE TRIGGER memory_lexical_state_delete BEFORE DELETE ON memory_lexical_state
      BEGIN
        DELETE FROM memories_lexical_v2 WHERE rowid = old.rowid;
      END;
      CREATE TRIGGER memory_lexical_insert AFTER INSERT ON memories
      WHEN new.status IN ('approved','active','stale','superseded')
      BEGIN
        INSERT INTO memory_lexical_pending VALUES (new.id, new.project_id)
          ON CONFLICT(memory_id) DO UPDATE SET project_id = excluded.project_id;
      END;
      CREATE TRIGGER memory_lexical_update AFTER UPDATE OF project_id,title,body,source_ref,status,sensitivity ON memories
      WHEN old.project_id IS NOT new.project_id OR old.title IS NOT new.title OR old.body IS NOT new.body
        OR old.source_ref IS NOT new.source_ref OR old.status IS NOT new.status OR old.sensitivity IS NOT new.sensitivity
      BEGIN
        DELETE FROM memory_lexical_state WHERE memory_id = new.id;
        DELETE FROM memory_lexical_pending WHERE memory_id = new.id;
        INSERT INTO memory_lexical_pending
          SELECT new.id, new.project_id WHERE new.status IN ('approved','active','stale','superseded');
      END;
      INSERT INTO memory_lexical_pending
        SELECT id, project_id FROM memories WHERE status IN ('approved','active','stale','superseded');
    `),
  });
}
