import { z } from "zod";
import { fullTrustScope } from "./schema.js";
import Database from "better-sqlite3";
import { mkdirSync, chmodSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { getDataDirectory } from "../storage.js";
import { currentTrustIdentity, type TrustIdentity } from "./identity.js";
import type { FullTrustScope, WorkspacePermission } from "./schema.js";
export type TrustState = {
  version: 1;
  identity: TrustIdentity;
  revision: number;
  mode: "restricted" | "full";
  emergency_stopped: boolean;
  legacy_import_enabled: boolean;
  grant: null | { id: string; scope: FullTrustScope; enabled_at: string };
};
const trustStateSchema = z
  .strictObject({
    version: z.literal(1),
    identity: z.strictObject({
      device: z.string().regex(/^[a-f0-9]{64}$/),
      user: z.string().regex(/^[a-f0-9]{64}$/),
      platform: z.string().min(1).max(20),
    }),
    revision: z.number().int().min(0),
    mode: z.enum(["restricted", "full"]),
    emergency_stopped: z.boolean(),
    legacy_import_enabled: z.boolean().default(true),
    grant: z
      .strictObject({
        id: z.string().uuid(),
        scope: fullTrustScope,
        enabled_at: z.string(),
      })
      .nullable(),
  })
  .refine((s) =>
    s.mode === "full"
      ? s.grant !== null && !s.emergency_stopped
      : s.grant === null,
  );
function parseTrustState(json: string): TrustState {
  try {
    const parsed = trustStateSchema.safeParse(JSON.parse(json));
    if (parsed.success) return parsed.data;
  } catch {}
  throw Error("TRUST_STATE_INVALID");
}
export function trustDatabase() {
  const dir = resolve(getDataDirectory(), "trust");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const s = statSync(dir);
    if (s.uid !== process.getuid?.()) throw Error("TRUST_STORE_OWNER_MISMATCH");
    chmodSync(dir, 0o700);
  }
  const file = resolve(dir, "trust.sqlite3");
  const db = new Database(file, { timeout: 5000 });
  if (process.platform !== "win32") chmodSync(file, 0o600);
  db.pragma("journal_mode=WAL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS central_trust_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), data_json TEXT NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS central_workspace_permissions (project_id TEXT PRIMARY KEY, data_json TEXT NOT NULL) STRICT; CREATE TABLE IF NOT EXISTS central_trust_audit (seq INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, event TEXT NOT NULL, domain TEXT, project_id TEXT, operation TEXT, decision TEXT, revision INTEGER NOT NULL, detail_json TEXT NOT NULL) STRICT;",
  );
  return db;
}
export function readTrustState(): TrustState {
  const db = trustDatabase();
  try {
    const row = db
      .prepare("SELECT data_json FROM central_trust_state WHERE singleton=1")
      .get() as { data_json: string } | undefined;
    if (row) {
      return parseTrustState(row.data_json);
    }
    const state: TrustState = {
      version: 1,
      identity: currentTrustIdentity(),
      revision: 0,
      mode: "restricted",
      emergency_stopped: false,
      legacy_import_enabled: true,
      grant: null,
    };
    db.prepare("INSERT OR IGNORE INTO central_trust_state VALUES (1,?)").run(
      JSON.stringify(state),
    );
    return parseTrustState(
      (
        db
          .prepare(
            "SELECT data_json FROM central_trust_state WHERE singleton=1",
          )
          .get() as { data_json: string }
      ).data_json,
    );
  } finally {
    db.close();
  }
}
export function updateTrustState(
  change: (state: TrustState) => TrustState,
  event: string,
) {
  readTrustState();
  const db = trustDatabase();
  try {
    return db.transaction(() => {
      const row = db
        .prepare("SELECT data_json FROM central_trust_state WHERE singleton=1")
        .get() as { data_json: string } | undefined;
      if (!row) throw Error("TRUST_STATE_INVALID");
      const old = parseTrustState(row.data_json);
      const next = change(old);
      if (
        [
          "trust_revoked",
          "emergency_stop",
          "restricted_mode_selected",
          "full_trust_enabled",
        ].includes(event)
      )
        next.legacy_import_enabled = false;
      if (
        [
          "trust_revoked",
          "emergency_stop",
          "restricted_mode_selected",
          "full_trust_enabled",
        ].includes(event)
      ) {
        for (const row of db
          .prepare(
            "SELECT project_id,data_json FROM central_workspace_permissions",
          )
          .all() as Array<{ project_id: string; data_json: string }>) {
          const permission = JSON.parse(row.data_json);
          permission.trusted_mode = false;
          db.prepare(
            "UPDATE central_workspace_permissions SET data_json=? WHERE project_id=?",
          ).run(JSON.stringify(permission), row.project_id);
        }
      }
      next.revision = old.revision + 1;
      db.prepare(
        "INSERT INTO central_trust_state VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET data_json=excluded.data_json",
      ).run(JSON.stringify(parseTrustState(JSON.stringify(next))));
      db.prepare(
        "INSERT INTO central_trust_audit(occurred_at,event,revision,detail_json) VALUES(?,?,?,?)",
      ).run(new Date().toISOString(), event, next.revision, "{}");
      return next;
    })();
  } finally {
    db.close();
  }
}
export function workspacePermission(legacy: WorkspacePermission) {
  const db = trustDatabase();
  try {
    const row = db
      .prepare(
        "SELECT data_json FROM central_workspace_permissions WHERE project_id=?",
      )
      .get(legacy.project_id) as { data_json: string } | undefined;
    if (row) {
      const value = JSON.parse(row.data_json) as WorkspacePermission;
      if (
        value.approval_id === legacy.approval_id &&
        value.canonical_root === legacy.canonical_root
      )
        return value;
    }
    const imported = {
      ...legacy,
      trusted_mode:
        readTrustState().legacy_import_enabled && Boolean(legacy.trusted_mode),
    };
    db.prepare(
      "INSERT INTO central_workspace_permissions VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET data_json=excluded.data_json",
    ).run(legacy.project_id, JSON.stringify(imported));
    return imported;
  } finally {
    db.close();
  }
}
export function setWorkspacePermission(value: WorkspacePermission) {
  const db = trustDatabase();
  try {
    db.prepare(
      "INSERT INTO central_workspace_permissions VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET data_json=excluded.data_json",
    ).run(value.project_id, JSON.stringify(value));
  } finally {
    db.close();
  }
}
export function appendTrustAudit(input: {
  event: string;
  domain?: string;
  project_id?: string;
  operation?: string;
  decision?: string;
  revision: number;
  detail?: Record<string, unknown>;
}) {
  const db = trustDatabase();
  try {
    db.prepare(
      "INSERT INTO central_trust_audit(occurred_at,event,domain,project_id,operation,decision,revision,detail_json) VALUES(?,?,?,?,?,?,?,?)",
    ).run(
      new Date().toISOString(),
      input.event,
      input.domain ?? null,
      input.project_id ?? null,
      input.operation ?? null,
      input.decision ?? null,
      input.revision,
      JSON.stringify(input.detail ?? {}),
    );
  } finally {
    db.close();
  }
}
export function queryTrustAudit(after = 0, limit = 100) {
  const db = trustDatabase();
  try {
    return db
      .prepare(
        "SELECT * FROM central_trust_audit WHERE seq>? ORDER BY seq LIMIT ?",
      )
      .all(after, Math.min(200, Math.max(1, limit)));
  } finally {
    db.close();
  }
}
