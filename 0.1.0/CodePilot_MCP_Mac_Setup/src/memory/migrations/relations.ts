import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { applyMigration } from "./runner.js";
export const RELATION_SCHEMA_VERSION = 12;
export function syncSupersession(db: Database.Database, projectId?: string) {
  const rows = db.prepare(`SELECT a.id AS from_id,b.id AS to_id,a.project_id,e.id AS event_id,e.actor,e.occurred_at
    FROM memories a JOIN memories b ON b.id=a.supersedes_id AND b.project_id=a.project_id AND b.scope=a.scope AND b.branch_scope IS a.branch_scope
    JOIN memory_events e ON e.memory_id=a.id AND e.project_id=a.project_id AND e.action='approve'
    WHERE a.status IN ('approved','active','stale','superseded') AND b.status='superseded'
    AND a.id<>b.id AND (? IS NULL OR a.project_id=?) ORDER BY e.occurred_at,e.id`).all(projectId??null,projectId??null) as Array<{from_id:string;to_id:string;project_id:string;event_id:string;actor:string;occurred_at:string}>;
  for (const r of rows) {
    const id="rel_"+createHash("sha256").update(JSON.stringify([r.project_id,r.from_id,r.to_id,"supersedes"])).digest("hex").slice(0,32);
    const inserted=db.prepare(`INSERT OR IGNORE INTO memory_relations(id,project_id,from_memory_id,to_memory_id,relation_type,status,confidence,source_kind,source_ref,evidence_json,created_at,updated_at,reviewed_at,reviewed_by)
      VALUES(?,?,?,?,'supersedes','approved',1,'lifecycle',?,'[]',?,?,?,?)`).run(id,r.project_id,r.from_id,r.to_id,r.event_id,r.occurred_at,r.occurred_at,r.occurred_at,r.actor);
    if(inserted.changes) db.prepare("INSERT INTO memory_relation_events(id,project_id,relation_id,action,actor,occurred_at) VALUES(?,?,?,'derived',?,?)").run(id+"_derived",r.project_id,id,r.actor,r.occurred_at);
  }
}
export function migrateRelations(db: Database.Database) {
  applyMigration(db,{version:RELATION_SCHEMA_VERSION,apply:db=>{
    db.exec(`
      CREATE UNIQUE INDEX memories_project_id_unique ON memories(project_id,id);
      CREATE TABLE memory_relations (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, from_memory_id TEXT NOT NULL, to_memory_id TEXT NOT NULL,
        relation_type TEXT NOT NULL CHECK(relation_type IN ('supports','contradicts','depends_on','supersedes','related_to','derived_from','affects')),
        status TEXT NOT NULL CHECK(status IN ('candidate','approved','rejected','stale','superseded')),
        confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
        source_kind TEXT NOT NULL CHECK(source_kind IN ('user','file','commit','task','lifecycle')),
        source_ref TEXT NOT NULL, evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reviewed_at TEXT, reviewed_by TEXT,
        UNIQUE(project_id,id),
        CHECK(from_memory_id<>to_memory_id),
        CHECK(relation_type NOT IN ('contradicts','related_to') OR from_memory_id<to_memory_id),
        CHECK(relation_type<>'supersedes' OR source_kind='lifecycle'),
        FOREIGN KEY(project_id,from_memory_id) REFERENCES memories(project_id,id) ON DELETE CASCADE,
        FOREIGN KEY(project_id,to_memory_id) REFERENCES memories(project_id,id) ON DELETE CASCADE
      ) STRICT;
      CREATE UNIQUE INDEX memory_relations_current_unique ON memory_relations(project_id,from_memory_id,to_memory_id,relation_type) WHERE status IN ('candidate','approved');
      CREATE INDEX memory_relations_from ON memory_relations(project_id,from_memory_id,status,relation_type);
      CREATE INDEX memory_relations_to ON memory_relations(project_id,to_memory_id,status,relation_type);
      CREATE TABLE memory_relation_events (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, relation_id TEXT NOT NULL, action TEXT NOT NULL,
        actor TEXT NOT NULL, occurred_at TEXT NOT NULL,
        FOREIGN KEY(project_id,relation_id) REFERENCES memory_relations(project_id,id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX memory_relation_events_idx ON memory_relation_events(project_id,relation_id,occurred_at);
      CREATE TRIGGER memory_relation_events_no_update BEFORE UPDATE ON memory_relation_events
      BEGIN SELECT RAISE(ABORT,'RELATION_EVENT_APPEND_ONLY'); END;
    `);
    syncSupersession(db);
  }});
}
