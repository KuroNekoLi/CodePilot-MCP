import { extensionSchema } from "./model.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { openDatabase } from "../memory/tasks.js";
import { getApprovedProject } from "../workspace/registry.js";

// Metadata only. Raw source, request bodies, header values and credentials do
// not belong in this boundary. The analyzer, not an MCP caller, will populate it.
const pathSchema = z.string().min(1).max(500).refine(value =>
  !value.startsWith("/") && !/[\\\x00-\x1f:]/.test(value) &&
  value.split("/").every(part => part !== "" && part !== "." && part !== ".."), "relative path required");
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceSchema = z.strictObject({
  path: pathSchema,
  sha256: hashSchema,
  line_start: z.number().int().min(1),
  line_end: z.number().int().min(1),
}).refine(value => value.line_end >= value.line_start);
export const sourceSnapshotSchema = z.strictObject({
  knowledge: extensionSchema.optional(),
  source_path: pathSchema,
  analyzer_version: z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/),
  dependency_complete: z.boolean(),
  endpoints: z.array(z.strictObject({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]),
    // Split the logical base variable from the path: no hosts, queries or
    // authentication material is accepted as a resolved URL.
    base_variable: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/).nullable(),
    route_template: z.string().min(1).max(500).regex(/^\/[a-zA-Z0-9_./{}-]*$/).nullable(),
    resolution: z.enum(["resolved", "dynamic_unresolved"]),
    evidence: z.array(evidenceSchema).min(1).max(32),
  }).refine(value => value.resolution !== "resolved" || value.route_template !== null)).max(100),
  dependencies: z.array(evidenceSchema).min(1).max(500),
});
export type SourceSnapshot = z.infer<typeof sourceSnapshotSchema>;
export type StoredSnapshot = {
  analysis_id: string; revision: number; created_at: string;
  validation_state: "UNKNOWN"; cache_state: "UNVALIDATED";
  snapshot: SourceSnapshot;
};
type Row = { analysis_id: string; revision: number; created_at: string; snapshot_json: string };

export function withKnowledgeDatabase<T>(action: (db: ReturnType<typeof openDatabase>) => T): T {
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase();
    db.transaction(() => {
      db!.exec(`CREATE TABLE IF NOT EXISTS ppi_schema_migrations (
        version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
      ) STRICT;`);
      const latest = db!.prepare("SELECT max(version) AS version FROM ppi_schema_migrations").get() as { version: number | null };
      if ((latest.version ?? 0) > 3) throw new Error("PPI_SCHEMA_VERSION_UNSUPPORTED");
      if (latest.version === null) {
        db!.exec(`CREATE TABLE ppi_source_snapshots (
          analysis_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          root_identity TEXT NOT NULL,
          approval_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK(revision > 0),
          created_at TEXT NOT NULL,
          snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
          UNIQUE(project_id, root_identity, approval_id, source_path, revision)
        ) STRICT;
        CREATE INDEX ppi_source_lookup ON ppi_source_snapshots
          (project_id, root_identity, approval_id, source_path, revision DESC);
        INSERT INTO ppi_schema_migrations VALUES (1, datetime('now'));`);
      }
      if ((latest.version ?? 0) < 2) db!.exec(`
        CREATE TABLE ppi_graph_nodes (
          analysis_id TEXT NOT NULL REFERENCES ppi_source_snapshots(analysis_id) ON DELETE CASCADE,
          node_id TEXT NOT NULL, kind TEXT NOT NULL, section TEXT NOT NULL, path TEXT, label TEXT NOT NULL,
          PRIMARY KEY(analysis_id,node_id)
        ) STRICT;
        CREATE INDEX ppi_graph_path ON ppi_graph_nodes(path,analysis_id);
        CREATE TABLE ppi_graph_edges (
          analysis_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, section TEXT NOT NULL,
          PRIMARY KEY(analysis_id,from_id,to_id,kind),
          FOREIGN KEY(analysis_id,from_id) REFERENCES ppi_graph_nodes(analysis_id,node_id) ON DELETE CASCADE,
          FOREIGN KEY(analysis_id,to_id) REFERENCES ppi_graph_nodes(analysis_id,node_id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE ppi_invalidation_events (
          id INTEGER PRIMARY KEY, analysis_id TEXT NOT NULL REFERENCES ppi_source_snapshots(analysis_id),
          reason TEXT NOT NULL, changed_paths_json TEXT NOT NULL, created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO ppi_schema_migrations VALUES(2,datetime('now'));
      `);
      if ((latest.version ?? 0) < 3) db!.exec(`
        CREATE TABLE ppi_recipes (
          recipe_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root_identity TEXT NOT NULL, approval_id TEXT NOT NULL,
          recipe_key TEXT NOT NULL, revision INTEGER NOT NULL, recipe_json TEXT NOT NULL CHECK(json_valid(recipe_json)),created_at TEXT NOT NULL,
          UNIQUE(project_id,root_identity,approval_id,recipe_key,revision)
        ) STRICT;
        CREATE INDEX ppi_recipe_scope ON ppi_recipes(project_id,root_identity,approval_id,recipe_key,revision DESC);
        CREATE TABLE ppi_validation_records (
          id INTEGER PRIMARY KEY, recipe_id TEXT NOT NULL REFERENCES ppi_recipes(recipe_id),kind TEXT NOT NULL,
          state TEXT NOT NULL, environment TEXT NOT NULL, evidence_hash TEXT, provider TEXT,created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO ppi_schema_migrations VALUES(3,datetime('now'));
      `);
    }).immediate();
    return action(db);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code.startsWith("PPI_")) throw error;
    const sqliteCode = (error as { code?: string } | null)?.code;
    if (sqliteCode === "SQLITE_BUSY" || sqliteCode === "SQLITE_LOCKED") throw new Error("PPI_CONCURRENT_UPDATE");
    if (sqliteCode === "SQLITE_CORRUPT" || sqliteCode === "SQLITE_NOTADB") throw new Error("PPI_DATABASE_CORRUPT");
    throw new Error("PPI_DATABASE_UNAVAILABLE");
  } finally { db?.close(); }
}

function decode(row: Row): StoredSnapshot {
  let parsed: unknown;
  try { parsed = JSON.parse(row.snapshot_json); } catch { throw new Error("PPI_DATABASE_CORRUPT"); }
  const snapshot = sourceSnapshotSchema.safeParse(parsed);
  if (!snapshot.success) throw new Error("PPI_DATABASE_CORRUPT");
  return { analysis_id: row.analysis_id, revision: row.revision, created_at: row.created_at,
    validation_state: "UNKNOWN", cache_state: "UNVALIDATED", snapshot: snapshot.data };
}

/** Append-only optimistic update. A failed analysis never replaces the last record. */
export async function saveSourceSnapshot(projectId: string, input: SourceSnapshot, expectedRevision = 0): Promise<StoredSnapshot> {
  const project = await getApprovedProject(projectId);
  const parsed = sourceSnapshotSchema.safeParse(input);
  if (!parsed.success || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("PPI_SNAPSHOT_INVALID");
  const snapshot = parsed.data;
  if (!snapshot.dependencies.some(item => item.path === snapshot.source_path)) throw new Error("PPI_SOURCE_EVIDENCE_REQUIRED");
  const files = new Map<string, string>();
  for (const evidence of snapshot.dependencies) {
    if (files.has(evidence.path) && files.get(evidence.path) !== evidence.sha256) throw new Error("PPI_EVIDENCE_CONFLICT");
    files.set(evidence.path, evidence.sha256);
  }
  for (const endpoint of snapshot.endpoints) for (const evidence of endpoint.evidence) {
    if (files.get(evidence.path) !== evidence.sha256) throw new Error("PPI_EVIDENCE_CONFLICT");
  }
  return withKnowledgeDatabase(db => db.transaction(() => {
    const scope = [projectId, project.canonical_root, project.approval_id, snapshot.source_path];
    const previous = db.prepare(`SELECT max(revision) AS revision FROM ppi_source_snapshots
      WHERE project_id=? AND root_identity=? AND approval_id=? AND source_path=?`).get(...scope) as { revision: number | null };
    if ((previous.revision ?? 0) !== expectedRevision) throw new Error("PPI_CONCURRENT_UPDATE");
    const row = { analysis_id: `ppi_${randomUUID().replaceAll("-", "")}`, revision: expectedRevision + 1,
      created_at: new Date().toISOString(), snapshot_json: JSON.stringify(snapshot) };
    db.prepare(`INSERT INTO ppi_source_snapshots
      (analysis_id,project_id,root_identity,approval_id,source_path,revision,created_at,snapshot_json)
      VALUES (?,?,?,?,?,?,?,?)`).run(row.analysis_id, ...scope, row.revision, row.created_at, row.snapshot_json);
    if(snapshot.knowledge){
      const insertNode=db.prepare('INSERT INTO ppi_graph_nodes VALUES(?,?,?,?,?,?)');
      for(const n of snapshot.knowledge.nodes)insertNode.run(row.analysis_id,n.id,n.kind,n.section,n.path??null,n.label);
      const insertEdge=db.prepare('INSERT INTO ppi_graph_edges VALUES(?,?,?,?,?)');
      for(const e of snapshot.knowledge.edges)insertEdge.run(row.analysis_id,e.from,e.to,e.kind,e.section);
    }
    return decode(row);
  }).immediate());
}

/** A stored result is not a cache hit until the later validator checks dependencies. */
export async function loadSourceSnapshot(projectId: string, sourcePath: string): Promise<StoredSnapshot | null> {
  const project = await getApprovedProject(projectId);
  if (!pathSchema.safeParse(sourcePath).success) throw new Error("PPI_PATH_INVALID");
  return withKnowledgeDatabase(db => {
    const row = db.prepare(`SELECT analysis_id,revision,created_at,snapshot_json FROM ppi_source_snapshots
      WHERE project_id=? AND root_identity=? AND approval_id=? AND source_path=? ORDER BY revision DESC LIMIT 1`)
      .get(projectId, project.canonical_root, project.approval_id, sourcePath) as Row | undefined;
    return row ? decode(row) : null;
  });
}
