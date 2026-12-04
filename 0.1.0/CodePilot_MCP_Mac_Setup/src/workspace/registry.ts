import {centralTrust} from "../trust/manager.js";
import {setWorkspacePermission} from "../trust/store.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, realpath, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { getDataDirectory } from "../storage.js";

export type RegistrationRequest = {
  request_id: string;
  requested_root: string;
  canonical_root: string;
  root_type: "directory";
  is_git_repo: boolean;
  status: "pending_approval" | "approved" | "denied";
  created_at: string;
  permission_revision?:number;
};

export type ApprovedProject = {
  project_id: string;
  canonical_root: string;
  root_name: string;
  approval_id: string;
  access_mode: "read_only" | "read_write";
  trusted_mode?: boolean;
  full_only?: boolean;
  created_at: string;
};

type RegistryData = { requests: RegistrationRequest[]; projects: ApprovedProject[] };

function dataDirectory(): string {
  return getDataDirectory();
}

async function readRegistry(): Promise<RegistryData> {
  const path = resolve(dataDirectory(), "registry.json");
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as RegistryData;
    return { ...data, projects: data.projects.map((project) => ({ ...project, access_mode: project.access_mode ?? "read_write" })) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { requests: [], projects: [] };
    throw error;
  }
}

async function writeRegistry(data: RegistryData): Promise<void> {
  const directory = dataDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = resolve(directory, "registry.json");
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, target);
}

export async function requestProjectRegistration(inputPath: string): Promise<RegistrationRequest> {
  if (!isAbsolute(inputPath) || inputPath.includes("\0")) {
    throw new Error("PATH_NOT_ABSOLUTE");
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(inputPath);
  } catch {
    throw new Error("PATH_NOT_FOUND");
  }
  const info = await stat(canonicalRoot);
  if (!info.isDirectory()) throw new Error("PROJECT_ROOT_NOT_DIRECTORY");
  const request: RegistrationRequest = {
    request_id: randomUUID(),
    permission_revision:centralTrust.assertRunning().revision,
    requested_root: inputPath,
    canonical_root: canonicalRoot,
    root_type: "directory",
    is_git_repo: await stat(resolve(canonicalRoot, ".git")).then(() => true, () => false),
    status: "pending_approval",
    created_at: new Date().toISOString(),
  };
  const registry = await readRegistry();
  registry.requests.push(request);
  await writeRegistry(registry);
  return request;
}

export async function approveProjectRegistration(requestId: string, accessMode: "read_only" | "read_write" = "read_write"): Promise<ApprovedProject> {
  const registry = await readRegistry();
  const request = registry.requests.find((entry) => entry.request_id === requestId);
  if (!request) throw new Error("REGISTRATION_REQUEST_NOT_FOUND");
  if (request.status !== "pending_approval") throw new Error("REGISTRATION_REQUEST_NOT_PENDING");
  if((request.permission_revision??0)!==centralTrust.assertRunning().revision)throw new Error("TRUST_AUTHORIZATION_CHANGED");
  const currentCanonicalRoot = await realpath(request.requested_root);
  if (currentCanonicalRoot !== request.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
  const existingIndex = registry.projects.findIndex((project) => project.canonical_root === currentCanonicalRoot);
  if (existingIndex >= 0) {
    const existing = { ...registry.projects[existingIndex]!, access_mode: accessMode, trusted_mode: false, full_only:false, approval_id: randomUUID() };
    registry.projects[existingIndex] = existing;
    request.status = "approved";
    await writeRegistry(registry);
    setWorkspacePermission(existing);
    return existing;
  }
  const project: ApprovedProject = {
    project_id: `p_${randomUUID().replaceAll("-", "")}`,
    canonical_root: currentCanonicalRoot,
    root_name: basename(currentCanonicalRoot),
    approval_id: randomUUID(),
    access_mode: accessMode,
    trusted_mode: false,
    created_at: new Date().toISOString(),
  };
  registry.projects.push(project);
  request.status = "approved";
  await writeRegistry(registry);
  setWorkspacePermission(project);
  return project;
}

export async function denyProjectRegistration(requestId: string): Promise<void> {
  const registry = await readRegistry();
  const request = registry.requests.find((entry) => entry.request_id === requestId);
  if (!request) throw new Error("REGISTRATION_REQUEST_NOT_FOUND");
  if (request.status !== "pending_approval") throw new Error("REGISTRATION_REQUEST_NOT_PENDING");
  request.status = "denied";
  await writeRegistry(registry);
}

export async function getRegistrationRequest(requestId: string): Promise<RegistrationRequest> {
  const request = (await readRegistry()).requests.find((entry) => entry.request_id === requestId);
  if (!request) throw new Error("REGISTRATION_REQUEST_NOT_FOUND");
  return request;
}

/** Metadata only; Global Full Trust is owner-activated, not expanded by this operation. */
let globalRegistrationQueue:Promise<unknown>=Promise.resolve();
export function registerGlobalProject(inputPath:string):Promise<ApprovedProject>{
 const result=globalRegistrationQueue.then(()=>registerGlobalProjectSerial(inputPath));
 globalRegistrationQueue=result.catch(()=>{});
 return result;
}
async function registerGlobalProjectSerial(inputPath:string):Promise<ApprovedProject>{
 const state=centralTrust.assertRunning();
 if(state.mode!=="full"||!state.grant?.scope.global)throw Error("TRUST_SCOPE_UPDATE_LOCAL_UI_REQUIRED");
 if(!isAbsolute(inputPath)||inputPath.includes("\0"))throw Error("PATH_NOT_ABSOLUTE");
 const root=await realpath(inputPath);
 if(!(await stat(root)).isDirectory())throw Error("PROJECT_ROOT_NOT_DIRECTORY");
 const registry=await readRegistry();
 const existing=registry.projects.find(p=>p.canonical_root===root);
 if(centralTrust.assertRunning().revision!==state.revision)throw Error("TRUST_AUTHORIZATION_CHANGED");
 if(existing)return {...existing,...centralTrust.effectiveWorkspace(existing)};
 const project:ApprovedProject={project_id:"p_"+randomUUID().replaceAll("-",""),canonical_root:root,root_name:basename(root)||root,approval_id:randomUUID(),access_mode:"read_only",trusted_mode:false,full_only:true,created_at:new Date().toISOString()};
 registry.projects.push(project);
 await writeRegistry(registry);
 if(centralTrust.assertRunning().revision!==state.revision||await realpath(inputPath)!==root)throw Error("TRUST_AUTHORIZATION_CHANGED");
 return {...project,...centralTrust.effectiveWorkspace(project)};
}
export async function listProjectMetadata(): Promise<ApprovedProject[]> {return (await readRegistry()).projects;}
export async function listApprovedProjects(): Promise<ApprovedProject[]> {
 const values=await listProjectMetadata(),state=centralTrust.state();
 return values.filter(p=>state.mode!=='full'?!p.full_only:state.grant?.scope.global||state.grant?.scope.projects.some(g=>g.project_id===p.project_id&&g.approval_id===p.approval_id&&g.canonical_root===p.canonical_root)).map(p=>({...p,...centralTrust.effectiveWorkspace(p)}));
}

export async function getProjectMetadata(projectId: string): Promise<ApprovedProject> {
  const project = (await readRegistry()).projects.find((entry) => entry.project_id === projectId);
  if (!project) throw new Error("PROJECT_NOT_APPROVED");
  const current = await realpath(project.canonical_root);
  if (current !== project.canonical_root) throw new Error("PROJECT_ROOT_MISMATCH");
  return project;
}

export async function getApprovedProject(projectId: string): Promise<ApprovedProject> {
  const metadata=await getProjectMetadata(projectId);
  return {...metadata,...centralTrust.effectiveWorkspace(metadata)};
}

export async function requireProjectWriteAccess(projectId: string): Promise<ApprovedProject> {
  const project = await getApprovedProject(projectId);
  if (project.access_mode !== "read_write") throw new Error("PROJECT_READ_ONLY");
  return project;
}

export async function setProjectTrustedMode(projectId: string, enabled: boolean): Promise<ApprovedProject> {
  const project = await getProjectMetadata(projectId);
  if(centralTrust.effectiveWorkspace(project).access_mode!=="read_write")throw new Error("PROJECT_READ_ONLY");
  return {...project,...centralTrust.setRoutineWorkspace(project,enabled)};
}

export async function requireProjectTrustedMode(projectId: string): Promise<ApprovedProject> {
  const project = await requireProjectWriteAccess(projectId);
  if (!project.trusted_mode) throw new Error("TRUSTED_WORKSPACE_NOT_ENABLED");
  return project;
}

export async function readProjectFile(projectId: string, relativePath: string, startLine = 1, maxLines = 120) {
  if (startLine < 1 || maxLines < 1 || maxLines > 150) throw new Error("INVALID_FILE_RANGE");
  const { project, realFile, normalized } = await resolveProjectFilePath(projectId, relativePath);
  const fileInfo = await stat(realFile);
  if (!fileInfo.isFile()) throw new Error("NOT_A_FILE");
  if (fileInfo.size > 2 * 1024 * 1024) throw new Error("FILE_TOO_LARGE");
  const content = await readFile(realFile, "utf8");
  const lines = content.split(/\r?\n/);
  const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);
  const redacted = selected.map((line) => line
    .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"']+/ig, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*)[^\s,;"']+/ig, "$1[REDACTED]"));
  return { path: normalized, start_line: startLine, lines: redacted, total_lines: lines.length };
}

export async function resolveProjectFilePath(projectId: string, relativePath: string, options?: { maxBytes: number }) {
  const project = await getApprovedProject(projectId);
  if (options && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 64 * 1024 * 1024)) throw new Error("INVALID_FILE_RANGE");
  if (isAbsolute(relativePath) || relativePath.includes("\0")) {
    throw new Error("INVALID_FILE_RANGE");
  }
  const candidate = resolve(project.canonical_root, relativePath);
  const realFile = await realpath(candidate).catch(() => {
    throw new Error("PATH_NOT_FOUND");
  });
  const rel = relative(project.canonical_root, realFile);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("PATH_ESCAPE_DENIED");
  }
  const fileInfo = await stat(realFile);
  if (!fileInfo.isFile()) throw new Error("NOT_A_FILE");
  if (fileInfo.size > (options?.maxBytes ?? 2 * 1024 * 1024)) throw new Error("FILE_TOO_LARGE");
  const normalized = rel.split(sep).join("/");
  if (/(^|\/)(\.env(?:\..*)?|credentials(?:\.json)?|secrets?\.ya?ml|id_rsa|id_ed25519)$/i.test(normalized)) {
    throw new Error("SENSITIVE_FILE_DENIED");
  }
  return { project, realFile, normalized };
}
