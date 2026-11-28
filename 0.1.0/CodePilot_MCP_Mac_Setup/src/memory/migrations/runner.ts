import type Database from "better-sqlite3";

type Migration = { version: number; apply: (db: Database.Database) => void };

export function applyMigration(db: Database.Database, migration: Migration) {
  const applied = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?");
  if (applied.get(migration.version)) return;
  db.transaction(() => {
    if (applied.get(migration.version)) return;
    migration.apply(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, datetime('now'))").run(migration.version);
  }).immediate();
}
