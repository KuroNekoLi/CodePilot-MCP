import type Database from "better-sqlite3";
import { applyMigration } from "./runner.js";

export const EVIDENCE_SCHEMA_VERSION = 11;

export function migrateEvidence(db: Database.Database) {
  applyMigration(db, { version: EVIDENCE_SCHEMA_VERSION, apply: (db) => db.exec(`
    ALTER TABLE memory_evidence ADD COLUMN evidence_type TEXT;
    ALTER TABLE memory_evidence ADD COLUMN locator_json TEXT;
    ALTER TABLE memory_evidence ADD COLUMN fingerprint_algorithm TEXT;
    ALTER TABLE memory_evidence ADD COLUMN fingerprint TEXT;
    ALTER TABLE memory_evidence ADD COLUMN observed_at TEXT;
    ALTER TABLE memory_evidence ADD COLUMN expires_at TEXT;
    ALTER TABLE memory_evidence ADD COLUMN verification_method TEXT;
    ALTER TABLE memory_evidence ADD COLUMN schema_version INTEGER;
    UPDATE memory_evidence SET evidence_type='source_code', fingerprint_algorithm='sha256', fingerprint=file_hash,
      verification_method='file_sha256', schema_version=1
      WHERE path IS NOT NULL AND length(file_hash)=64 AND file_hash NOT GLOB '*[^0-9a-f]*';
    CREATE TABLE memory_evidence_verifications (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      evidence_id TEXT NOT NULL REFERENCES memory_evidence(id) ON DELETE CASCADE,
      checked_at TEXT NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('unchanged','changed','missing','unavailable','expired','unsupported','verified_observation')),
      reason TEXT NOT NULL, fingerprint TEXT, method TEXT NOT NULL, verifier_version INTEGER NOT NULL, revision TEXT,
      actor TEXT NOT NULL
    ) STRICT;
    CREATE INDEX memory_verifications_project_memory ON memory_evidence_verifications(project_id,memory_id,checked_at DESC);
    CREATE INDEX memory_verifications_evidence ON memory_evidence_verifications(evidence_id,checked_at DESC);
    CREATE TRIGGER memory_verifications_no_update BEFORE UPDATE ON memory_evidence_verifications
    BEGIN SELECT RAISE(ABORT,'MEMORY_VERIFICATION_APPEND_ONLY'); END;
    CREATE TRIGGER memory_verifications_scope BEFORE INSERT ON memory_evidence_verifications
    WHEN NOT EXISTS (SELECT 1 FROM memories m JOIN memory_evidence e ON e.memory_id=m.id
      WHERE m.project_id=new.project_id AND m.id=new.memory_id AND e.id=new.evidence_id)
    BEGIN SELECT RAISE(ABORT,'MEMORY_VERIFICATION_SCOPE_MISMATCH'); END;
  `) });
}
