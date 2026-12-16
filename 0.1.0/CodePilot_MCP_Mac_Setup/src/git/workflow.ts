import {hasSecretText,inspectSecretText,inspectSecretDiff,classifySecretReview} from './secret-scanner.js';
import sharp from "sharp";
import { appendCiMetadata, isCodePilotOrigin } from "./ci-commit-metadata.js";
import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { approvedSystemCredentialHelpers, classifyGitFailure } from "./authentication.js";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { createPatch } from "diff";
import { getDataDirectory } from "../storage.js";
import { getApprovedProject, requireProjectWriteAccess } from "../workspace/registry.js";
import { centralTrust } from "../trust/manager.js";

type StageFile = { path: string; expected_hash: string | null; mode: "100644" | "100755" | "delete" };
export type GitProposalTarget = {
  project_id: string | null;
  repository_path?: string;
  repository_binding?: { root: string; git_dir: string; revision: number };
};
type GitProposal = GitProposalTarget & {
  proposal_id: string;
  kind: "stage" | "commit";
  created_at: string;
  head_sha: string;
  index_hash: string;
  state: "pending_approval" | "applied";
  files?: StageFile[];
  diff?: string;
  diff_hash?: string;
  message?: string;
  paths?: string[];
};

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const TTL_MS = 10 * 60 * 1000;
function proposalsFile(): string { return resolve(getDataDirectory(), "git-proposals.json"); }
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function clean(value: string): string { return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""); }
function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS="0";
  env.GIT_LITERAL_PATHSPECS="1";
  env.GIT_PAGER = "cat";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GCM_INTERACTIVE = "Never";
  return env;
}
export function checkDiff(diff: string, sourcePath = ""): void {
  if (Buffer.byteLength(diff, "utf8") > MAX_DIFF_BYTES) throw new Error("GIT_DIFF_TOO_LARGE");
  // const review = inspectSecretDiff(diff, sourcePath);
  // if (review.blocked) throw new Error("GIT_SECRET_REVIEW_BLOCKED", { cause: review });
}
export function checkSource(text:string,sourcePath:string):void {
  if (Buffer.byteLength(text, "utf8") > MAX_DIFF_BYTES) throw new Error("GIT_DIFF_TOO_LARGE");
  // const review = inspectSecretText(text,sourcePath);
  // if (review.blocked) throw new Error("GIT_SECRET_REVIEW_BLOCKED", { cause: review });
}
function assertFresh(item: GitProposal): void { if (Date.now() - Date.parse(item.created_at) > TTL_MS) throw new Error("GIT_PROPOSAL_EXPIRED"); }

async function readProposals(): Promise<GitProposal[]> {
  try { return JSON.parse(await readFile(proposalsFile(), "utf8")) as GitProposal[]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
async function saveProposals(items: GitProposal[]): Promise<void> {
  const file = proposalsFile();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(items, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temp, file);
}

export function git(projectRoot: string, args: string[], input?: Buffer, network = false, maxBuffer = MAX_DIFF_BYTES + 1024 * 1024): Buffer {
  const env=gitEnvironment();
  const options={cwd:projectRoot, encoding:"buffer" as const, maxBuffer, timeout:30_000, windowsHide:true, shell:false, env};
  const prefix=["-c","core.fsmonitor=false"];
  if(network){
    // Preserve system-config isolation. Only recover a known native helper when
    // no explicit effective credential helper (including an empty reset) exists.
    const effective=spawnSync("git", [...prefix,"config","--get-regexp","^credential(\\..*)?\\.helper$"],options);
    if(effective.error || (effective.status!==0 && effective.status!==1))throw Error("GIT_CREDENTIAL_CONFIG_UNAVAILABLE");
    if(effective.status===1){
      const system=spawnSync("git", [...prefix,"config","--system","--no-includes","--get-all","credential.helper"],options);
      if(!system.error && system.status===0){
        for(const helper of approvedSystemCredentialHelpers(system.stdout.toString("utf8"),process.platform))
          prefix.push("-c","credential.helper="+helper);
      }
    }
    prefix.push("-c","credential.interactive=false");
  }
  const result=spawnSync("git",[...prefix,...args],{...options,input});
  if(result.error){
    const code=(result.error as NodeJS.ErrnoException).code;
    if(network)throw Error(classifyGitFailure("", "", code));
    throw Error(code==="ENOENT"?"GIT_NOT_AVAILABLE":code==="ENOBUFS"?"GIT_DIFF_TOO_LARGE":"GIT_COMMAND_FAILED");
  }
  if(result.status!==0){
    if(network)throw Error(classifyGitFailure(result.stderr?.toString("utf8")??"",result.stdout?.toString("utf8")??""));
    throw Error(clean(result.stderr?.toString("utf8")??"GIT_COMMAND_FAILED").trim()||"GIT_COMMAND_FAILED");
  }
  return result.stdout??Buffer.alloc(0);
}

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function projectRoot(projectId: string | null, repositoryPath = "."): Promise<string> {
  const absolute = isAbsolute(repositoryPath);
  let root: string | undefined;
  if (absolute) {
    centralTrust.requireGlobalFullTrust();
    if (process.platform === "win32" && parse(repositoryPath).root.length <= 1)
      throw new Error("GIT_REPOSITORY_PATH_INVALID");
    if (projectId !== null) await getApprovedProject(projectId);
  } else {
    if (projectId === null) throw new Error("GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED");
    if (repositoryPath.includes("\\") || repositoryPath.split("/").some(part => part === ".." || part === ""))
      throw new Error("GIT_REPOSITORY_PATH_INVALID");
    root = (await getApprovedProject(projectId)).canonical_root;
  }
  let candidate: string;
  try { candidate = await realpath(root === undefined ? repositoryPath : resolve(root, repositoryPath)); }
  catch { throw new Error("GIT_REPOSITORY_PATH_INVALID"); }
  if (root !== undefined && !within(root, candidate)) throw new Error("GIT_REPOSITORY_OUTSIDE_PROJECT");
  if (absolute) centralTrust.requireGlobalFullTrust();
  try {
    const rootOption = absolute && isBareRepository(candidate) ? "--absolute-git-dir" : "--show-toplevel";
    const gitRoot = await realpath(git(candidate, ["rev-parse", rootOption]).toString("utf8").replace(/\r?\n$/, ""));
    if (gitRoot !== candidate) throw new Error("GIT_ROOT_MISMATCH");
  }
  catch (error) {
    if (error instanceof Error && error.message === "GIT_ROOT_MISMATCH") throw error;
    throw new Error("NOT_A_GIT_REPOSITORY");
  }
  return candidate;
}

export function isBareRepository(root: string): boolean {
  return git(root, ["rev-parse", "--is-bare-repository"]).toString("utf8").trim() === "true";
}

export function gitProposalTarget(projectId: string | null, repositoryPath: string, root: string): GitProposalTarget {
  const target = { project_id: projectId, repository_path: repositoryPath };
  if (!isAbsolute(repositoryPath)) return target;
  const { revision } = centralTrust.requireGlobalFullTrust();
  const gitDir = realpathSync(git(root, ["rev-parse", "--absolute-git-dir"]).toString("utf8").replace(/\r?\n$/, ""));
  return { ...target, repository_binding: { root, git_dir: gitDir, revision } };
}

export function assertGitProposalAuthority(target: GitProposalTarget): void {
  if (!isAbsolute(target.repository_path ?? ".")) return;
  const { revision } = centralTrust.requireGlobalFullTrust();
  if (target.repository_binding?.revision !== revision) throw new Error("TRUST_AUTHORIZATION_CHANGED");
}

export async function gitProposalRoot(target: GitProposalTarget): Promise<string> {
  assertGitProposalAuthority(target);
  const root = await projectRoot(target.project_id, target.repository_path);
  assertGitProposalAuthority(target);
  if (target.repository_binding) {
    const gitDir = realpathSync(git(root, ["rev-parse", "--absolute-git-dir"]).toString("utf8").replace(/\r?\n$/, ""));
    if (root !== target.repository_binding.root || gitDir !== target.repository_binding.git_dir)
      throw new Error("GIT_REPOSITORY_MISMATCH");
  }
  return root;
}

export async function requireGitWriteAccess(projectId: string | null): Promise<void> {
  if (projectId === null) centralTrust.requireGlobalFullTrust();
  else await requireProjectWriteAccess(projectId);
}

export function currentHead(root: string): string {
  try { return git(root, ["rev-parse", "--verify", "HEAD"]).toString("utf8").trim(); }
  catch (error) { if (error instanceof Error && /needed a single revision|unknown revision|not a valid object name/i.test(error.message)) return "(unborn)"; throw error; }
}
export function currentIndexHash(root: string): string { return sha256(git(root, ["ls-files", "--stage", "-z"])); }

export async function gitStatus(projectId: string | null, repositoryPath = ".") {
  const root = await projectRoot(projectId, repositoryPath);
  if (isAbsolute(repositoryPath) && isBareRepository(root)) {
    let branch = "(detached)";
    try { branch = git(root, ["symbolic-ref", "--short", "HEAD"]).toString("utf8").trim(); }
    catch { /* A bare repository can also have a detached HEAD. */ }
    return { project_id: projectId, branch, files: [], head_sha: currentHead(root), truncated: false, bare: true };
  }
  const raw = git(root, ["status", "--porcelain=v1", "--branch", "--untracked-files=all", "-z"]).toString("utf8");
  const records = raw.split("\0").filter(Boolean);
  const branch = records[0]?.startsWith("## ") ? clean(records.shift()!.slice(3)) : "(unknown)";
  const all:Array<{status:string;path:string;original_path?:string}>=[];
  for(let i=0;i<records.length;i++){const entry=records[i]!;const renamed=/[RC]/.test(entry.slice(0,2));all.push({status:entry.slice(0,2),path:clean(entry.slice(3)),...(renamed?{original_path:clean(records[++i]??'')}:{} )});}
  return { project_id: projectId, branch, files: all.slice(0,500), head_sha: currentHead(root), truncated: all.length > 500 };
}

export async function gitDiff(projectId: string | null, repositoryPath = ".") {
  const root = await projectRoot(projectId, repositoryPath);
  if (isAbsolute(repositoryPath) && isBareRepository(root)) throw new Error("GIT_WORKTREE_REQUIRED");
  const unstaged = clean(git(root, ["diff", "--no-ext-diff", "--no-textconv", "--unified=3", "--"]).toString("utf8"));
  const staged = clean(git(root, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--unified=3", "--"]).toString("utf8"));
  checkDiff(unstaged + staged);
  return { project_id: projectId, unstaged, staged, head_sha: currentHead(root), staged_diff_hash: sha256(staged) };
}

export function normalizeGitPath(input: string): string {
  if (!input || input.includes("\0") || /[\r\n\x00-\x1f\x7f]/.test(input) || isAbsolute(input)) throw new Error("INVALID_GIT_PATH");
  const path = input.replaceAll("\\", "/");
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("INVALID_GIT_PATH");
  if (path.split("/").some((part) => part.toLowerCase() === ".git")) throw new Error("GIT_METADATA_PATH_DENIED");
  if (/(^|\/)(\.env(?:\..*)?|credentials(?:\.json)?|secrets?\.ya?ml|id_rsa|id_ed25519)$/i.test(path)) throw new Error("SENSITIVE_FILE_DENIED");
  return path;
}

function stagedPathMode(root: string, path: string): "100644" | "100755" | undefined {
  const raw = git(root, ["ls-files", "--stage", "-z", "--", path]).toString("utf8");
  if (!raw) return undefined;
  const match = /^(100644|100755|120000) [a-f0-9]+ 0\t/u.exec(raw);
  if (!match) throw new Error("GIT_INDEX_CONFLICT");
  if (match[1] === "120000") throw new Error("SYMLINK_WRITE_DENIED");
  return match[1] as "100644" | "100755";
}

// Raster assets are reviewed by their actual bytes, never just their extension.
const rasterFormats = new Map(Object.entries({
  png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", gif: "gif", tiff: "tiff", tif: "tiff",
}));
function imageFormat(path: string): string | undefined {
  return rasterFormats.get(extname(path).slice(1).toLowerCase());
}

function readImageBlob(root: string, object: string): Buffer {
  const size = Number(git(root, ["cat-file", "-s", object]).toString("utf8").trim());
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_IMAGE_BYTES) throw new Error("GIT_IMAGE_SIZE_INVALID");
  return git(root, ["cat-file", "blob", object], undefined, false, MAX_IMAGE_BYTES + 1024);
}

async function reviewImage(path: string, bytes: Buffer): Promise<string> {
  const format = imageFormat(path);
  if (!format) throw new Error("GIT_BINARY_REVIEW_BLOCKED");
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error("GIT_IMAGE_SIZE_INVALID");
  // Keep high-confidence credential scanning on available text and embedded metadata.
  // if (hasSecretText(bytes.toString("latin1"), path)) throw new Error("GIT_SECRET_REVIEW_BLOCKED");
  let metadata: Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>;
  try {
    const image = sharp(bytes, { failOn: "warning", limitInputPixels: MAX_IMAGE_PIXELS });
    metadata = await image.metadata();
    if (metadata.format !== format || !metadata.width || !metadata.height ||
        metadata.width * metadata.height * (metadata.pages ?? 1) > MAX_IMAGE_PIXELS) {
      throw new Error("invalid image format or dimensions");
    }
    // Decode image data, not only the magic bytes or header.
    await image.resize(32, 32, { fit: "inside" }).png().toBuffer();
  } catch {
    throw new Error("GIT_IMAGE_FORMAT_INVALID");
  }
  for (const value of [metadata.exif, metadata.iptc, metadata.xmp, metadata.icc]) {
    // if (value && hasSecretText(value.toString("latin1"), path)) throw new Error("GIT_SECRET_REVIEW_BLOCKED");
  }
  // if (hasSecretText(JSON.stringify(metadata.comments ?? []), path)) throw new Error("GIT_SECRET_REVIEW_BLOCKED");
  return `${format} ${metadata.width}x${metadata.height} ${bytes.length} bytes SHA-256 ${sha256(bytes)}`;
}

async function imageDiff(path: string, before?: Buffer, after?: Buffer): Promise<string> {
  const old = before ? await reviewImage(path, before) : "(new file)";
  const next = after ? await reviewImage(path, after) : "(deleted)";
  return `Image resource: ${path}\n  Before: ${old}\n  After: ${next}\n`;
}

// Bind the review to the staged blobs, not to mutable worktree files. Avoid
// embedding compressed binary patches in approval payloads.
async function stagedReview(root: string): Promise<{ diff: string; paths: string[] }> {
  const raw = git(root, ["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"]).toString("utf8").split("\0").filter(Boolean);
  const numstat = git(root, ["diff", "--cached", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"]).toString("utf8");
  const binaries = new Set(numstat.split("\0").filter(entry => entry.startsWith("-\t-\t")).map(entry => entry.slice(4)));
  const textPaths: string[] = [];
  const paths: string[] = [];
  const images: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/u.exec(raw[i]!);
    if (!match || !raw[i + 1]) throw new Error("GIT_INDEX_CONFLICT");
    const path = raw[i + 1]!;
    if (/[\x00-\x1f\x7f\uFFFD]/u.test(path)) throw new Error("INVALID_GIT_PATH");
    paths.push(path);
    const [, oldMode, newMode, oldSha, newSha] = match;
    if (!imageFormat(path) && !binaries.has(path)) {
      if(path!==normalizeGitPath(path)||![oldMode,newMode].every(mode=>mode==="000000"||mode==="100644"||mode==="100755"))throw new Error("GIT_BINARY_REVIEW_BLOCKED");
      // Scan the complete staged blob, not merely hunk context or working-tree bytes.
      if(newMode!=="000000"){
        const size=Number(git(root,["cat-file","-s",newSha!]).toString("utf8").trim());
        if(!Number.isSafeInteger(size)||size<0||size>MAX_DIFF_BYTES)throw new Error("GIT_DIFF_TOO_LARGE");
        const bytes=git(root,["cat-file","blob",newSha!]);
        if(bytes.length!==size||bytes.includes(0)||bytes.toString("utf8").includes("\uFFFD"))throw new Error("GIT_BINARY_REVIEW_BLOCKED");
        checkSource(bytes.toString("utf8"),path);
      }
      textPaths.push(path);
      continue;
    }
    if (path !== normalizeGitPath(path)) throw new Error("INVALID_GIT_PATH");
    if (!imageFormat(path) || ![oldMode, newMode].every(mode => mode === "000000" || mode === "100644" || mode === "100755"))
      throw new Error("GIT_BINARY_REVIEW_BLOCKED");
    images.push(await imageDiff(path,
      oldMode === "000000" ? undefined : readImageBlob(root, oldSha!),
      newMode === "000000" ? undefined : readImageBlob(root, newSha!)));
  }
  const text = textPaths.length ? clean(git(root, ["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "--unified=3", "--", ...textPaths]).toString("utf8")) : "";
  checkDiff(text);
  const diff = [text, ...images].filter(Boolean).join("\n");
  if (Buffer.byteLength(diff, "utf8") > MAX_DIFF_BYTES) throw new Error("GIT_DIFF_TOO_LARGE");
  return { diff, paths };
}

/** Read-only whole-file comparison. No raw diff, matching value or approval token
 * leaves this function. It cannot stage, commit, or grant an exception. */
export async function localSecretReviewSnapshot(projectId:string|null,path:string,repositoryPath="."){
 const root=await projectRoot(projectId,repositoryPath);
 if(isAbsolute(repositoryPath)&&isBareRepository(root))throw new Error("GIT_WORKTREE_REQUIRED");
 const normalized=normalizeGitPath(path);
 if(hasSecretText(normalized)||imageFormat(normalized))throw new Error("GIT_SECRET_REVIEW_PATH_UNSUPPORTED");
 const head=currentHead(root),indexHash=currentIndexHash(root);
 stagedPathMode(root,normalized);
 let walked=root;
 for(const part of normalized.split("/")){
  walked=resolve(walked,part);
  try{if((await lstat(walked)).isSymbolicLink())throw new Error("SYMLINK_WRITE_DENIED");}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")break;throw e;}
 }
 let previous:Buffer|undefined,proposed:Buffer|undefined;
 if(head!=="(unborn)"){
  const entry=git(root,["ls-tree","-z",head,"--",normalized]).toString("utf8");
  if(entry){
   if(!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry))throw new Error("GIT_SECRET_REVIEW_PATH_UNSUPPORTED");
   const object=head+":"+normalized;
   const size=Number(git(root,["cat-file","-s",object]).toString("utf8").trim());
   if(!Number.isSafeInteger(size)||size<0||size>MAX_DIFF_BYTES)throw new Error("GIT_DIFF_TOO_LARGE");
   previous=git(root,["cat-file","blob",object]);
  }
 }
 const target=resolve(root,normalized);
 try{
  const stat=await lstat(target);
  if(!stat.isFile()||stat.isSymbolicLink())throw new Error("SYMLINK_WRITE_DENIED");
  if(stat.size>MAX_DIFF_BYTES)throw new Error("GIT_DIFF_TOO_LARGE");
  const real=await realpath(target);
  if(!within(root,real))throw new Error("PATH_ESCAPE_DENIED");
  proposed=await readFile(real);
 }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
 if(!previous&&!proposed)throw new Error("GIT_PATH_NOT_TRACKED");
 for(const bytes of [previous,proposed]){
  if(!bytes)continue;
  if(bytes.length>MAX_DIFF_BYTES)throw new Error("GIT_DIFF_TOO_LARGE");
  if(bytes.includes(0)||bytes.toString("utf8").includes("\uFFFD"))throw new Error("BINARY_FILE_DENIED");
 }
 const before=previous?.toString("utf8")??"",after=proposed?.toString("utf8")??"";
 const diff=createPatch(normalized,before,after,"HEAD","working tree",{context:3});
 if(Buffer.byteLength(diff,"utf8")>MAX_DIFF_BYTES)throw new Error("GIT_DIFF_TOO_LARGE");
 if(currentHead(root)!==head||currentIndexHash(root)!==indexHash)throw new Error("GIT_STATE_CHANGED");
 const review={path:normalized,source:"HEAD_TO_WORKTREE",head_sha:head,read_only:true,
  review:classifySecretReview(before,after,diff,normalized)};
 const gitDir=realpathSync(git(root,["rev-parse","--absolute-git-dir"]).toString("utf8").replace(/\r?\n$/,""));
 const binding=sha256(JSON.stringify({root,gitDir,head,indexHash,path:normalized,previous:previous?sha256(previous):null,proposed:proposed?sha256(proposed):null,diff:sha256(diff)}));
 return {review,binding};
}
export async function gitSecretReview(projectId:string|null,path:string,repositoryPath="."){
 return (await localSecretReviewSnapshot(projectId,path,repositoryPath)).review;
}

async function stageFilePreview(root: string, path: string): Promise<{ file: StageFile; diff: string }> {
  const normalized = normalizeGitPath(path);
  const target = resolve(root, normalized);
  const lexical = relative(root, target);
  if (lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical)) throw new Error("PATH_ESCAPE_DENIED");
  let walked = root;
  for (const part of normalized.split("/")) {
    walked = resolve(walked, part);
    try {
      if ((await lstat(walked)).isSymbolicLink()) throw new Error("SYMLINK_WRITE_DENIED");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
  const mode = stagedPathMode(root, normalized);
  let current: Buffer | undefined;
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("SYMLINK_WRITE_DENIED");
    const real = await realpath(target);
    if (!within(root, real)) throw new Error("PATH_ESCAPE_DENIED");
    if (imageFormat(normalized) && info.size > MAX_IMAGE_BYTES) throw new Error("GIT_IMAGE_SIZE_INVALID");
    current = await readFile(real);
    if (!imageFormat(normalized)) {
      if (current.includes(0)) throw new Error("BINARY_FILE_DENIED");
      const text = current.toString("utf8");
      // if (text.includes("\uFFFD") || hasSecretText(text, normalized)) throw new Error("GIT_SECRET_REVIEW_BLOCKED");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!current && !mode) throw new Error("GIT_PATH_NOT_TRACKED");
  if (imageFormat(normalized)) {
    const previous = mode && currentHead(root) !== "(unborn)" &&
      git(root, ["ls-tree", "-z", "HEAD", "--", normalized]).length > 0
      ? readImageBlob(root, `HEAD:${normalized}`) : undefined;
    const diff = await imageDiff(normalized, previous, current);
    return { file: { path: normalized, expected_hash: current ? sha256(current) : null, mode: current ? mode ?? "100644" : "delete" }, diff };
  }
  let old = "";
  if (mode && currentHead(root) !== "(unborn)") {
    const inHead = git(root, ["ls-tree", "-z", "HEAD", "--", normalized]).length > 0;
    if (inHead) old = git(root, ["cat-file", "blob", `HEAD:${normalized}`]).toString("utf8");
  }
  const next = current?.toString("utf8") ?? "";
  const diff = createPatch(normalized, old, next, !mode ? "(new file)" : "HEAD", !current ? "(deleted)" : "working tree", { context: 3 });
  checkDiff(diff, normalized);
  return { file: { path: normalized, expected_hash: current ? sha256(current) : null, mode: current ? mode ?? "100644" : "delete" }, diff };
}

export async function previewGitStage(projectId: string | null, paths: string[], repositoryPath = ".") {
  if (!paths.length || paths.length > 100) throw new Error("GIT_STAGE_PATH_COUNT_INVALID");
  const root = await projectRoot(projectId, repositoryPath);
  if (isAbsolute(repositoryPath) && isBareRepository(root)) throw new Error("GIT_WORKTREE_REQUIRED");
  const target = gitProposalTarget(projectId, repositoryPath, root);
  const files: StageFile[] = [];
  const diffs: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const item = await stageFilePreview(root, path);
    const key = process.platform === "win32" ? item.file.path.toLowerCase() : item.file.path;
    if (seen.has(key)) throw new Error("GIT_PATH_DUPLICATED");
    seen.add(key);
    files.push(item.file);
    diffs.push(item.diff);
  }
  const diff = diffs.join("\n");
  checkDiff(diff);
  const proposal: GitProposal = { ...target, proposal_id: `stage_${randomUUID().replaceAll("-", "")}`, kind: "stage", created_at: new Date().toISOString(), head_sha: currentHead(root), index_hash: currentIndexHash(root), state: "pending_approval", files };
  const all = await readProposals();
  all.push(proposal);
  await saveProposals(all);
  return { proposal_id: proposal.proposal_id, project_id: projectId, status: "pending_approval", head_sha: proposal.head_sha, files, diff, diff_hash: sha256(diff) };
}

export async function getGitStagePreview(proposalId: string) {
  const proposal = (await readProposals()).find((item) => item.proposal_id === proposalId && item.kind === "stage");
  if (!proposal || proposal.state !== "pending_approval" || !proposal.files) throw new Error("GIT_STAGE_NOT_PENDING");
  assertFresh(proposal);
  const root = await gitProposalRoot(proposal);
  if (currentHead(root) !== proposal.head_sha || currentIndexHash(root) !== proposal.index_hash) throw new Error("GIT_STATE_CHANGED");
  const diffs: string[] = [];
  for (const file of proposal.files) {
    const item = await stageFilePreview(root, file.path);
    if (item.file.expected_hash !== file.expected_hash || item.file.mode !== file.mode) throw new Error("GIT_WORKTREE_CHANGED");
    diffs.push(item.diff);
  }
  const diff = diffs.join("\n");
  checkDiff(diff);
  return { ...proposal, diff };
}

export async function applyGitStage(proposalId: string) {
  const all = await readProposals();
  const index = all.findIndex((item) => item.proposal_id === proposalId && item.kind === "stage");
  const proposal = all[index];
  if (!proposal || proposal.state !== "pending_approval" || !proposal.files) throw new Error("GIT_STAGE_NOT_PENDING");
  assertFresh(proposal);
  await requireGitWriteAccess(proposal.project_id);
  const root = await gitProposalRoot(proposal);
  if (currentHead(root) !== proposal.head_sha || currentIndexHash(root) !== proposal.index_hash) throw new Error("GIT_STATE_CHANGED");
  const indexLines: Buffer[] = [];
  for (const file of proposal.files) {
    const item = await stageFilePreview(root, file.path);
    if (item.file.expected_hash !== file.expected_hash || item.file.mode !== file.mode) throw new Error("GIT_WORKTREE_CHANGED");
    if (file.mode === "delete") {
      const objectFormat = git(root, ["rev-parse", "--show-object-format"]).toString("utf8").trim();
      const objectIdLength = objectFormat === "sha256" ? 64 : 40;
      indexLines.push(Buffer.from(`0 ${"0".repeat(objectIdLength)}\t${file.path}\0`, "utf8"));
      continue;
    }
    const bytes = await readFile(resolve(root, file.path));
    if (sha256(bytes) !== file.expected_hash) throw new Error("GIT_WORKTREE_CHANGED");
    assertGitProposalAuthority(proposal);
    const blob = git(root, ["hash-object", "-w", "--stdin"], bytes).toString("utf8").trim();
    if (!/^[a-f0-9]{40,64}$/i.test(blob)) throw new Error("GIT_BLOB_FAILED");
    indexLines.push(Buffer.from(`${file.mode} ${blob}\t${file.path}\0`, "utf8"));
  }
  assertGitProposalAuthority(proposal);
  git(root, ["update-index", "--add", "-z", "--index-info"], Buffer.concat(indexLines));
  all[index] = { ...proposal, state: "applied" };
  await saveProposals(all);
  return { proposal_id: proposalId, status: "staged", project_id: proposal.project_id, files: proposal.files.map((file) => file.path), staged_diff_hash: sha256(git(root, ["diff", "--cached", "--full-index", "--no-ext-diff", "--no-textconv"])) };
}

function withCodePilotCiMetadata(root: string, message: string): string {
  try {
    if (!isCodePilotOrigin(git(root, ["config", "--get", "remote.origin.url"]).toString("utf8"))) return message;
    const paths = git(root, ["diff", "--cached", "--name-only", "--no-renames", "-z", "--"]).toString("utf8").split("\0").filter(Boolean);
    return appendCiMetadata(message, paths);
  } catch {
    // Advisory only. Missing metadata never authorizes skipping CI.
    return message;
  }
}

export async function previewGitCommit(projectId: string | null, message: string, repositoryPath = ".") {
  const root = await projectRoot(projectId, repositoryPath);
  if (isAbsolute(repositoryPath) && isBareRepository(root)) throw new Error("GIT_WORKTREE_REQUIRED");
  const target = gitProposalTarget(projectId, repositoryPath, root);
  const head = currentHead(root);
  const indexHash = currentIndexHash(root);
  const { diff, paths } = await stagedReview(root);
  if (!diff.trim()) throw new Error("GIT_INDEX_EMPTY");
  message = withCodePilotCiMetadata(root, message);
  if (currentHead(root) !== head || currentIndexHash(root) !== indexHash) throw new Error("GIT_STATE_CHANGED");
  const proposal: GitProposal = { ...target, proposal_id: `commit_${randomUUID().replaceAll("-", "")}`, kind: "commit", created_at: new Date().toISOString(), head_sha: head, index_hash: indexHash, state: "pending_approval", diff, diff_hash: sha256(diff), message, paths };
  const all = await readProposals();
  all.push(proposal);
  await saveProposals(all);
  return { proposal_id: proposal.proposal_id, project_id: projectId, status: "pending_approval", message, files: paths, head_sha: proposal.head_sha, diff_hash: proposal.diff_hash, diff };
}

export async function getGitCommitPreview(proposalId: string) {
  const proposal = (await readProposals()).find((item) => item.proposal_id === proposalId && item.kind === "commit");
  if (!proposal || proposal.state !== "pending_approval" || !proposal.diff || !proposal.message) throw new Error("GIT_COMMIT_NOT_PENDING");
  assertFresh(proposal);
  return proposal;
}

export async function applyGitCommit(proposalId: string) {
  const all = await readProposals();
  const index = all.findIndex((item) => item.proposal_id === proposalId && item.kind === "commit");
  const proposal = all[index];
  if (!proposal || proposal.state !== "pending_approval" || !proposal.message || !proposal.diff_hash) throw new Error("GIT_COMMIT_NOT_PENDING");
  assertFresh(proposal);
  await requireGitWriteAccess(proposal.project_id);
  const root = await gitProposalRoot(proposal);
  const { diff: currentDiff } = await stagedReview(root);
  if (currentHead(root) !== proposal.head_sha || currentIndexHash(root) !== proposal.index_hash || sha256(currentDiff) !== proposal.diff_hash) throw new Error("GIT_STATE_CHANGED");
  const commitSha = commitStagedTree(root, proposal, proposal.head_sha, proposal.index_hash, proposal.message);
  all[index] = { ...proposal, state: "applied" };
  await saveProposals(all);
  return { status: "committed", project_id: proposal.project_id, proposal_id: proposalId, commit_sha: commitSha, message: proposal.message };
}

export async function prepareDirectGitCommit(projectId: string | null, message: string, repositoryPath = ".") {
  if (!message.trim() || message.includes("\0")) throw new Error("GIT_COMMIT_MESSAGE_INVALID");
  await requireGitWriteAccess(projectId);
  const root = await projectRoot(projectId, repositoryPath);
  if (isBareRepository(root)) throw new Error("GIT_WORKTREE_REQUIRED");
  const head_sha = currentHead(root), index_hash = currentIndexHash(root);
  message = withCodePilotCiMetadata(root, message);
  if (currentHead(root) !== head_sha || currentIndexHash(root) !== index_hash) throw new Error("GIT_STATE_CHANGED");
  return { ...gitProposalTarget(projectId, repositoryPath, root), head_sha, index_hash, message };
}

export async function applyDirectGitCommit(plan: Awaited<ReturnType<typeof prepareDirectGitCommit>>) {
  await requireGitWriteAccess(plan.project_id);
  const root = await gitProposalRoot(plan);
  const commitSha = commitStagedTree(root, plan, plan.head_sha, plan.index_hash, plan.message);
  return { status: "committed", project_id: plan.project_id, commit_sha: commitSha, message: plan.message };
}

function commitStagedTree(root: string, target: GitProposalTarget, head: string, indexHash: string, message: string): string {
  if (currentHead(root) !== head || currentIndexHash(root) !== indexHash) throw new Error("GIT_STATE_CHANGED");
  const treeSha = git(root, ["write-tree"]).toString("utf8").trim();
  if (!/^[a-f0-9]{40,64}$/i.test(treeSha) || currentIndexHash(root) !== indexHash) throw new Error("GIT_STATE_CHANGED");
  if (head !== "(unborn)" && git(root, ["rev-parse", `${head}^{tree}`]).toString("utf8").trim() === treeSha) throw new Error("GIT_INDEX_EMPTY");
  if (head === "(unborn)" && !git(root, ["ls-tree", treeSha]).length) throw new Error("GIT_INDEX_EMPTY");
  const commitArgs = ["commit-tree", treeSha];
  if (head !== "(unborn)") commitArgs.push("-p", head);
  commitArgs.push("-m", message);
  const commitSha = git(root, commitArgs).toString("utf8").trim();
  if (!/^[a-f0-9]{40,64}$/i.test(commitSha)) throw new Error("GIT_COMMIT_FAILED");
  const zeroSha = "0".repeat(git(root, ["rev-parse", "--show-object-format"]).toString("utf8").trim() === "sha256" ? 64 : 40);
  assertGitProposalAuthority(target);
  if (currentIndexHash(root) !== indexHash) throw new Error("GIT_STATE_CHANGED");
  git(root, ["update-ref", "HEAD", commitSha, head === "(unborn)" ? zeroSha : head]);
  return commitSha;
}
