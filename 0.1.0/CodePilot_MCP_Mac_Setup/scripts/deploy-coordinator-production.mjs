#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fingerprint as computeBuildFingerprint } from "./coordinator-build-fingerprint.mjs";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const root = resolve(packageRoot, "..", "..");
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const host = value("--host", "ubuntu@15.235.244.186");
const identity = value("--identity", "");
const expected = value("--commit", "HEAD");
const registryImage = value("--image", "");
const imageRevision = value("--image-revision", "");
const fingerprint = value("--fingerprint", "");
let ghcrReadToken = process.env.GHCR_READ_TOKEN ?? "";
delete process.env.GHCR_READ_TOKEN;
if (registryImage || imageRevision || fingerprint) {
  if (!/^ghcr\.io\/kuronekoli\/codepilot-coordinator@sha256:[a-f0-9]{64}$/.test(registryImage) ||
      !/^[a-f0-9]{40}$/.test(imageRevision) || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw Error("Invalid Coordinator registry image, revision or fingerprint");
  }
}
if (!/^[a-z_][a-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) throw Error("Invalid SSH target");

if (!identity) {
  console.error("請以 --identity 指定已核准的 SSH 身分檔路徑。");
  process.exit(2);
}
const sshOptions = ["-i", identity, "-p", "22", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
function run(command, commandArgs, options = {}) {
  return new Promise(async (resolvePromise, reject) => {
    const child = spawn(command, commandArgs, { cwd: root, stdio: options.stdio ?? "inherit", windowsHide: true });
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)));
    try { if (options.input) await options.input(child.stdin); }
    catch (error) { child.kill(); reject(error); }
  });
}
function git(...gitArgs) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", gitArgs, { cwd: root, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", data => stdout += data);
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolvePromise(stdout.trim()) : reject(new Error(`git ${gitArgs[0]} exited ${code}`)));
  });
}

const commit = await git("rev-parse", `${expected}^{commit}`);
const branch = await git("branch", "--show-current");
const origin = await git("rev-parse", "origin/main^{commit}");
const remoteMain = (await git("ls-remote", "origin", "refs/heads/main")).split(/\s+/)[0];
if (commit !== remoteMain) throw Error("Deployment source is no longer remote main");
if (registryImage && computeBuildFingerprint({repo:root,ref:commit,epoch:process.env.COORDINATOR_BUILD_EPOCH??""}) !== fingerprint) throw Error("Deployment image fingerprint does not match current main");
if (branch !== "main" || commit !== origin) throw new Error(`部署要求 main 的已推送 HEAD；本機=${commit} origin/main=${origin} branch=${branch}`);
const status = await git("status", "--porcelain", "--untracked-files=all");
if (status) throw new Error(`工作樹必須乾淨才能部署：\n${status}`);
const short = commit.slice(0, 12);
const remoteDir = `/tmp/codepilot-coordinator-${commit}`;
const remoteScript = `/tmp/deploy-coordinator-production-${commit}.sh`;
const tempDir = await mkdtemp(join(tmpdir(), "codepilot-coordinator-deploy-"));
try {
  if (!registryImage) {
    const archive = join(tempDir, "source.tar");
    await new Promise((resolvePromise, reject) => {
      const child = spawn("git", ["archive", "--format=tar", commit, "0.1.0/CodePilot_MCP_Mac_Setup"], { cwd: root, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      const file = createWriteStream(archive);
      child.stdout.pipe(file);
      child.on("error", reject);
      file.on("error", reject);
      const childDone = new Promise((resolveDone, rejectDone) => {
        child.on("error", rejectDone);
        child.on("close", code => code === 0 ? resolveDone() : rejectDone(new Error(`git archive exited ${code}`)));
      });
      const fileDone = new Promise((resolveDone, rejectDone) => {
        file.on("error", rejectDone);
        file.on("finish", resolveDone);
      });
      Promise.all([childDone, fileDone]).then(resolvePromise, reject);
    });
    console.log(`已確認目標 commit ${commit}，傳送封存原始碼至既有 VPS。`);
    await run("ssh", [...sshOptions, host, `umask 077; mkdir -p '${remoteDir}' && tar -xf - -C '${remoteDir}'`], {
      stdio: ["pipe", "inherit", "inherit"], input: stdin => pipeline(createReadStream(archive), stdin),
    });
  } else {
    if (!ghcrReadToken) throw Error("GHCR_READ_TOKEN is required for CI digest deployment");
    const tokenInput = Buffer.from(`${ghcrReadToken}\n`, "utf8");
    ghcrReadToken = "";
    await run("ssh", [...sshOptions, host, "ghcr-login"], {
      stdio: ["pipe", "inherit", "inherit"],
      input: stdin => new Promise((resolveInput, rejectInput) => {
        stdin.end(tokenInput, error => {
          tokenInput.fill(0);
          error ? rejectInput(error) : resolveInput();
        });
      }),
    });
    console.log("VPS GHCR read-only authentication refreshed through the fixed SSH entrypoint.");
    console.log("Deploying CI image by digest; source archive transfer skipped.");
    console.log(`開始正式部署 production-${short}；使用 VPS 固定 CI 部署入口。`);
    const command = `deploy ${commit} ${registryImage} ${imageRevision} ${fingerprint}`;
    await run("ssh", [...sshOptions, host, command]);
    console.log("CI digest deployment command completed.");
    await rm(tempDir, { recursive: true, force: true });
    process.exit(0);
  }
  const localRemoteScript = join(tempDir, "deploy-coordinator-production.sh");
  const committedScript = await git("show", `${commit}:0.1.0/CodePilot_MCP_Mac_Setup/scripts/deploy-coordinator-production.sh`);
  await writeFile(localRemoteScript, committedScript.replace(/\r\n/g, "\n") + "\n", { mode: 0o600 });
  await run("scp", [...sshOptions.slice(0, 2), "-P", "22", ...sshOptions.slice(4), localRemoteScript, `${host}:${remoteScript}`]);
  console.log(`開始正式部署 production-${short}；SSH 與 Compose 輸出不包含管理憑證。`);
  await run("ssh", [...sshOptions, host, `sudo -n bash '${remoteScript}' '${commit}' '${remoteDir}'${registryImage ? ` '${registryImage}' '${imageRevision}' '${fingerprint}'` : ""}`]);
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
