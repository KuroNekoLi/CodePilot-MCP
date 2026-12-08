import {centralTrust} from "../trust/manager.js";
import { randomUUID, createHash } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import { hasSecretText, hasSecretDiff } from "../git/secret-scanner.js";
import { getApprovedProject, requireProjectWriteAccess, resolveProjectFilePath } from "../workspace/registry.js";
import { getDataDirectory } from "../storage.js";

export type FileChangeInput =
  | { kind: "create"; path: string; content: string }
  | { kind: "update"; path: string; expected_file_hash: string; content: string }
  | { kind: "delete"; path: string; expected_file_hash: string }
  | { kind: "move"; from: string; to: string; expected_file_hash: string };

export class ChangePathConflictError extends Error {
  readonly details: { path: string; first_operation: number; conflicting_operation: number };
  constructor(path: string, firstOperation: number, conflictingOperation: number) {
    super("CHANGE_PATH_DUPLICATED");
    this.name = "ChangePathConflictError";
    // Human-readable operation numbers, in the order supplied by the caller.
    this.details = { path, first_operation: firstOperation + 1, conflicting_operation: conflictingOperation + 1 };
  }
}

type PreparedChange = {
  kind: FileChangeInput["kind"];
  from?: string;
  to: string;
  expected_hash?: string;
  old_content?: string;
  new_content?: string;
};

type ChangeSet = {
  proposal_id: string;
  project_id: string;
  state: "pending_approval" | "approved" | "applied" | "rejected";
  created_at: string;
  changes: PreparedChange[];
  approval_id?: string;
  permission_revision?:number;
};

const MAX_FILES = 50;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const TTL_MS = 10 * 60 * 1000;

function proposalFile(): string { return resolve(getDataDirectory(), "change-sets.json"); }
function sha256(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function assertFresh(set: ChangeSet): void { if (Date.now() - Date.parse(set.created_at) > TTL_MS) throw new Error("CHANGE_SET_EXPIRED"); }
function checkText(value: string, path: string): void {
  if (Buffer.byteLength(value, "utf8") > MAX_FILE_BYTES) throw new Error("CHANGE_FILE_TOO_LARGE");
  if (hasSecretText(value, path)) throw new Error("SECRET_LEAK_PREVENTED");
}

async function readAll(): Promise<ChangeSet[]> {
  try { return JSON.parse(await readFile(proposalFile(), "utf8")) as ChangeSet[]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
async function saveAll(items: ChangeSet[]): Promise<void> {
  const file = proposalFile();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(items, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temp, file);
}

function normalizePath(input: string): string {
  if (!input || input.includes("\0") || isAbsolute(input)) throw new Error("INVALID_CHANGE_PATH");
  const normalized = input.replaceAll("\\", "/");
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new Error("INVALID_CHANGE_PATH");
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new Error("GIT_METADATA_PATH_DENIED");
  if (/(^|\/)(\.env(?:\..*)?|credentials(?:\.json)?|secrets?\.ya?ml|id_rsa|id_ed25519)$/i.test(normalized)) throw new Error("SENSITIVE_FILE_DENIED");
  return normalized;
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function validateNewPath(projectId: string, path: string): Promise<string> {
  const project = await getApprovedProject(projectId);
  const normalized = normalizePath(path);
  const candidate = resolve(project.canonical_root, normalized);
  if (!within(project.canonical_root, candidate)) throw new Error("PATH_ESCAPE_DENIED");
  const parent = await realpath(dirname(candidate)).catch(() => { throw new Error("CHANGE_PARENT_NOT_FOUND"); });
  if (!within(project.canonical_root, parent)) throw new Error("PATH_ESCAPE_DENIED");
  let walk = project.canonical_root;
  for (const part of relative(project.canonical_root, candidate).split(sep)) {
    walk = resolve(walk, part);
    try {
      const info = await lstat(walk);
      if (info.isSymbolicLink()) throw new Error("SYMLINK_WRITE_DENIED");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  try { await lstat(candidate); throw new Error("CHANGE_TARGET_EXISTS"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return normalized;
}

async function readExisting(projectId: string, path: string, expectedHash: string) {
  const requested = normalizePath(path);
  const project = await getApprovedProject(projectId);
  let lexical = project.canonical_root;
  for (const part of requested.split("/")) {
    lexical = resolve(lexical, part);
    try {
      if ((await lstat(lexical)).isSymbolicLink()) throw new Error("SYMLINK_WRITE_DENIED");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("PATH_NOT_FOUND");
      throw error;
    }
  }
  const target = await resolveProjectFilePath(projectId, requested);
  const content = await readFile(target.realFile, "utf8");
  if (sha256(content) !== expectedHash) throw new Error("STALE_FILE_HASH");
  checkText(content, requested);
  const parts = target.normalized.split("/");
  let walk = target.project.canonical_root;
  for (const part of parts) { walk = resolve(walk, part); if ((await lstat(walk)).isSymbolicLink()) throw new Error("SYMLINK_WRITE_DENIED"); }
  return { path: target.normalized, content, file: target.realFile };
}

function renderDiff(change: PreparedChange): string {
  const from = change.old_content ?? "";
  const to = change.new_content ?? "";
  const oldName = change.kind === "create" ? "/dev/null" : change.from ?? change.to;
  const newName = change.kind === "delete" ? "/dev/null" : change.to;
  const diff = createTwoFilesPatch(oldName, newName, from, to, change.kind === "create" ? "(new file)" : "current", change.kind === "delete" ? "(deleted)" : "proposed", { context: 2 });
  if (hasSecretDiff(diff, change.to)) throw new Error("SECRET_LEAK_PREVENTED");
  return diff;
}

export async function previewChangeSet(projectId: string, inputs: FileChangeInput[]) {
  if (!inputs.length || inputs.length > MAX_FILES) throw new Error("CHANGE_SET_FILE_COUNT_INVALID");
  const touched = new Map<string, number>();
  const changes: PreparedChange[] = [];
  let totalBytes = 0;
  for (const [operationIndex, input] of inputs.entries()) {
    if (input.kind === "create") {
      const to = await validateNewPath(projectId, input.path);
      checkText(input.content, to);
      totalBytes += Buffer.byteLength(input.content, "utf8");
      changes.push({ kind: input.kind, to, new_content: input.content });
    } else if (input.kind === "update") {
      const existing = await readExisting(projectId, input.path, input.expected_file_hash);
      checkText(input.content, existing.path);
      totalBytes += Buffer.byteLength(existing.content, "utf8") + Buffer.byteLength(input.content, "utf8");
      changes.push({ kind: input.kind, from: existing.path, to: existing.path, expected_hash: input.expected_file_hash, old_content: existing.content, new_content: input.content });
    } else if (input.kind === "delete") {
      const existing = await readExisting(projectId, input.path, input.expected_file_hash);
      totalBytes += Buffer.byteLength(existing.content, "utf8");
      changes.push({ kind: input.kind, from: existing.path, to: existing.path, expected_hash: input.expected_file_hash, old_content: existing.content });
    } else {
      const existing = await readExisting(projectId, input.from, input.expected_file_hash);
      const to = await validateNewPath(projectId, input.to);
      checkText(existing.content, to);
      totalBytes += Buffer.byteLength(existing.content, "utf8");
      changes.push({ kind: input.kind, from: existing.path, to, expected_hash: input.expected_file_hash, old_content: existing.content, new_content: existing.content });
    }
    const change = changes.at(-1)!;
    // Updates/deletes intentionally use the same source and destination. Only
    // sharing a path BETWEEN operations is a conflict, not within one operation.
    const keys = new Set([change.from, change.to].filter((item): item is string => item !== undefined).map((item) => process.platform === "win32" ? item.toLowerCase() : item));
    for (const key of keys) {
      const firstOperation = touched.get(key);
      if (firstOperation !== undefined) throw new ChangePathConflictError(key, firstOperation, operationIndex);
      touched.set(key, operationIndex);
    }
  }
  if (totalBytes > MAX_TOTAL_BYTES) throw new Error("CHANGE_SET_TOO_LARGE");
  const diff = changes.map(renderDiff).join("\n");
  if (Buffer.byteLength(diff, "utf8") > MAX_FILE_BYTES) throw new Error("CHANGE_FILE_TOO_LARGE");
  if (Buffer.byteLength(diff, "utf8") > MAX_TOTAL_BYTES) throw new Error("CHANGE_SET_DIFF_TOO_LARGE");
  const set: ChangeSet = { proposal_id: `changes_${randomUUID().replaceAll("-", "")}`, project_id: projectId, state: "pending_approval", created_at: new Date().toISOString(), changes };
  const all = await readAll();
  all.push(set);
  await saveAll(all);
  return { proposal_id: set.proposal_id, project_id: projectId, status: set.state, files: changes.map((change) => ({ kind: change.kind, from: change.from ?? null, to: change.to, expected_hash: change.expected_hash ?? null, new_hash: change.new_content === undefined ? null : sha256(change.new_content) })), diff, diff_hash: sha256(diff) };
}

export async function getChangeSetPreview(proposalId: string) {
  const set = (await readAll()).find((item) => item.proposal_id === proposalId);
  if (!set) throw new Error("CHANGE_SET_NOT_FOUND");
  assertFresh(set);
  if (set.state !== "pending_approval") throw new Error("CHANGE_SET_NOT_PENDING");
  for (const change of set.changes) {
    if (change.from) await readExisting(set.project_id, change.from, change.expected_hash!);
    if (change.kind === "create" || change.kind === "move") await validateNewPath(set.project_id, change.to);
    if (change.new_content !== undefined) checkText(change.new_content, change.to);
  }
  const diff = set.changes.map(renderDiff).join("\n");
  return { set, diff };
}

export async function approveChangeSet(proposalId: string): Promise<{ approval_id: string }> {
  const all = await readAll();
  const index = all.findIndex((item) => item.proposal_id === proposalId);
  const set = all[index];
  if (!set || set.state !== "pending_approval") throw new Error("CHANGE_SET_NOT_PENDING");
  await getChangeSetPreview(proposalId);
  const approvalId = `changes_approval_${randomUUID().replaceAll("-", "")}`;
  all[index] = { ...set, state: "approved", approval_id: approvalId,permission_revision:centralTrust.assertRunning().revision };
  await saveAll(all);
  return { approval_id: approvalId };
}

export async function denyChangeSet(proposalId: string): Promise<void> {
  const all = await readAll();
  const index = all.findIndex((item) => item.proposal_id === proposalId);
  const set = all[index];
  if (!set || set.state !== "pending_approval") throw new Error("CHANGE_SET_NOT_PENDING");
  assertFresh(set);
  all[index] = { ...set, state: "rejected" };
  await saveAll(all);
}

export async function applyApprovedChangeSet(proposalId: string, approvalId: string) {
  const all = await readAll();
  const index = all.findIndex((item) => item.proposal_id === proposalId);
  const set = all[index];
  if (!set || set.state !== "approved" || set.approval_id !== approvalId) throw new Error("APPROVAL_REQUIRED");
  if((set.permission_revision??0)!==centralTrust.assertRunning().revision)throw Error("TRUST_AUTHORIZATION_CHANGED");
  assertFresh(set);
  const project = await requireProjectWriteAccess(set.project_id);
  const backups: Array<{ original: string; backup: string; expected_hash: string }> = [];
  const installs: Array<{ temp: string; target: string }> = [];
  const installed: string[] = [];
  try {
    for (const change of set.changes) {
      if (change.from) {
        const source = await readExisting(set.project_id, change.from, change.expected_hash!);
        const backup = resolve(dirname(source.file), `.codepilot-backup-${randomUUID()}.tmp`);
        backups.push({ original: source.file, backup, expected_hash: change.expected_hash! });
      }
      if (change.kind === "create" || change.kind === "move") await validateNewPath(set.project_id, change.to);
      if (change.new_content !== undefined) {
        checkText(change.new_content, change.to);
        const target = resolve(project.canonical_root, change.to);
        const temp = resolve(dirname(target), `.codepilot-stage-${randomUUID()}.tmp`);
        const mode = change.from ? (await stat(resolve(project.canonical_root, change.from))).mode & 0o777 : 0o600;
        await writeFile(temp, change.new_content, { flag: "wx", mode });
        installs.push({ temp, target });
      }
    }
    for (const entry of backups) {
      await rename(entry.original, entry.backup);
      if (sha256(await readFile(entry.backup, "utf8")) !== entry.expected_hash) throw new Error("STALE_FILE_HASH");
    }
    for (const entry of installs) {
      await link(entry.temp, entry.target);
      installed.push(entry.target);
      await rm(entry.temp, { force: true });
    }
    all[index] = { ...set, state: "applied" };
    await saveAll(all);
    for (const entry of backups) await rm(entry.backup, { force: true }).catch(() => undefined);
  } catch (error) {
    for (const path of installed.reverse()) await rm(path, { force: true }).catch(() => undefined);
    for (const entry of backups.reverse()) {
      try { await rename(entry.backup, entry.original); } catch { /* retain recovery file when the OS prevents rollback */ }
    }
    for (const entry of installs) await rm(entry.temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return { status: "applied", proposal_id: proposalId, project_id: set.project_id, files: set.changes.map((change) => ({ kind: change.kind, from: change.from ?? null, to: change.to, file_hash: change.new_content === undefined ? null : sha256(change.new_content) })) };
}
