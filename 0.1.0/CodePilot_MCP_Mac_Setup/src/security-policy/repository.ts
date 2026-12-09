import { trustDatabase } from "../trust/store.js";
import { initialPolicy, policyStateSchema, policyChangeSchema, expectedRevisionSchema, type PolicyChange, type PolicyState } from "./schema.js";

type OpenDatabase = typeof trustDatabase;

/** Uses the existing protected database; policy revision is independent of trust revision. */
export class SecurityPolicyRepository {
  constructor(private readonly openDatabase: OpenDatabase = trustDatabase) {}

  private withDatabase<T>(operation: (db: ReturnType<OpenDatabase>) => T): T {
    const db = this.openDatabase();
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS optional_security_policy (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), data_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS optional_security_policy_audit (
          revision INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL,
          scope TEXT NOT NULL, project_id TEXT, previous_mode TEXT NOT NULL, next_mode TEXT NOT NULL
        ) STRICT;
      `);
      return operation(db);
    } finally {
      db.close();
    }
  }

  private readState(db: ReturnType<OpenDatabase>): PolicyState {
    const row = db.prepare("SELECT data_json FROM optional_security_policy WHERE singleton=1").get() as {data_json:string} | undefined;
    if (!row) return initialPolicy();
    try {
      return policyStateSchema.parse(JSON.parse(row.data_json));
    } catch {
      throw Error("SECURITY_POLICY_STATE_INVALID");
    }
  }

  read(): PolicyState {
    return this.withDatabase(db => this.readState(db));
  }

  /** Internal storage API. A future local UI must authenticate and authorize
   * the owner before invoking this method. Not exposed through MCP.
   */
  update(expectedRevision: number, input: PolicyChange): PolicyState {
    expectedRevisionSchema.parse(expectedRevision);
    const change = policyChangeSchema.parse(input);
    return this.withDatabase(db => db.transaction(() => {
      const old = this.readState(db);
      if (old.revision !== expectedRevision) throw Error("SECURITY_POLICY_REVISION_CONFLICT");
      const next: PolicyState = structuredClone(old);
      let previous: string;
      let mode: string;
      if (change.scope === "global") {
        previous = old.global.optionalRepositoryAudit ? "enabled" : "disabled";
        mode = change.enabled ? "enabled" : "disabled";
        next.global.optionalRepositoryAudit = change.enabled;
      } else {
        previous = Object.hasOwn(old.projects, change.projectId) ? old.projects[change.projectId]! : "inherit";
        mode = change.mode;
        if (change.mode === "inherit") delete next.projects[change.projectId];
        else Object.defineProperty(next.projects, change.projectId, { value: change.mode, enumerable: true, writable: true, configurable: true });
      }
      if (previous === mode) return old;
      next.revision++;
      const checked = policyStateSchema.parse(next);
      db.prepare("INSERT INTO optional_security_policy VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET data_json=excluded.data_json").run(JSON.stringify(checked));
      db.prepare("INSERT INTO optional_security_policy_audit VALUES(?,?,?,?,?,?)").run(checked.revision, new Date().toISOString(), change.scope, change.scope === "project" ? change.projectId : null, previous, mode);
      return checked;
    }).immediate());
  }

  audit(limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error("SECURITY_POLICY_AUDIT_LIMIT_INVALID");
    return this.withDatabase(db => db.prepare("SELECT revision, occurred_at, scope, project_id, previous_mode, next_mode FROM optional_security_policy_audit ORDER BY revision DESC LIMIT ?").all(limit));
  }
}
