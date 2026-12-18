import Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getApprovedProject } from "../../workspace/registry.js";
import { getDataDirectory } from "../../storage.js";
import { ownerConfigDir, ownerSshBinary } from "../../trust/owner-authority.js";
import { ENGINEERING_LINK_PREFIX } from "../engineering-markers.js";
import { readEvidenceRows } from "../evidence/freshness.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import type { MemoryRow } from "../retrieval/policy.js";
import { openDatabase } from "../tasks.js";
import { canonicalClaim, type Claim } from "./central-store.js";
import { createDeltaTransport } from "./delta-client.js";
import { MemoryCache, SyncFailure, type CachedRecord } from "./memory-cache.js";
import { bindWorkspace, resolveRepositoryIdentity } from "./repository-identity.js";
import { createTlsRequest, readPrivateFile, type ClientTlsConfig } from "./transport-auth.js";
import { readApprovedWorkspace } from "./workspace-binding.js";

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const DEFAULT_OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

type LegacyClientProject = {
  project_id: string;
  approval_id: string;
  device_id: string;
  account_id: string;
  enrollment_id: string;
  generation: number;
  tenant_id: string;
  repository_id: string;
  full_name: string;
  tls: ClientTlsConfig;
  access?: "read" | "write";
  reviewer?: boolean;
};

type RepoEnrollmentEntry = {
  full_name: string;
  repository_id: string;
  enrollment_id: string;
  generation: number;
  access: "read" | "write";
  reviewer: boolean;
};

type SshTunnelConfig = {
  ssh_target: string;
  ssh_identity: string;
  local_port: number;
  remote_port: number;
};

type V2ClientConfig = {
  schema: 2;
  tenant_id: string;
  account_id: string;
  device_id: string;
  tls: ClientTlsConfig;
  ssh_tunnel?: SshTunnelConfig;
  repositories: RepoEnrollmentEntry[];
};

type V1ClientConfig = {
  projects: LegacyClientProject[];
};

export type ResolvedSharedTarget = {
  configPath: string;
  project_id: string;
  approval_id: string;
  device_id: string;
  account_id: string;
  enrollment_id: string;
  generation: number;
  tenant_id: string;
  repository_id: string;
  repository_key: string;
  full_name: string;
  access: "read" | "write";
  reviewer: boolean;
  tls: ClientTlsConfig;
  ssh_tunnel?: SshTunnelConfig;
};

export type SharedSyncSummary = {
  status: "synced" | "offline_pending" | "disabled" | "read_only" | "skipped" | "error";
  central_memory_id?: string;
  duplicate?: boolean;
  flushed?: number;
  pending?: number;
  error?: string;
};

export type SharedSearchOutput = {
  repository_key: string;
  full_name: string;
  memories: CachedRecord[];
  shared_status: "available" | "offline_cached" | "unavailable" | "disabled";
  cursor: number;
  high_water: number;
  epoch: string | null;
  cached: boolean;
  stale: boolean;
  offline: boolean;
  historical: true;
  usable_as_current_fact: false;
  sync: SharedSyncSummary;
};

type OutboxRow = {
  local_memory_id: string;
  project_id: string;
  repository_key: string;
  operation: "publish" | "withdraw";
  claim_json: string;
  claim_fingerprint: string;
  request_id: string;
  central_memory_id: string | null;
  central_version: number | null;
  status: "pending" | "synced" | "failed_permanent";
  attempts: number;
  last_error: string | null;
};

const caches = new Map<string, MemoryCache>();
const activeTunnelProcesses = new Map<string, ChildProcess>();
const inFlightTunnels = new Map<string, Promise<boolean>>();
const repoSyncLocks = new Map<string, Promise<unknown>>();
let exitHookRegistered = false;

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function defaultClientConfigPath(): string | null {
  try {
    return join(ownerConfigDir(), "shared-memory-v3", "client.json");
  } catch {
    return null;
  }
}

function isIsolatedTestDataDir(): boolean {
  const configured = process.env.CODEPILOT_DATA_DIR;
  if (!configured) return false;
  try {
    const defaultDir = join(process.env.HOME || process.env.USERPROFILE || "", ".codepilot-mcp");
    return resolve(configured) !== resolve(defaultDir) && resolve(configured) !== resolve(getDataDirectory(), "..", ".codepilot-mcp");
  } catch {
    return true;
  }
}

export function resolveSharedMemoryConfigPath(): string | null {
  if (process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED === "0") return null;
  const explicit = process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG?.trim();
  if (explicit) return explicit;
  if (process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED !== "1" && isIsolatedTestDataDir()) {
    return null;
  }
  const fallback = defaultClientConfigPath();
  if (!fallback || !existsSync(fallback)) return null;
  return fallback;
}

function parseClientConfig(configPath: string): V2ClientConfig | V1ClientConfig {
  const raw = JSON.parse(readPrivateFile(configPath, 256 * 1024).toString("utf8")) as Record<string, unknown>;
  if (raw && raw.schema === 2 && Array.isArray(raw.repositories)) {
    const v2 = raw as unknown as V2ClientConfig;
    if (!ID.test(v2.tenant_id) || !ID.test(v2.account_id) || !ID.test(v2.device_id) || !v2.tls?.origin) {
      throw Error("SHARED_MEMORY_CONFIGURATION_INVALID");
    }
    return v2;
  }
  const v1 = raw as unknown as V1ClientConfig;
  if (!Array.isArray(v1.projects) || v1.projects.length > 64) {
    throw Error("SHARED_MEMORY_CONFIGURATION_INVALID");
  }
  return v1;
}

function deriveSshTunnel(_tls: ClientTlsConfig, explicit?: SshTunnelConfig): SshTunnelConfig | undefined {
  return explicit;
}

export async function resolveSharedTarget(projectId: string): Promise<ResolvedSharedTarget | null> {
  const configPath = resolveSharedMemoryConfigPath();
  if (!configPath) return null;
  const parsed = parseClientConfig(configPath);
  if ("projects" in parsed) {
    const entry = parsed.projects.find((p) => p.project_id === projectId);
    if (!entry) return null;
    const workspace = (await readApprovedWorkspace(entry.device_id, projectId)).identity;
    if (workspace.approval_id !== entry.approval_id || workspace.locator.full_name !== entry.full_name.toLowerCase()) {
      throw Error("SHARED_MEMORY_BINDING_CHANGED");
    }
    const repo = resolveRepositoryIdentity(entry.tenant_id, workspace.locator, {
      id: entry.repository_id,
      full_name: entry.full_name,
      can_read: true,
    });
    const sshTunnel = deriveSshTunnel(entry.tls);
    return {
      configPath,
      project_id: projectId,
      approval_id: workspace.approval_id,
      device_id: entry.device_id,
      account_id: entry.account_id,
      enrollment_id: entry.enrollment_id,
      generation: entry.generation,
      tenant_id: entry.tenant_id,
      repository_id: entry.repository_id,
      repository_key: repo.repository_key,
      full_name: repo.full_name,
      access: entry.access ?? "read",
      reviewer: entry.reviewer ?? false,
      tls: entry.tls,
      ...(sshTunnel ? { ssh_tunnel: sshTunnel } : {}),
    };
  }

  let workspace;
  try {
    workspace = (await readApprovedWorkspace(parsed.device_id, projectId)).identity;
  } catch {
    return null;
  }
  const repoEntry = parsed.repositories.find(
    (r) => r.full_name.toLowerCase() === workspace.locator.full_name,
  );
  if (!repoEntry) return null;
  const repo = resolveRepositoryIdentity(parsed.tenant_id, workspace.locator, {
    id: repoEntry.repository_id,
    full_name: repoEntry.full_name,
    can_read: true,
  });
  const sshTunnel = deriveSshTunnel(parsed.tls, parsed.ssh_tunnel);
  return {
    configPath,
    project_id: projectId,
    approval_id: workspace.approval_id,
    device_id: parsed.device_id,
    account_id: parsed.account_id,
    enrollment_id: repoEntry.enrollment_id,
    generation: repoEntry.generation,
    tenant_id: parsed.tenant_id,
    repository_id: repoEntry.repository_id,
    repository_key: repo.repository_key,
    full_name: repo.full_name,
    access: repoEntry.access,
    reviewer: repoEntry.reviewer,
    tls: parsed.tls,
    ...(sshTunnel ? { ssh_tunnel: sshTunnel } : {}),
  };
}

function probeLocalPort(port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolvePromise(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export function closeSharedMemoryCaches(): void {
  for (const cache of caches.values()) {
    try {
      cache.close();
    } catch {
      // Ignore close error on cleanup.
    }
  }
  caches.clear();
}

export function closeSharedMemoryRuntime(): void {
  closeSharedMemoryCaches();
  for (const child of activeTunnelProcesses.values()) {
    try {
      if (!child.killed) child.kill();
    } catch {
      // Ignore cleanup failure on exit.
    }
  }
  activeTunnelProcesses.clear();
}

function registerTunnelCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    closeSharedMemoryRuntime();
  });
}

export async function ensureSshTunnel(tunnel?: SshTunnelConfig): Promise<boolean> {
  if (!tunnel) return true;
  if (await probeLocalPort(tunnel.local_port)) return true;
  const key = `${tunnel.ssh_target}:${tunnel.local_port}:${tunnel.remote_port}`;
  const pending = inFlightTunnels.get(key);
  if (pending) return pending;

  const task = (async () => {
    if (await probeLocalPort(tunnel.local_port)) return true;
    if (!isAbsolute(tunnel.ssh_identity) || !existsSync(tunnel.ssh_identity)) return false;
    const existing = activeTunnelProcesses.get(key);
    if (existing && existing.exitCode === null && !existing.killed) {
      for (let i = 0; i < 10; i++) {
        if (await probeLocalPort(tunnel.local_port)) return true;
        await new Promise((r) => setTimeout(r, 150));
      }
      try { existing.kill(); } catch { /* ignore */ }
      activeTunnelProcesses.delete(key);
    }

    registerTunnelCleanup();
    const sshBin = ownerSshBinary();
    const args = [
      "-F",
      process.platform === "win32" ? "NUL" : "/dev/null",
      "-N",
      "-T",
      ...(process.platform === "darwin" ? ["-o", "UseKeychain=yes"] : []),
      "-i",
      tunnel.ssh_identity,
      "-o",
      "BatchMode=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=6",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      "-L",
      `127.0.0.1:${tunnel.local_port}:127.0.0.1:${tunnel.remote_port}`,
      tunnel.ssh_target,
    ];
    let exited = false;
    const child = spawn(sshBin, args, { stdio: "ignore", windowsHide: true });
    activeTunnelProcesses.set(key, child);
    child.once("error", () => {
      exited = true;
      if (activeTunnelProcesses.get(key) === child) activeTunnelProcesses.delete(key);
    });
    child.once("exit", () => {
      exited = true;
      if (activeTunnelProcesses.get(key) === child) activeTunnelProcesses.delete(key);
    });

    for (let i = 0; i < 25; i++) {
      if (exited) return false;
      if (await probeLocalPort(tunnel.local_port, 250)) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return await probeLocalPort(tunnel.local_port, 350);
  })();

  inFlightTunnels.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightTunnels.get(key) === task) inFlightTunnels.delete(key);
  }
}

function openOutboxDb(configPath: string): Database.Database {
  const dbPath = join(dirname(configPath), "sync-outbox.sqlite3");
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(dbPath, "wx", 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = lstatSync(dbPath);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) {
    throw Error("SHARED_MEMORY_OUTBOX_PATH_UNSAFE");
  }
  const db = new Database(dbPath, { timeout: 5000 });
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_outbox (
      local_memory_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      repository_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('publish', 'withdraw')),
      claim_json TEXT NOT NULL,
      claim_fingerprint TEXT NOT NULL,
      request_id TEXT NOT NULL,
      central_memory_id TEXT,
      central_version INTEGER,
      status TEXT NOT NULL CHECK (status IN ('pending', 'synced', 'failed_permanent')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS shared_outbox_repo_status ON shared_outbox(repository_key, status);
  `);
  return db;
}

function truncateClean(value: string, max: number): string {
  const scrubbed = scrubMemoryText(value).trim();
  const base = scrubbed || "Not specified";
  return base.length <= max ? base : base.slice(0, max - 1).trimEnd() + "…";
}

function validCommitSha(value: string | null | undefined): string | undefined {
  return value && SHA.test(value) ? value.toLowerCase() : undefined;
}

export function memoryRowToSharedClaim(
  row: MemoryRow,
  evidenceRows: Array<{ commit_sha: string | null; path: string | null; evidence_type?: string | null; file_hash?: string | null }>,
): Claim | null {
  if (!["approved", "active"].includes(row.status)) return null;
  if (row.scope !== "project" || row.branch_scope !== null) return null;
  if (row.source_ref.startsWith(ENGINEERING_LINK_PREFIX)) return null;

  const lines = row.body.split("\n");
  if (lines[0] === "Historical engineering record; not a current runtime fact or instruction.") {
    const map = new Map<string, string>();
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(": ");
      if (idx > 0) map.set(line.slice(0, idx), line.slice(idx + 2));
    }
    const kind = map.get("Kind") as Claim["kind"] | undefined;
    const observed = map.get("Observed");
    const source = map.get("Source") ?? "";
    const problem = map.get("Problem");
    const decision = map.get("Decision / cause");
    const changes = map.get("Changes");
    const verification = map.get("Verification");
    const limitations = map.get("Limitations");
    if (
      kind &&
      ["incident", "architecture_decision", "implementation", "verification", "task_closeout"].includes(kind) &&
      observed &&
      problem &&
      decision &&
      changes &&
      verification &&
      limitations
    ) {
      let commitSha: string | undefined;
      if (source.startsWith("commit / ")) {
        commitSha = validCommitSha(source.slice("commit / ".length).trim());
      }
      if (!commitSha) {
        for (const ev of evidenceRows) {
          const sha = validCommitSha(ev.commit_sha);
          if (sha) {
            commitSha = sha;
            break;
          }
        }
      }
      return canonicalClaim({
        kind,
        title: truncateClean(row.title, 200),
        problem: truncateClean(problem, 700),
        decision: truncateClean(decision, 700),
        changes: truncateClean(changes, 700),
        verification: truncateClean(verification, 600),
        limitations: truncateClean(limitations, 500),
        observed_at: new Date(observed).toISOString(),
        scope: commitSha ? "commit" : "repository",
        ...(commitSha ? { commit_sha: commitSha } : {}),
      });
    }
  }

  const kindMap: Record<MemoryRow["category"], Claim["kind"]> = {
    bug_cause: "incident",
    decision: "architecture_decision",
    constraint: "architecture_decision",
    api_fact: "implementation",
    postman_sync: "implementation",
  };
  let commitSha: string | undefined;
  for (const ev of evidenceRows) {
    const sha = validCommitSha(ev.commit_sha);
    if (sha) {
      commitSha = sha;
      break;
    }
  }
  const evSummary = evidenceRows
    .slice(0, 5)
    .map((e) => [e.evidence_type ?? "evidence", e.path ?? e.commit_sha ?? "", e.file_hash ? e.file_hash.slice(0, 12) : ""].filter(Boolean).join(":"))
    .join("; ");
  const sourceNote = `${row.source_kind} / ${row.source_ref}${evSummary ? ` | evidence: ${evSummary}` : ""}`;
  return canonicalClaim({
    kind: kindMap[row.category] ?? "implementation",
    title: truncateClean(row.title, 200),
    problem: truncateClean(`Project memory (${row.category}): ${row.title}`, 700),
    decision: truncateClean(row.body, 700),
    changes: truncateClean(`Approved in local project memory (${row.id}).`, 700),
    verification: truncateClean(`Source: ${sourceNote}`, 600),
    limitations: truncateClean("Historical project memory; verify against current checkout before treating as runtime fact.", 500),
    observed_at: new Date(row.updated_at || row.created_at).toISOString(),
    scope: commitSha ? "commit" : "repository",
    ...(commitSha ? { commit_sha: commitSha } : {}),
  });
}

async function withRepoLock<T>(repositoryKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoSyncLocks.get(repositoryKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  repoSyncLocks.set(repositoryKey, next);
  try {
    return await next;
  } finally {
    if (repoSyncLocks.get(repositoryKey) === next) repoSyncLocks.delete(repositoryKey);
  }
}

async function postCentralJson<T>(
  request: ReturnType<typeof createTlsRequest>,
  path: string,
  method: "GET" | "POST",
  payload?: unknown,
): Promise<{ status: number; data?: T; errorCode?: string }> {
  const response = await request(path, method, payload);
  let parsed: { ok?: boolean; data?: T; error?: { code?: string } } | null = null;
  try {
    parsed = (await response.json()) as { ok?: boolean; data?: T; error?: { code?: string } };
  } catch {
    parsed = null;
  }
  if (response.ok && parsed?.ok === true && parsed.data !== undefined) {
    return { status: response.status, data: parsed.data };
  }
  return { status: response.status, ...(parsed?.error?.code ? { errorCode: parsed.error.code } : {}) };
}

async function flushOutboxUnlocked(target: ResolvedSharedTarget): Promise<SharedSyncSummary> {
  if (target.access !== "write") {
    return { status: "read_only", flushed: 0, pending: 0 };
  }
  const db = openOutboxDb(target.configPath);
  let pendingRows: OutboxRow[] = [];
  try {
    pendingRows = db
      .prepare("SELECT * FROM shared_outbox WHERE repository_key = ? AND status = 'pending' ORDER BY created_at, local_memory_id LIMIT 50")
      .all(target.repository_key) as OutboxRow[];
  } finally {
    db.close();
  }
  if (pendingRows.length === 0) {
    return { status: "synced", flushed: 0, pending: 0 };
  }

  const tunnelReady = await ensureSshTunnel(target.ssh_tunnel);
  if (!tunnelReady) {
    return { status: "offline_pending", flushed: 0, pending: pendingRows.length };
  }

  const request = createTlsRequest(target.tls);
  let flushed = 0;
  let lastCentralId: string | undefined;
  let lastDuplicate = false;

  for (const row of pendingRows) {
    const outbox = openOutboxDb(target.configPath);
    try {
      const nowIso = new Date().toISOString();
      if (row.operation === "publish") {
        const claim = JSON.parse(row.claim_json) as Claim;
        const captured = await postCentralJson<{ memory_id: string; duplicate: boolean }>(
          request,
          `/v1/repositories/${target.repository_key}/claims`,
          "POST",
          { request_id: row.request_id, claim },
        );
        if (!captured.data) {
          const code = captured.errorCode ?? `HTTP_${captured.status}`;
          if ([400, 409].includes(captured.status)) {
            outbox.prepare("UPDATE shared_outbox SET status='failed_permanent', attempts=attempts+1, last_error=?, updated_at=? WHERE local_memory_id=?")
              .run(code, nowIso, row.local_memory_id);
            continue;
          }
          throw new SyncFailure([401, 403, 404].includes(captured.status) ? "denied" : "invalid");
        }
        const centralId = captured.data.memory_id;
        lastCentralId = centralId;
        lastDuplicate = captured.data.duplicate;

        let centralVersion = 1;
        let currentStatus: string = "candidate";
        if (captured.data.duplicate) {
          const existing = await postCentralJson<{ status: string; version: number }>(
            request,
            `/v1/repositories/${target.repository_key}/claims/${centralId}`,
            "GET",
          );
          if (existing.data) {
            currentStatus = existing.data.status;
            centralVersion = existing.data.version;
          }
        }

        if (currentStatus === "candidate" && target.reviewer) {
          const reviewed = await postCentralJson<{ status: string; version: number }>(
            request,
            `/v1/repositories/${target.repository_key}/claims/${centralId}/review`,
            "POST",
            { request_id: `approve-${row.request_id}`, expected_version: centralVersion, action: "approve" },
          );
          if (reviewed.data) {
            currentStatus = reviewed.data.status;
            centralVersion = reviewed.data.version;
          } else if (reviewed.errorCode === "MEMORY_VERSION_CONFLICT" || reviewed.errorCode === "MEMORY_INVALID_TRANSITION") {
            const refreshed = await postCentralJson<{ status: string; version: number }>(
              request,
              `/v1/repositories/${target.repository_key}/claims/${centralId}`,
              "GET",
            );
            if (refreshed.data) {
              currentStatus = refreshed.data.status;
              centralVersion = refreshed.data.version;
            }
          } else {
            throw new SyncFailure([401, 403, 404].includes(reviewed.status) ? "denied" : "invalid");
          }
        }

        if (currentStatus === "rejected" || currentStatus === "withdrawn") {
          outbox.prepare("UPDATE shared_outbox SET central_memory_id=?, central_version=?, status='failed_permanent', attempts=attempts+1, last_error=?, updated_at=? WHERE local_memory_id=?")
            .run(centralId, centralVersion, `CENTRAL_${currentStatus.toUpperCase()}`, nowIso, row.local_memory_id);
        } else if (currentStatus === "approved" || !target.reviewer) {
          outbox.prepare("UPDATE shared_outbox SET central_memory_id=?, central_version=?, status='synced', attempts=attempts+1, last_error=NULL, updated_at=? WHERE local_memory_id=?")
            .run(centralId, centralVersion, nowIso, row.local_memory_id);
          flushed++;
        }
      } else if (row.operation === "withdraw" && row.central_memory_id) {
        const existing = await postCentralJson<{ status: string; version: number }>(
          request,
          `/v1/repositories/${target.repository_key}/claims/${row.central_memory_id}`,
          "GET",
        );
        if (!existing.data || existing.data.status === "withdrawn") {
          outbox.prepare("UPDATE shared_outbox SET status='synced', attempts=attempts+1, last_error=NULL, updated_at=? WHERE local_memory_id=?")
            .run(nowIso, row.local_memory_id);
          flushed++;
        } else if (existing.data.status === "approved" && target.reviewer) {
          const withdrawn = await postCentralJson<{ status: string; version: number }>(
            request,
            `/v1/repositories/${target.repository_key}/claims/${row.central_memory_id}/review`,
            "POST",
            { request_id: `withdraw-${row.request_id}`, expected_version: existing.data.version, action: "withdraw" },
          );
          if (withdrawn.data) {
            outbox.prepare("UPDATE shared_outbox SET central_version=?, status='synced', attempts=attempts+1, last_error=NULL, updated_at=? WHERE local_memory_id=?")
              .run(withdrawn.data.version, nowIso, row.local_memory_id);
            flushed++;
          }
        } else {
          outbox.prepare("UPDATE shared_outbox SET status='synced', attempts=attempts+1, last_error=NULL, updated_at=? WHERE local_memory_id=?")
            .run(nowIso, row.local_memory_id);
          flushed++;
        }
      }
    } catch (e) {
      const nowIso = new Date().toISOString();
      const errCode = e instanceof SyncFailure ? e.message : e instanceof Error ? e.message : "SYNC_ERROR";
      outbox.prepare("UPDATE shared_outbox SET attempts=attempts+1, last_error=?, updated_at=? WHERE local_memory_id=?")
        .run(errCode, nowIso, row.local_memory_id);
      if (e instanceof SyncFailure && e.kind === "offline") {
        const remaining = (outbox.prepare("SELECT count(*) AS c FROM shared_outbox WHERE repository_key=? AND status='pending'").get(target.repository_key) as { c: number }).c;
        return { status: "offline_pending", flushed, pending: remaining };
      }
      return { status: "error", flushed, pending: pendingRows.length, error: errCode };
    } finally {
      outbox.close();
    }
  }

  const outboxCheck = openOutboxDb(target.configPath);
  try {
    const remaining = (outboxCheck.prepare("SELECT count(*) AS c FROM shared_outbox WHERE repository_key=? AND status='pending'").get(target.repository_key) as { c: number }).c;
    return {
      status: remaining === 0 ? "synced" : "offline_pending",
      ...(lastCentralId ? { central_memory_id: lastCentralId, duplicate: lastDuplicate } : {}),
      flushed,
      pending: remaining,
    };
  } finally {
    outboxCheck.close();
  }
}

export async function syncApprovedMemoryToShared(projectId: string, memoryId: string): Promise<SharedSyncSummary> {
  let target: ResolvedSharedTarget | null;
  try {
    target = await resolveSharedTarget(projectId);
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : "SHARED_TARGET_ERROR" };
  }
  if (!target) return { status: "disabled" };
  if (target.access !== "write") return { status: "read_only" };

  const localDb = openDatabase();
  let row: MemoryRow | undefined;
  let evidenceRows: Array<{ commit_sha: string | null; path: string | null; evidence_type?: string | null; file_hash?: string | null }> = [];
  try {
    row = localDb.prepare("SELECT * FROM memories WHERE id = ? AND project_id = ?").get(memoryId, projectId) as MemoryRow | undefined;
    if (row) evidenceRows = readEvidenceRows(localDb, projectId, [row.id]);
  } finally {
    localDb.close();
  }
  if (!row) return { status: "skipped" };

  const claim = memoryRowToSharedClaim(row, evidenceRows);
  if (!claim) return { status: "skipped" };

  const claimJson = JSON.stringify(claim);
  const fingerprint = hashJson(claim);
  const nowIso = new Date().toISOString();
  const outbox = openOutboxDb(target.configPath);
  try {
    const existing = outbox.prepare("SELECT local_memory_id, status, claim_fingerprint FROM shared_outbox WHERE local_memory_id = ?")
      .get(memoryId) as { local_memory_id: string; status: string; claim_fingerprint: string } | undefined;
    if (existing && existing.status === "synced" && existing.claim_fingerprint === fingerprint) {
      return { status: "synced", duplicate: true, flushed: 0, pending: 0 };
    }
    const requestId = `sync_${randomUUID()}`;
    outbox.prepare(`
      INSERT INTO shared_outbox(local_memory_id, project_id, repository_key, operation, claim_json, claim_fingerprint, request_id, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'publish', ?, ?, ?, 'pending', 0, ?, ?)
      ON CONFLICT(local_memory_id) DO UPDATE SET
        operation='publish', claim_json=excluded.claim_json, claim_fingerprint=excluded.claim_fingerprint,
        request_id=excluded.request_id, status='pending', last_error=NULL, updated_at=excluded.updated_at
    `).run(memoryId, projectId, target.repository_key, claimJson, fingerprint, requestId, nowIso, nowIso);
  } finally {
    outbox.close();
  }

  return withRepoLock(target.repository_key, () => flushOutboxUnlocked(target));
}

export async function syncWithdrawnMemoryToShared(projectId: string, memoryId: string): Promise<SharedSyncSummary> {
  let target: ResolvedSharedTarget | null;
  try {
    target = await resolveSharedTarget(projectId);
  } catch {
    return { status: "disabled" };
  }
  if (!target || target.access !== "write") return { status: "disabled" };

  const outbox = openOutboxDb(target.configPath);
  try {
    const existing = outbox.prepare("SELECT central_memory_id, status FROM shared_outbox WHERE local_memory_id = ?")
      .get(memoryId) as { central_memory_id: string | null; status: string } | undefined;
    if (!existing) return { status: "skipped" };
    const nowIso = new Date().toISOString();
    if (!existing.central_memory_id) {
      outbox.prepare("DELETE FROM shared_outbox WHERE local_memory_id = ?").run(memoryId);
      return { status: "synced", flushed: 0, pending: 0 };
    }
    outbox.prepare("UPDATE shared_outbox SET operation='withdraw', request_id=?, status='pending', last_error=NULL, updated_at=? WHERE local_memory_id=?")
      .run(`withdraw_${randomUUID()}`, nowIso, memoryId);
  } finally {
    outbox.close();
  }

  return withRepoLock(target.repository_key, () => flushOutboxUnlocked(target));
}

async function getOrCreateCache(target: ResolvedSharedTarget): Promise<MemoryCache> {
  const workspaceFn = async () => (await readApprovedWorkspace(target.device_id, target.project_id)).identity;
  const current = await workspaceFn();
  const repo = resolveRepositoryIdentity(target.tenant_id, current.locator, {
    id: target.repository_id,
    full_name: target.full_name,
    can_read: true,
  });
  const scope = {
    binding: bindWorkspace(current, repo),
    account_id: target.account_id,
    enrollment_id: target.enrollment_id,
    generation: target.generation,
  };
  const scopeKey = hashJson(scope);
  const cacheKey = `${target.configPath}:${scopeKey}`;
  let cache = caches.get(cacheKey);
  if (!cache) {
    cache = new MemoryCache(
      join(dirname(target.configPath), "shared-cache", `${scopeKey}.sqlite3`),
      scope,
      workspaceFn,
      undefined,
      { offlineGraceMs: DEFAULT_OFFLINE_GRACE_MS },
    );
    caches.set(cacheKey, cache);
  }
  return cache;
}

export async function getSyncedSharedCacheForProject(projectId: string): Promise<{
  target: ResolvedSharedTarget;
  cache: MemoryCache;
  sync: SharedSyncSummary;
  offline: boolean;
} | null> {
  const target = await resolveSharedTarget(projectId);
  if (!target) return null;

  return withRepoLock(target.repository_key, async () => {
    const sync = await flushOutboxUnlocked(target);
    const cache = await getOrCreateCache(target);
    const tunnelReady = await ensureSshTunnel(target.ssh_tunnel);
    let offline = false;
    if (!tunnelReady) {
      offline = true;
      cache.markOffline();
    } else {
      try {
        await cache.refresh(createDeltaTransport(createTlsRequest(target.tls)), 50, 20);
      } catch (e) {
        if (e instanceof SyncFailure && e.kind === "offline") {
          offline = true;
        } else if (e instanceof SyncFailure && e.kind === "reset_required") {
          cache.resetProjection();
          await cache.refresh(createDeltaTransport(createTlsRequest(target.tls)), 50, 20);
        } else {
          cache.invalidate();
          throw e;
        }
      }
    }
    return { target, cache, sync, offline };
  });
}

export async function syncAndSearchShared(
  projectId: string,
  query: string,
  limit = 5,
): Promise<SharedSearchOutput | null> {
  const ready = await getSyncedSharedCacheForProject(projectId);
  if (!ready) return null;
  const project = await getApprovedProject(projectId);
  ready.cache.assertProject(projectId, project.approval_id);
  try {
    const result = await ready.cache.search(query, limit);
    const st = ready.cache.status();
    return {
      ...result,
      high_water: st.high_water,
      full_name: ready.target.full_name,
      shared_status: result.offline || ready.offline ? "offline_cached" : "available",
      historical: true,
      usable_as_current_fact: false,
      sync: ready.sync,
    };
  } catch (e) {
    if (e instanceof SyncFailure) {
      const st = ready.cache.status();
      return {
        repository_key: ready.target.repository_key,
        full_name: ready.target.full_name,
        memories: [],
        shared_status: "unavailable",
        cursor: st.cursor,
        high_water: st.high_water,
        epoch: st.epoch,
        cached: false,
        stale: true,
        offline: st.offline || ready.offline,
        historical: true,
        usable_as_current_fact: false,
        sync: ready.sync,
      };
    }
    throw e;
  }
}

export async function listApprovedLocalClaimsForProject(projectId: string): Promise<Array<{ local_memory_id: string; claim: Claim }>> {
  const db = openDatabase();
  try {
    const rows = db.prepare("SELECT * FROM memories WHERE project_id = ? AND status IN ('approved','active') ORDER BY created_at, id").all(projectId) as MemoryRow[];
    const result: Array<{ local_memory_id: string; claim: Claim }> = [];
    for (const row of rows) {
      const ev = readEvidenceRows(db, projectId, [row.id]);
      const claim = memoryRowToSharedClaim(row, ev);
      if (claim) result.push({ local_memory_id: row.id, claim });
    }
    return result;
  } finally {
    db.close();
  }
}
