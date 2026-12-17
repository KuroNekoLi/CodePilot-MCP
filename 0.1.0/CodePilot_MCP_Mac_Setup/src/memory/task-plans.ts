import { randomUUID } from "node:crypto";
import { openDatabase, beginTask, scrub, type TaskMode } from "./tasks.js";
import { getApprovedProject } from "../workspace/registry.js";
import { getProjectSourceIdentity } from "../workspace/source-identity.js";
import { isAbsolute } from "node:path";
import { checkout, outstanding, type Watch } from "./agent-ci.js";

export type PacketState = "PROPOSED" | "REUSE_REVIEW" | "READY" | "CLAIMED" | "IN_PROGRESS" | "VERIFYING" | "DONE" | "BLOCKED" | "NEEDS_APPROVAL" | "FAILED" | "CANCELLED";

function pathPrefixOverlaps(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase();
  const left = normalize(a); const right = normalize(b);
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function ensureSchema(): void {
  const db = openDatabase();
  try {
    db.transaction(()=>{
    db.exec(`CREATE TABLE IF NOT EXISTS task_plans (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK (state IN ('PROPOSED','IN_PROGRESS','BLOCKED','COMPLETED','CANCELLED')),
      constraints_json TEXT NOT NULL,
      root_identity TEXT NOT NULL,
      working_tree_sha256 TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_packets (
      packet_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES task_plans(task_id) ON DELETE CASCADE,
      packet_key TEXT NOT NULL,
      title TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('PROPOSED','REUSE_REVIEW','READY','CLAIMED','IN_PROGRESS','VERIFYING','DONE','BLOCKED','NEEDS_APPROVAL','FAILED','CANCELLED')),
      read_paths_json TEXT NOT NULL,
      write_paths_json TEXT NOT NULL,
      acceptance_json TEXT NOT NULL,
      vendor_evidence TEXT,
      blocked_reason TEXT,
      actor_id TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(task_id, packet_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_packet_dependencies (
      packet_id TEXT NOT NULL REFERENCES task_packets(packet_id) ON DELETE CASCADE,
      depends_on TEXT NOT NULL REFERENCES task_packets(packet_id) ON DELETE CASCADE,
      PRIMARY KEY(packet_id, depends_on), CHECK(packet_id <> depends_on)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_packet_locks (
      task_id TEXT NOT NULL REFERENCES task_plans(task_id) ON DELETE CASCADE,
      root_identity TEXT NOT NULL,
      path TEXT NOT NULL,
      packet_id TEXT NOT NULL REFERENCES task_packets(packet_id) ON DELETE CASCADE,
      actor_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY(root_identity, path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_packet_evidence (
      packet_id TEXT NOT NULL REFERENCES task_packets(packet_id) ON DELETE CASCADE,
      evidence_ref TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(packet_id, evidence_ref)
    ) STRICT;`);
    const columns = db.pragma("table_info(task_plans)") as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "working_tree_sha256")) db.exec("ALTER TABLE task_plans ADD COLUMN working_tree_sha256 TEXT");
    const packetColumns = db.pragma("table_info(task_packets)") as Array<{name:string}>;
    if (!packetColumns.some(c=>c.name==="generation")) db.exec("ALTER TABLE task_packets ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    const lockColumns = db.pragma("table_info(task_packet_locks)") as Array<{ name: string }>;
    if (!lockColumns.some((column) => column.name === "root_identity")) {
      db.exec(`ALTER TABLE task_packet_locks RENAME TO task_packet_locks_legacy;
        CREATE TABLE task_packet_locks (
          task_id TEXT NOT NULL REFERENCES task_plans(task_id) ON DELETE CASCADE,
          root_identity TEXT NOT NULL,
          path TEXT NOT NULL,
          packet_id TEXT NOT NULL REFERENCES task_packets(packet_id) ON DELETE CASCADE,
          actor_id TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          PRIMARY KEY(root_identity,path)
        ) STRICT;
        INSERT OR IGNORE INTO task_packet_locks(task_id,root_identity,path,packet_id,actor_id,expires_at)
          SELECT old.task_id,plan.root_identity,old.path,old.packet_id,old.actor_id,old.expires_at
          FROM task_packet_locks_legacy old JOIN task_plans plan ON plan.task_id=old.task_id;
        DROP TABLE task_packet_locks_legacy;`);
    }
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (7, datetime('now'))").run();
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (8, datetime('now'))").run();
    }).immediate();
  } finally { db.close(); }
}

function assertPacketKey(key: string): void {
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(key)) throw new Error("TASK_PACKET_KEY_INVALID");
}

export async function createTaskPlan(input: {
  projectId: string; goal: string; mode: TaskMode; constraints: string[];
  packets: Array<{ key: string; title: string; depends_on?: string[] | undefined; read_paths?: string[] | undefined; write_paths?: string[] | undefined; acceptance: string[] }>;
}) {
  if (input.packets.length < 1 || input.packets.length > 30) throw new Error("TASK_PACKET_LIMIT");
  const keys = new Set<string>();
  for (const packet of input.packets) {
    assertPacketKey(packet.key);
    if (keys.has(packet.key)) throw new Error("TASK_PACKET_DUPLICATE_KEY");
    keys.add(packet.key);
    if (!packet.title.trim() || packet.title.length > 200 || packet.acceptance.length < 1 || packet.acceptance.length > 20) throw new Error("TASK_PACKET_INVALID");
    if ([...(packet.read_paths ?? []), ...(packet.write_paths ?? [])].some((path) => path.length > 4096 || isAbsolute(path) || /^[a-z]:/i.test(path) || path.startsWith("\\\\") || path.split(/[\\/]/).includes(".."))) throw new Error("TASK_PACKET_PATH_OUT_OF_SCOPE");
  }
  for (const packet of input.packets) for (const dep of packet.depends_on ?? []) if (!keys.has(dep)) throw new Error("TASK_PACKET_DEPENDENCY_NOT_FOUND");
  const seen = new Set<string>(); const active = new Set<string>();
  const visit = (key: string): void => { if (active.has(key)) throw new Error("TASK_PLAN_CYCLE"); if (seen.has(key)) return; active.add(key); for (const dep of input.packets.find((row) => row.key === key)?.depends_on ?? []) visit(dep); active.delete(key); seen.add(key); };
  for (const key of keys) visit(key);
  const task = await beginTask(input.projectId, input.goal, input.mode);
  const project = await getApprovedProject(input.projectId);
  const sourceIdentity = await getProjectSourceIdentity(input.projectId);
  ensureSchema();
  const db = openDatabase();
  try {
    const now = new Date().toISOString();
    const ids = new Map(input.packets.map((packet) => [packet.key, `pk_${randomUUID().replaceAll("-", "")}`]));
    const tx = db.transaction(() => {
      db.prepare("INSERT INTO task_plans(task_id,state,constraints_json,root_identity,working_tree_sha256,created_at,updated_at) VALUES (?,'PROPOSED',?,?,?,?,?)")
        .run(task.task_id, JSON.stringify(input.constraints.map((item) => scrub(item).slice(0, 1000))), project.canonical_root, sourceIdentity?.working_tree_sha256 ?? null, now, now);
      const insert = db.prepare("INSERT INTO task_packets(packet_id,task_id,packet_key,title,state,read_paths_json,write_paths_json,acceptance_json,created_at,updated_at) VALUES (?,?,?,?,'PROPOSED',?,?,?,?,?)");
      for (const packet of input.packets) insert.run(ids.get(packet.key), task.task_id, packet.key, scrub(packet.title.trim()), JSON.stringify(packet.read_paths ?? []), JSON.stringify(packet.write_paths ?? []), JSON.stringify(packet.acceptance.map((item) => scrub(item).slice(0, 1000))), now, now);
      const edge = db.prepare("INSERT INTO task_packet_dependencies(packet_id,depends_on) VALUES (?,?)");
      for (const packet of input.packets) for (const dep of packet.depends_on ?? []) edge.run(ids.get(packet.key), ids.get(dep));
    });
    tx.immediate();
    return { ...task, plan_state: "PROPOSED", packets: input.packets.map((packet) => ({ packet_id: ids.get(packet.key), key: packet.key, state: "PROPOSED" })) };
  } finally { db.close(); }
}

export async function getTaskPlan(projectId: string, taskId: string) {
  const project = await getApprovedProject(projectId); ensureSchema();
  const db = openDatabase();
  try {
    const plan = db.prepare("SELECT p.*, t.goal, t.mode, t.status AS task_status, t.starting_branch, t.starting_head FROM task_plans p JOIN tasks t ON t.id=p.task_id WHERE p.task_id=? AND t.project_id=? AND p.root_identity=?").get(taskId, projectId, project.canonical_root) as Record<string, unknown> | undefined;
    if (!plan) throw new Error("TASK_PLAN_NOT_FOUND");
    const packets = db.prepare(`SELECT p.*, (SELECT json_group_array(depends_on) FROM task_packet_dependencies d WHERE d.packet_id=p.packet_id) AS dependencies
      FROM task_packets p WHERE p.task_id=? ORDER BY p.created_at,p.packet_key`).all(taskId) as Array<Record<string, unknown>>;
    const ready = packets.filter((packet) => {
      if (packet.state !== "READY") return false;
      const unmet = db.prepare(`SELECT COUNT(*) AS n FROM task_packet_dependencies d JOIN task_packets dependency ON dependency.packet_id=d.depends_on WHERE d.packet_id=? AND dependency.state<>'DONE'`).get(packet.packet_id as string) as { n: number };
      return unmet.n === 0;
    });
    return { task_id: taskId, project_id: projectId, plan_state: plan.state, goal: plan.goal, constraints: JSON.parse(plan.constraints_json as string), packets: packets.map((packet) => ({ packet_id: packet.packet_id, key: packet.packet_key, title: packet.title, state: packet.state, dependencies: JSON.parse(packet.dependencies as string), read_paths: JSON.parse(packet.read_paths_json as string), write_paths: JSON.parse(packet.write_paths_json as string), acceptance: JSON.parse(packet.acceptance_json as string), blocked_reason: packet.blocked_reason, lease_expires_at: packet.lease_expires_at })), next_runnable: ready.map((packet) => packet.packet_id), blocked_reasons: packets.flatMap((packet) => packet.blocked_reason ? [{ packet_id: packet.packet_id, reason: packet.blocked_reason }] : []), evidence_refs: db.prepare("SELECT packet_id,evidence_ref,created_at FROM task_packet_evidence WHERE packet_id IN (SELECT packet_id FROM task_packets WHERE task_id=?) ORDER BY created_at").all(taskId), root_identity: plan.root_identity, source_revision: { branch: plan.starting_branch, head: plan.starting_head, working_tree_sha256: plan.working_tree_sha256 } };
  } finally { db.close(); }
}

export async function reviewTaskPacket(projectId: string, packetId: string, action: "reuse_review" | "ready" | "block", evidence?: string, reason?: string) {
  const project = await getApprovedProject(projectId); ensureSchema(); const db = openDatabase();
  try {
    const row = db.prepare("SELECT p.*,pl.root_identity FROM task_packets p JOIN task_plans pl ON pl.task_id=p.task_id JOIN tasks t ON t.id=p.task_id WHERE p.packet_id=? AND t.project_id=?").get(packetId, projectId) as { state: PacketState; root_identity: string; task_id: string } | undefined;
    if (!row) throw new Error("TASK_PACKET_NOT_FOUND"); if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    if (action === "ready" && !evidence?.trim()) throw new Error("TASK_PACKET_VENDOR_EVIDENCE_REQUIRED");
    if (action === "block" && !reason?.trim()) throw new Error("TASK_PACKET_BLOCK_REASON_REQUIRED");
    const next: PacketState = action === "reuse_review" ? "REUSE_REVIEW" : action === "ready" ? "READY" : "BLOCKED";
    if (action === "reuse_review" && row.state !== "PROPOSED" && row.state !== "BLOCKED") throw new Error("TASK_PACKET_TRANSITION_DENIED");
    if (action === "ready" && row.state !== "REUSE_REVIEW") throw new Error("TASK_PACKET_TRANSITION_DENIED");
    if (action === "block" && ["DONE", "CANCELLED"].includes(row.state)) throw new Error("TASK_PACKET_TRANSITION_DENIED");
    const now = new Date().toISOString();
    const transaction = db.transaction(() => {
      const changed=db.prepare("UPDATE task_packets SET state=?,vendor_evidence=COALESCE(?,vendor_evidence),blocked_reason=?,updated_at=? WHERE packet_id=? AND state=?").run(next, evidence ? scrub(evidence).slice(0, 4000) : null, action === "block" ? scrub(reason!).slice(0, 1000) : null, now, packetId,row.state);
      if (!changed.changes) throw Error("TASK_PACKET_TRANSITION_DENIED");
      if (next==="BLOCKED") db.prepare("DELETE FROM task_packet_locks WHERE packet_id=?").run(packetId);
      const counts = db.prepare("SELECT COUNT(*) AS total,SUM(state='DONE') AS done,SUM(state='BLOCKED') AS blocked FROM task_packets WHERE task_id=?").get(row.task_id) as { total: number; done: number; blocked: number };
      const planState = counts.blocked ? "BLOCKED" : counts.done === counts.total ? "COMPLETED" : "IN_PROGRESS";
      db.prepare("UPDATE task_plans SET state=?,updated_at=? WHERE task_id=?").run(planState, now, row.task_id);
      db.prepare("UPDATE tasks SET status=?,updated_at=? WHERE id=?").run(planState, now, row.task_id);
      return planState;
    });
    const planState = transaction.immediate();
    return { packet_id: packetId, state: next, plan_state: planState };
  } finally { db.close(); }
}

export async function claimTaskPacket(projectId: string, packetId: string, actorId: string, leaseSeconds: number) {
  const project = await getApprovedProject(projectId); ensureSchema();
  if (!/^[\w.@-]{1,100}$/.test(actorId) || leaseSeconds < 30 || leaseSeconds > 3600) throw new Error("TASK_PACKET_CLAIM_INVALID");
  const db = openDatabase();
  try {
    const row = db.prepare("SELECT p.*,pl.root_identity FROM task_packets p JOIN task_plans pl ON pl.task_id=p.task_id JOIN tasks t ON t.id=p.task_id WHERE p.packet_id=? AND t.project_id=?").get(packetId, projectId) as { task_id: string; state: PacketState; root_identity: string; write_paths_json: string } | undefined;
    if (!row) throw new Error("TASK_PACKET_NOT_FOUND"); if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH"); if (row.state !== "READY") throw new Error("TASK_PACKET_NOT_READY");
    const unmet = db.prepare("SELECT COUNT(*) AS n FROM task_packet_dependencies d JOIN task_packets dependency ON dependency.packet_id=d.depends_on WHERE d.packet_id=? AND dependency.state<>'DONE'").get(packetId) as { n: number };
    if (unmet.n) throw new Error("TASK_PACKET_DEPENDENCIES_UNMET");
    const now = new Date(); const expires = new Date(now.getTime() + leaseSeconds * 1000).toISOString(); const paths = JSON.parse(row.write_paths_json) as string[];
    const transaction = db.transaction(() => {
      db.prepare("DELETE FROM task_packet_locks WHERE expires_at<=?").run(now.toISOString());
      const held = db.prepare("SELECT path,packet_id FROM task_packet_locks WHERE root_identity=?").all(project.canonical_root) as Array<{ path: string; packet_id: string }>;
      for (const path of paths) { const collision = held.find((lock) => lock.packet_id !== packetId && pathPrefixOverlaps(path, lock.path)); if (collision) throw new Error(`TASK_PACKET_WRITE_LOCKED:${collision.path}`); }
      for (const path of paths) db.prepare("INSERT INTO task_packet_locks(task_id,root_identity,path,packet_id,actor_id,expires_at) VALUES (?,?,?,?,?,?)").run(row.task_id, project.canonical_root, path, packetId, actorId, expires);
      const claim = db.prepare("UPDATE task_packets SET state='CLAIMED',generation=generation+1,actor_id=?,lease_expires_at=?,updated_at=? WHERE packet_id=? AND state='READY' RETURNING generation").get(actorId, expires, now.toISOString(), packetId) as { generation:number } | undefined;
      if (!claim) throw Error("TASK_PACKET_NOT_READY");
      return claim.generation;
    }); const fence = transaction.immediate();
    return { packet_id: packetId, fence, state: "CLAIMED", actor_id: actorId, lease_expires_at: expires, locked_write_paths: paths };
  } finally { db.close(); }
}

export async function finishTaskPacket(projectId: string, packetId: string, actorId: string, state: "IN_PROGRESS" | "VERIFYING" | "DONE" | "BLOCKED" | "FAILED" | "NEEDS_APPROVAL" | "CANCELLED", result: string, evidenceRefs: string[], verification: "passed" | "failed" | "not_run", fence?: number) {
  const project = await getApprovedProject(projectId); ensureSchema(); const db = openDatabase();
  try {
    const row = db.prepare("SELECT p.*,pl.root_identity FROM task_packets p JOIN task_plans pl ON pl.task_id=p.task_id JOIN tasks t ON t.id=p.task_id WHERE p.packet_id=? AND t.project_id=?").get(packetId, projectId) as { task_id: string; state: PacketState; actor_id: string | null; root_identity: string; lease_expires_at: string | null } | undefined;
    if (!row) throw new Error("TASK_PACKET_NOT_FOUND"); if (row.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    if (row.actor_id !== actorId || !row.lease_expires_at || row.lease_expires_at <= new Date().toISOString()) throw new Error("TASK_PACKET_LEASE_INVALID");
    if (state === "DONE" && (verification !== "passed" || evidenceRefs.length === 0)) throw new Error("VERIFY_FAILED");
    if (!result.trim() || result.length > 4000 || evidenceRefs.length > 30 || evidenceRefs.some((ref) => ref.length < 1 || ref.length > 500)) throw new Error("TASK_PACKET_RESULT_INVALID");
    const now = new Date().toISOString(); const safe = result.replace(/((?:authorization|cookie|token|password|secret)\s*[:=]\s*)[^\s,;]+/ig, "$1[REDACTED]").slice(0, 4000);
    if (!["CLAIMED", "IN_PROGRESS", "VERIFYING"].includes(row.state)) throw new Error("TASK_PACKET_TRANSITION_DENIED");
    const transaction = db.transaction(() => {
      const active = db.prepare("SELECT generation FROM task_packets WHERE packet_id=? AND state IN ('CLAIMED','IN_PROGRESS','VERIFYING') AND actor_id=? AND lease_expires_at>?").get(packetId,actorId,new Date().toISOString()) as {generation:number}|undefined;
      if (!active || (fence===undefined ? active.generation>1 : active.generation!==fence)) throw Error("TASK_PACKET_FENCE_INVALID");
      db.prepare("UPDATE task_packets SET state=?,blocked_reason=?,updated_at=?,lease_expires_at=CASE WHEN ? IN ('DONE','BLOCKED','FAILED','NEEDS_APPROVAL','CANCELLED') THEN NULL ELSE lease_expires_at END WHERE packet_id=?")
        .run(state, state === "BLOCKED" || state === "NEEDS_APPROVAL" ? safe : null, now, state, packetId);
      const insert = db.prepare("INSERT OR IGNORE INTO task_packet_evidence(packet_id,evidence_ref,result_json,created_at) VALUES (?,?,?,?)");
      for (const ref of evidenceRefs) insert.run(packetId, ref, JSON.stringify({ result: safe, verification }), now);
      if (["DONE","BLOCKED","FAILED","NEEDS_APPROVAL","CANCELLED"].includes(state)) db.prepare("DELETE FROM task_packet_locks WHERE packet_id=?").run(packetId);
      const counts = db.prepare("SELECT COUNT(*) AS total,SUM(state='DONE') AS done,SUM(state='BLOCKED') AS blocked FROM task_packets WHERE task_id=?").get(row.task_id) as { total: number; done: number; blocked: number };
      const planState = counts.done === counts.total ? "COMPLETED" : counts.blocked ? "BLOCKED" : "IN_PROGRESS";
      if (planState==="COMPLETED" && db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_continuations'").get()) {
        const continuation = db.prepare("SELECT watch FROM agent_continuations WHERE task_id=?").get(row.task_id) as {watch:string|null}|undefined;
        if (continuation?.watch) {
          const ci = JSON.parse(continuation.watch) as Watch;
          if (outstanding(ci).length) throw Error("AGENT_ACCEPTANCE_PENDING");
          const current = checkout(project.canonical_root);
          if (ci.sha!==current.sha || ci.branch!==current.branch || ci.repository!==current.repository)
            throw Error("AGENT_ACCEPTANCE_REVISION_CHANGED");
        }
      }
      db.prepare("UPDATE task_plans SET state=?,updated_at=? WHERE task_id=?").run(planState, now, row.task_id);
      db.prepare("UPDATE tasks SET status=?,updated_at=? WHERE id=?").run(planState, now, row.task_id);
    }); transaction.immediate();
    return { packet_id: packetId, state, verification, evidence_refs: evidenceRefs, updated_at: now };
  } finally { db.close(); }
}

export async function resumeTaskPlan(projectId: string, taskId: string) {
  const project = await getApprovedProject(projectId); ensureSchema(); const db = openDatabase();
  try {
    const plan = db.prepare(`SELECT p.root_identity,p.created_at,p.updated_at FROM task_plans p
      JOIN tasks t ON t.id=p.task_id WHERE p.task_id=? AND t.project_id=?`).get(taskId, projectId) as { root_identity: string; created_at: string; updated_at: string } | undefined;
    if (!plan) throw new Error("TASK_PLAN_NOT_FOUND"); if (plan.root_identity !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
    const now = new Date().toISOString();
    const expired = db.transaction(() => {
      const rows = db.prepare("UPDATE task_packets SET state='READY',actor_id=NULL,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state IN ('CLAIMED','IN_PROGRESS','VERIFYING') AND lease_expires_at<=? RETURNING packet_id").all(now,taskId,now) as Array<{packet_id:string}>;
      for (const item of rows) db.prepare("DELETE FROM task_packet_locks WHERE packet_id=?").run(item.packet_id);
      return rows;
    }).immediate();
    const current = await getProjectSourceIdentity(projectId);
    const resumed = await getTaskPlan(projectId, taskId);
    const original = resumed.source_revision as { branch: string | null; head: string | null; working_tree_sha256: string | null };
    const stale_fields = !current ? ["source_identity_unknown"] : [
      ...(original.branch !== current.branch ? ["branch"] : []),
      ...(original.head !== current.head ? ["head"] : []),
      ...(original.working_tree_sha256 !== current.working_tree_sha256 ? ["working_tree"] : []),
    ];
    return { ...resumed, source_identity: current, stale: stale_fields.length > 0, stale_fields, expired_claims_released: expired.map((item) => item.packet_id) };
  } finally { db.close(); }
}
