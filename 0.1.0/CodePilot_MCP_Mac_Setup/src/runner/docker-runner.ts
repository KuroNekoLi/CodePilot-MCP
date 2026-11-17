import {centralTrust,currentTrustSignal} from "../trust/manager.js";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getApprovedProject, requireProjectWriteAccess } from "../workspace/registry.js";
import { getDataDirectory } from "../storage.js";
import { assertRunnableTask } from "../memory/tasks.js";

export type RunProfile = "npm_test" | "gradle_test" | "flutter_test";
type RunState = "pending_approval" | "approved" | "running" | "completed" | "failed" | "timed_out" | "interrupted";
type RunRequest = {
  run_id: string;
  project_id: string;
  task_id: string;
  root_identity: string;
  profile: RunProfile;
  timeout_seconds: number;
  state: RunState;
  approval_id?: string;
  permission_revision?:number;
  executor_pid?: number;
  created_at: string;
};
type ContainerRuntime = "docker" | "podman";

const profiles: Record<RunProfile, { executable: string; args: string[] }> = {
  npm_test: { executable: "npm", args: ["test"] },
  gradle_test: { executable: "./gradlew", args: ["test"] },
  flutter_test: { executable: "flutter", args: ["test"] },
};

function dataDirectory(): string {
  return getDataDirectory();
}

function requestFile(): string {
  return resolve(dataDirectory(), "run-requests.json");
}

function artifactDirectory(): string {
  return resolve(dataDirectory(), "artifacts", "runs");
}

export function buildDockerRunArgs(input: { root: string; image: string; profile: RunProfile; timeout: number; containerName: string }): string[] {
  const command = profiles[input.profile];
  if (!command) throw new Error("RUN_PROFILE_DENIED");
  if (input.root.includes(",")) throw new Error("UNSUPPORTED_PROJECT_PATH");
  return [
    "run", "--rm", "--pull=never", "--name", input.containerName,
    "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--pids-limit=128", "--memory=4g", "--cpus=2", "--stop-timeout=2",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m", "--workdir=/workspace",
    "--mount", `type=bind,source=${input.root},target=/workspace`,
    input.image, command.executable, ...command.args,
  ];
}

async function readRequests(): Promise<RunRequest[]> {
  try {
    return JSON.parse(await readFile(requestFile(), "utf8")) as RunRequest[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function saveRequests(requests: RunRequest[]): Promise<void> {
  await mkdir(dataDirectory(), { recursive: true, mode: 0o700 });
  const temporary = `${requestFile()}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(requests, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, requestFile());
}

function sandboxImage(): string {
  const image = process.env.CODEPILOT_SANDBOX_IMAGE ?? "";
  if (!/^[-\w./:]+@sha256:[a-f0-9]{64}$/i.test(image)) throw new Error("SANDBOX_IMAGE_NOT_PINNED");
  return image;
}

function findContainerRuntime(): ContainerRuntime {
  const configured = process.env.CODEPILOT_CONTAINER_RUNTIME;
  const candidates: ContainerRuntime[] = configured ? [configured as ContainerRuntime] : ["docker", "podman"];
  if (candidates.some((item) => item !== "docker" && item !== "podman")) throw new Error("CONTAINER_RUNTIME_INVALID");
  for (const runtime of candidates) {
    const infoArgs = runtime === "docker" ? ["info", "--format", "{{.ServerVersion}}"] : ["info", "--format", "json"];
    const result = spawnSync(runtime, infoArgs, { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    if (!result.error && result.status === 0) return runtime;
  }
  throw new Error("CONTAINER_RUNTIME_UNAVAILABLE");
}

export async function requestRun(input: { project_id: string; task_id: string; profile: RunProfile; timeout_seconds: number }) {
  if (input.timeout_seconds < 1 || input.timeout_seconds > 300) throw new Error("RUN_TIMEOUT_OUT_OF_RANGE");
  const project = await requireProjectWriteAccess(input.project_id);
  await assertRunnableTask(input.project_id, input.task_id);
  const request: RunRequest = {
    run_id: `run_${randomUUID().replaceAll("-", "")}`,
    project_id: input.project_id,
    task_id: input.task_id,
    root_identity: project.canonical_root,
    profile: input.profile,
    timeout_seconds: input.timeout_seconds,
    state: "pending_approval",
    created_at: new Date().toISOString(),
  };
  const requests = await readRequests();
  requests.push(request);
  await saveRequests(requests);
  return { run_id: request.run_id, profile: request.profile, timeout_seconds: request.timeout_seconds, status: request.state, requires_local_approval: true };
}

export async function getRunPreview(runId: string) {
  const request = (await readRequests()).find((item) => item.run_id === runId);
  if (!request || request.state !== "pending_approval") throw new Error("RUN_REQUEST_NOT_PENDING");
  if (Date.now() - Date.parse(request.created_at) > 10 * 60 * 1000) throw new Error("RUN_REQUEST_EXPIRED");
  const project = await requireProjectWriteAccess(request.project_id);
  await assertRunnableTask(request.project_id, request.task_id);
  if (project.canonical_root !== request.root_identity) throw new Error("PROJECT_ROOT_MISMATCH");
  const image = sandboxImage();
  const runtime = findContainerRuntime();
  const args = buildDockerRunArgs({ root: project.canonical_root, image, profile: request.profile, timeout: request.timeout_seconds, containerName: `codepilot-${request.run_id.slice(-16)}` });
  return { request, project, image, runtime, args };
}

export async function getRunStatus(projectId: string, runId: string) {
  const requests = await readRequests();
  const index = requests.findIndex((item) => item.run_id === runId && item.project_id === projectId);
  let request = requests[index];
  if (!request) throw new Error("RUN_NOT_FOUND");
  const project = await getApprovedProject(projectId);
  if (project.canonical_root !== request.root_identity) throw new Error("PROJECT_ROOT_MISMATCH");
  if (request.state === "running" && request.executor_pid && !isProcessAlive(request.executor_pid)) {
    request = { ...request, state: "interrupted" };
    requests[index] = request;
    await saveRequests(requests);
  }
  let output_tail: string | null = null;
  if (["completed", "failed", "timed_out", "interrupted"].includes(request.state)) {
    try {
      output_tail = (await readFile(resolve(artifactDirectory(), `${request.run_id}.log`), "utf8")).slice(-4000);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return {
    run_id: request.run_id,
    project_id: request.project_id,
    task_id: request.task_id,
    profile: request.profile,
    status: request.state,
    created_at: request.created_at,
    artifact_id: output_tail === null ? null : request.run_id,
    output_tail,
  };
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export async function approveRun(runId: string): Promise<{ approval_id: string }> {
  const requests = await readRequests();
  const index = requests.findIndex((item) => item.run_id === runId);
  const request = requests[index];
  if (!request || request.state !== "pending_approval") throw new Error("RUN_REQUEST_NOT_PENDING");
  const preview = await getRunPreview(runId);
  const result = spawnSync(preview.runtime, ["image", "inspect", preview.image], { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: "ignore" });
  if (result.error || result.status !== 0) throw new Error("SANDBOX_IMAGE_UNAVAILABLE");
  const approvalId = `run_approval_${randomUUID().replaceAll("-", "")}`;
  requests[index] = { ...request, state: "approved", approval_id: approvalId,permission_revision:centralTrust.assertRunning().revision };
  await saveRequests(requests);
  return { approval_id: approvalId };
}

function redactLog(value: string): string {
  return value
    .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"']+/ig, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|client[_-]?secret|secret)\s*[:=]\s*)[^\s,;"']+/ig, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]");
}

export async function executeApprovedRun(runId: string, approvalId: string) {
  const requests = await readRequests();
  const index = requests.findIndex((item) => item.run_id === runId);
  const request = requests[index];
  if (!request || request.state !== "approved" || request.approval_id !== approvalId) throw new Error("APPROVAL_REQUIRED");
  if((request.permission_revision??0)!==centralTrust.assertRunning().revision)throw Error("TRUST_AUTHORIZATION_CHANGED");
  if (Date.now() - Date.parse(request.created_at) > 10 * 60 * 1000) throw new Error("RUN_REQUEST_EXPIRED");
  const preview = await getApprovedRunPreview(request);
  const name = `codepilot-${request.run_id.slice(-16)}`;
  const started = Date.now();
  requests[index] = { ...request, state: "running", executor_pid: process.pid };
  await saveRequests(requests);
  const child = spawn(preview.runtime, preview.args, { cwd: preview.project.canonical_root, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let timedOut = false;
  const signal=currentTrustSignal();const abort=()=>{child.kill('SIGTERM');};signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  const append = (part: string) => { output = (output + part).slice(-2 * 1024 * 1024); };
  child.stdout.setEncoding("utf8").on("data", (part: string) => append(part));
  child.stderr.setEncoding("utf8").on("data", (part: string) => append(part));
  const timeout = setTimeout(() => { timedOut = true; child.kill(); }, request.timeout_seconds * 1000);
  const exitCode = await new Promise<number | null>((resolvePromise) => {
    child.on("error", () => resolvePromise(null));
    child.on("close", (code) => resolvePromise(code));
  }).finally(() => {clearTimeout(timeout);signal?.removeEventListener('abort',abort);});
  if (timedOut||signal?.aborted) {
    spawnSync(preview.runtime, ["stop", "--time", "1", name], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: "ignore" });
    spawnSync(preview.runtime, ["rm", "--force", name], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: "ignore" });
  }
  const redacted = redactLog(output);
  await mkdir(artifactDirectory(), { recursive: true, mode: 0o700 });
  const artifactPath = resolve(artifactDirectory(), `${request.run_id}.log`);
  await writeFile(artifactPath, redacted, { mode: 0o600 });
  const state: RunState = timedOut ? "timed_out" : exitCode === 0 ? "completed" : "failed";
  requests[index] = { ...request, state };
  await saveRequests(requests);
  return { run_id: runId, project_id: request.project_id, task_id: request.task_id, profile: request.profile, status: state, exit_code: exitCode, elapsed_ms: Date.now() - started, artifact_id: runId, output_tail: redacted.slice(-4000) };
}

async function getApprovedRunPreview(request: RunRequest) {
  const project = await requireProjectWriteAccess(request.project_id);
  await assertRunnableTask(request.project_id, request.task_id);
  if (project.canonical_root !== request.root_identity) throw new Error("PROJECT_ROOT_MISMATCH");
  const image = sandboxImage();
  const runtime = findContainerRuntime();
  const args = buildDockerRunArgs({ root: project.canonical_root, image, profile: request.profile, timeout: request.timeout_seconds, containerName: `codepilot-${request.run_id.slice(-16)}` });
  return { project, image, runtime, args };
}
