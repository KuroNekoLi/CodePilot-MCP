import type Database from "better-sqlite3";
import { applyMigration } from "./runner.js";

export const SEMANTIC_SCHEMA_VERSION = 10;

export function migrateSemantic(db: Database.Database) {
  applyMigration(db, { version: SEMANTIC_SCHEMA_VERSION, apply: (db) => db.exec(`
    CREATE TABLE memory_embedding_models (
      project_id TEXT NOT NULL, model_id TEXT NOT NULL, model_revision TEXT NOT NULL, normalization_version INTEGER NOT NULL,
      dimension INTEGER NOT NULL CHECK(dimension BETWEEN 1 AND 2048), created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, model_id, model_revision, normalization_version)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE embedding_jobs (
      project_id TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL, model_revision TEXT NOT NULL, normalization_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','running','ready','retry','failed')),
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
      lease TEXT, content_hash TEXT, last_error_class TEXT, chunk_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id, memory_id, model_id, model_revision, normalization_version),
      FOREIGN KEY(project_id, model_id, model_revision, normalization_version)
        REFERENCES memory_embedding_models(project_id, model_id, model_revision, normalization_version) ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX embedding_jobs_scan ON embedding_jobs(project_id, model_id, model_revision, normalization_version, status, next_attempt, memory_id);
    CREATE INDEX embedding_jobs_memory ON embedding_jobs(memory_id);
    CREATE TABLE memory_embedding_chunks (
      project_id TEXT NOT NULL, memory_id TEXT NOT NULL, chunk_id INTEGER NOT NULL CHECK(chunk_id >= 0),
      model_id TEXT NOT NULL, model_revision TEXT NOT NULL, normalization_version INTEGER NOT NULL,
      content_hash TEXT NOT NULL, dimension INTEGER NOT NULL CHECK(dimension BETWEEN 1 AND 2048),
      vector BLOB NOT NULL CHECK(length(vector) = dimension * 4), created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, memory_id, model_id, model_revision, normalization_version, chunk_id),
      FOREIGN KEY(project_id, memory_id, model_id, model_revision, normalization_version)
        REFERENCES embedding_jobs(project_id, memory_id, model_id, model_revision, normalization_version) ON DELETE CASCADE
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER embedding_memory_insert AFTER INSERT ON memories
    WHEN new.status IN ('approved','active')
    BEGIN
      INSERT INTO embedding_jobs(project_id,memory_id,model_id,model_revision,normalization_version,status)
      SELECT new.project_id,new.id,model_id,model_revision,normalization_version,'pending'
      FROM memory_embedding_models WHERE project_id = new.project_id;
    END;
    CREATE TRIGGER embedding_memory_update AFTER UPDATE OF title,body,status,project_id,sensitivity ON memories
    WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.status IS NOT new.status
      OR old.project_id IS NOT new.project_id OR old.sensitivity IS NOT new.sensitivity
    BEGIN
      DELETE FROM embedding_jobs WHERE memory_id = old.id;
      INSERT INTO embedding_jobs(project_id,memory_id,model_id,model_revision,normalization_version,status)
      SELECT new.project_id,new.id,model_id,model_revision,normalization_version,'pending'
      FROM memory_embedding_models WHERE project_id = new.project_id AND new.status IN ('approved','active');
    END;
  `) });
}
