import {centralTrust} from "../trust/manager.js";
import { randomUUID, createHash } from "node:crypto";
import { lstat, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createPatch } from "diff";
import { getApprovedProject, requireProjectWriteAccess, resolveProjectFilePath } from "../workspace/registry.js";
import { getDataDirectory } from "../storage.js";

type PatchProposal = {
  proposal_id: string;
  project_id: string;
  relative_path: string;
  expected_file_hash: string;
  search_text: string;
  replacement_text: string;
  state: "pending_approval" | "approved" | "applied" | "rejected";
  approval_id?: string;
  permission_revision?:number;
  created_at: string;
};

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PATCH_BYTES = 20 * 1024;
const PROPOSAL_TTL_MS = 10 * 60 * 1000;

function dataDirectory(): string {
  return getDataDirectory();
}

function proposalFile(): string {
  return resolve(dataDirectory(), "patch-proposals.json");
}

async function readAll(): Promise<PatchProposal[]> {
  try {
    return JSON.parse(await readFile(proposalFile(), "utf8")) as PatchProposal[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function saveAll(proposals: PatchProposal[]): Promise<void> {
  const dir = dataDirectory();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = proposalFile();
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(proposals, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, target);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function assertNotExpired(proposal: PatchProposal): void {
  if (Date.now() - Date.parse(proposal.created_at) > PROPOSAL_TTL_MS) throw new Error("PATCH_PROPOSAL_EXPIRED");
}

function rejectCredentialLikeText(value: string): void {
  const patterns = [
    /(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*(?:(?:bearer|basic)\s+)?[A-Za-z0-9._~+/=-]{12,}/i,
    /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret)\s*[:=]\s*["']?[^\s"']{8,}/i,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  ];
  if (patterns.some((pattern) => pattern.test(value))) throw new Error("SECRET_LEAK_PREVENTED");
}

async function getCurrent(proposal: PatchProposal) {
  const project = await getApprovedProject(proposal.project_id);
  const target = await resolveProjectFilePath(proposal.project_id, proposal.relative_path);
  const pathParts = proposal.relative_path.replaceAll("\\", "/").split("/").filter(Boolean);
  let walked = project.canonical_root;
  for (const part of pathParts) {
    walked = resolve(walked, part);
    if ((await lstat(walked)).isSymbolicLink()) throw new Error("SYMLINK_WRITE_DENIED");
  }
  const content = await readFile(target.realFile, "utf8");
  if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw new Error("FILE_TOO_LARGE");
  return { project, target, content };
}

function updatedContent(content: string, proposal: PatchProposal): string {
  if (sha256(content) !== proposal.expected_file_hash) throw new Error("STALE_FILE_HASH");
  const first = content.indexOf(proposal.search_text);
  if (first < 0 || content.indexOf(proposal.search_text, first + proposal.search_text.length) >= 0) {
    throw new Error("PATCH_CONTEXT_NOT_UNIQUE");
  }
  return content.slice(0, first) + proposal.replacement_text + content.slice(first + proposal.search_text.length);
}

export async function previewCodePatch(input: {
  project_id: string;
  path: string;
  expected_file_hash: string;
  search_text: string;
  replacement_text: string;
}) {
  if (!input.search_text || input.search_text.length > MAX_PATCH_BYTES || input.replacement_text.length > MAX_PATCH_BYTES) {
    throw new Error("PATCH_SIZE_INVALID");
  }
  rejectCredentialLikeText(input.search_text);
  rejectCredentialLikeText(input.replacement_text);
  const provisional: PatchProposal = {
    proposal_id: "preview",
    project_id: input.project_id,
    relative_path: input.path,
    expected_file_hash: input.expected_file_hash,
    search_text: input.search_text,
    replacement_text: input.replacement_text,
    state: "pending_approval",
    created_at: new Date().toISOString(),
  };
  const { content } = await getCurrent(provisional);
  const updated = updatedContent(content, provisional);
  const diff = createPatch(input.path, content, updated, "current", "proposed", { context: 3 });
  rejectCredentialLikeText(diff);
  if (Buffer.byteLength(diff, "utf8") > MAX_PATCH_BYTES) throw new Error("PATCH_PREVIEW_TOO_LARGE");
  const proposal: PatchProposal = { ...provisional, proposal_id: `patch_${randomUUID().replaceAll("-", "")}` };
  const proposals = await readAll();
  proposals.push(proposal);
  await saveAll(proposals);
  return { proposal_id: proposal.proposal_id, file_hash: proposal.expected_file_hash, diff, status: "pending_local_approval" };
}

export async function getPatchPreview(proposalId: string) {
  const proposal = (await readAll()).find((entry) => entry.proposal_id === proposalId);
  if (!proposal) throw new Error("PATCH_PROPOSAL_NOT_FOUND");
  assertNotExpired(proposal);
  if (proposal.state !== "pending_approval") throw new Error("PATCH_PROPOSAL_NOT_PENDING");
  const { content } = await getCurrent(proposal);
  const updated = updatedContent(content, proposal);
  const diff = createPatch(proposal.relative_path, content, updated, "current", "proposed", { context: 3 });
  rejectCredentialLikeText(diff);
  return { proposal, diff };
}

export async function approvePatch(proposalId: string): Promise<{ approval_id: string }> {
  const proposals = await readAll();
  const index = proposals.findIndex((entry) => entry.proposal_id === proposalId);
  const proposal = proposals[index];
  if (!proposal || proposal.state !== "pending_approval") throw new Error("PATCH_PROPOSAL_NOT_PENDING");
  assertNotExpired(proposal);
  const { content } = await getCurrent(proposal);
  updatedContent(content, proposal);
  const approvalId = `approval_${randomUUID().replaceAll("-", "")}`;
  proposals[index] = { ...proposal, state: "approved", approval_id: approvalId,permission_revision:centralTrust.assertRunning().revision };
  await saveAll(proposals);
  return { approval_id: approvalId };
}

export async function denyPatch(proposalId: string): Promise<void> {
  const proposals = await readAll();
  const index = proposals.findIndex((entry) => entry.proposal_id === proposalId);
  const proposal = proposals[index];
  if (!proposal || proposal.state !== "pending_approval") throw new Error("PATCH_PROPOSAL_NOT_PENDING");
  assertNotExpired(proposal);
  proposals[index] = { ...proposal, state: "rejected" };
  await saveAll(proposals);
}

export async function applyApprovedPatch(proposalId: string, approvalId: string) {
  const proposals = await readAll();
  const index = proposals.findIndex((entry) => entry.proposal_id === proposalId);
  const proposal = proposals[index];
  if (!proposal || proposal.state !== "approved" || proposal.approval_id !== approvalId) {
    throw new Error("APPROVAL_REQUIRED");
  }
  if((proposal.permission_revision??0)!==centralTrust.assertRunning().revision)throw Error("TRUST_AUTHORIZATION_CHANGED");
  await requireProjectWriteAccess(proposal.project_id);
  assertNotExpired(proposal);
  const { target, content } = await getCurrent(proposal);
  const updated = updatedContent(content, proposal);
  const mode = (await stat(target.realFile)).mode & 0o777;
  const temporary = resolve(dirname(target.realFile), `.codepilot-${randomUUID()}.tmp`);
  await writeFile(temporary, updated, { flag: "wx", mode });
  try {
    const latest = await readFile(target.realFile, "utf8");
    if (sha256(latest) !== proposal.expected_file_hash) throw new Error("STALE_FILE_HASH");
    await rename(temporary, target.realFile);
  } catch (error) {
    await import("node:fs/promises").then(({ rm }) => rm(temporary, { force: true }));
    throw error;
  }
  proposals[index] = { ...proposal, state: "applied" };
  await saveAll(proposals);
  return { status: "applied", project_id: proposal.project_id, path: proposal.relative_path, previous_hash: proposal.expected_file_hash, file_hash: sha256(updated) };
}
