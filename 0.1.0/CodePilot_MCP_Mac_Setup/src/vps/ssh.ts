import { parseCoordinatorStatus } from "./status.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";

export type SshTarget = { host: string; user?: string | undefined; port?: number | undefined };
type Env = NodeJS.ProcessEnv;

const askpass = `#!/bin/sh
case "$CODEPILOT_SSH_PROMPT_MODE:$1" in
  host:*"key fingerprint is:"*"Are you sure you want to continue connecting"*) ;;
  password:*"'s password: "*) ;;
  *) exit 1 ;;
esac
exec /usr/bin/osascript - "$CODEPILOT_SSH_PROMPT_MODE" "$CODEPILOT_SSH_DESTINATION" "$1" 2>/dev/null <<'APPLESCRIPT'
on run argv
  set destination to item 2 of argv
  if item 1 of argv is "host" then
    set dialogResult to display dialog ("核對主機指紋後再繼續。" & return & return & item 3 of argv) with title ("CodePilot SSH · " & destination) buttons {"取消", "指紋相符"} default button "取消" cancel button "取消" giving up after 60
    if gave up of dialogResult then error number -128
    return "yes"
  end if
  set dialogResult to display dialog ("輸入 " & destination & " 的 VPS 密碼，以安裝 CodePilot SSH 公鑰。" & return & return & item 3 of argv) with title "CodePilot SSH" default answer "" with hidden answer buttons {"取消", "安裝公鑰"} default button "安裝公鑰" cancel button "取消" giving up after 60
  if gave up of dialogResult then error number -128
  return text returned of dialogResult
end run
APPLESCRIPT
`;

const installKey = `set -eu
IFS= read -r key
umask 077
mkdir -p "$HOME/.ssh"
file="$HOME/.ssh/authorized_keys"
touch "$file"
if ! grep -Fqx -- "$key" "$file"; then
  printf '\\n%s\\n' "$key" >> "$file"
fi`;

export function sshExecutable(platform=process.platform, env:Env=process.env) {
  if(platform==="darwin") return "/usr/bin/ssh";
  if(platform==="win32") return win32.join(env.SystemRoot || "C:\\Windows","System32","OpenSSH","ssh.exe");
  throw Error("VPS_SSH_PLATFORM_UNSUPPORTED");
}

function run(file: string, args: string[], signal: AbortSignal, env?: Env, input?: string) {
  signal.throwIfAborted();
  return new Promise<{ ok: boolean; stderr: string; stdout:string }>((resolve, reject) => {
    const child = spawn(file, args, { env, detached: process.platform !== "win32", windowsHide:true, stdio: ["pipe", "pipe", "pipe"] });
    const stop = () => {
      if (!child.pid) return;
      try {
        if(process.platform==="win32") child.kill("SIGKILL"); else process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(stop, 75_000).unref();
    let stderr = "", stdout = "";
    child.stdout.setEncoding("utf8").on("data",(chunk:string)=>{stdout=(stdout+chunk).slice(-32768);});
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-32_768);
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.on("error", () => reject(new Error("VPS_SSH_LOCAL_COMMAND_FAILED")));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(signal.reason);
      resolve({ ok: code === 0, stderr, stdout });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

function options(target: SshTarget) {
  return [
    "-T", "-o", "ConnectTimeout=8", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    ...(target.user ? ["-l", target.user] : []),
    ...(target.port ? ["-p", String(target.port)] : []),
  ];
}

function ssh(target: SshTarget, extra: string[], command: string, signal: AbortSignal, env?: Env, input?: string) {
  return run(sshExecutable(), [...options(target), ...extra, "--", target.host, command],
    signal, { ...process.env, LC_ALL: "C", ...env }, input);
}

export function buildVpsProbeArgs(target: SshTarget, identity?: string): string[] {
  return [
    "-T", "-o", "ConnectTimeout=8", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
    ...(target.user ? ["-l", target.user] : []),
    ...(target.port ? ["-p", String(target.port)] : []),
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "ControlPath=none",
    ...(identity ? ["-i", identity, "-o", "IdentitiesOnly=yes"] : []),
    "--", target.host, "true",
  ];
}

function probe(target: SshTarget, signal: AbortSignal, identity?: string) {
  // Explicit native OpenSSH probe argv, independent of the remote-command wrapper.
  return run(sshExecutable(), buildVpsProbeArgs(target, identity), signal, { ...process.env, LC_ALL: "C" });
}

async function exists(file: string) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function publicKeyPath(target: SshTarget) {
  const digest = createHash("sha256").update(JSON.stringify([target.host, target.user, target.port])).digest("hex");
  return join(homedir(), ".ssh", "codepilot-vps", digest, "id_ed25519.pub");
}

async function createKey(publicPath: string, signal: AbortSignal) {
  const keyDirectory = dirname(publicPath);
  const directory = dirname(keyDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, ".key-"));
  try {
    const result = await run("/usr/bin/ssh-keygen", [
      "-q", "-t", "ed25519", "-N", "", "-C", "CodePilot VPS", "-f", join(temporary, "id_ed25519"),
    ], signal);
    if (!result.ok) throw Error("VPS_SSH_KEY_GENERATION_FAILED");
    signal.throwIfAborted();
    try {
      await rename(temporary, keyDirectory);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") ||
          !await exists(publicPath)) throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function result(target: SshTarget, status: string, identityFile?: string) {
  return { ok: true, status, target, ...(identityFile ? { identity_file: identityFile } : {}) };
}

export function buildVpsIdentityCandidates(
  identity: string | undefined,
  managedIdentity: string,
  managed: boolean,
  ownerIdentity?: string,
): Array<string | undefined> {
  if (identity) return [identity];
  const candidates: Array<string | undefined> = [];
  if (managed) candidates.push(managedIdentity);
  if (ownerIdentity && ownerIdentity !== managedIdentity) candidates.push(ownerIdentity);
  candidates.push(undefined);
  return candidates;
}

export function shouldRetryVpsIdentity(stderr: string) {
  return /Permission denied/i.test(stderr) &&
    !/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY|Host key verification failed/i.test(stderr);
}

export async function connectVps(target: SshTarget, signal: AbortSignal, existingIdentity?: string, ownerIdentity?: string) {
  sshExecutable();
  const publicPath = publicKeyPath(target);
  const managedIdentity = publicPath.slice(0, -4);
  const managed = await exists(managedIdentity);
  const identities = buildVpsIdentityCandidates(existingIdentity, managedIdentity, managed, ownerIdentity);
  const probeExisting = async () => {
    let last: { ok: boolean; stderr: string; stdout: string } | undefined;
    for (const identity of identities) {
      last = await probe(target, signal, identity);
      if (last.ok) return { ...last, identity };
      if (!shouldRetryVpsIdentity(last.stderr)) break;
    }
    return { ...last!, identity: undefined };
  };
  let connection = await probeExisting();
  if (connection.ok) return result(target, "existing_ssh", connection.identity);

  const acceptsPassword = () => /Permission denied \([^)]*\bpassword\b[^)]*\)/i.test(connection.stderr);
  const hostUnverified = /Host key verification failed/i.test(connection.stderr);
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|REVOKED HOST KEY/i.test(connection.stderr))
    throw Error("VPS_SSH_HOST_KEY_CHANGED");
  if(process.platform==="win32"){
    if(hostUnverified)throw Error("VPS_SSH_HOST_UNVERIFIED");
    if(/Permission denied/i.test(connection.stderr))throw Error("VPS_SSH_WINDOWS_OWNER_SETUP_REQUIRED");
  }
  if (!hostUnverified && !acceptsPassword()) throw Error("VPS_SSH_CONNECTION_OR_AUTH_UNAVAILABLE");
  const temporary = await mkdtemp(join(tmpdir(), "codepilot-ssh-"));
  try {
    const helper = join(temporary, "askpass");
    await writeFile(helper, askpass, { mode: 0o700, flag: "wx" });
    const destination = [target.user ? `${target.user}@` : "", target.host, target.port ? `:${target.port}` : ""].join("");
    const env = {
      SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: "force",
      CODEPILOT_SSH_DESTINATION: destination,
    };
    if (hostUnverified) {
      await ssh(target, [
        "-o", "BatchMode=no", "-o", "StrictHostKeyChecking=ask", "-o", "UpdateHostKeys=no",
        "-o", "PreferredAuthentications=none", "-o", "ControlPath=none",
      ], "true", signal, { ...env, CODEPILOT_SSH_PROMPT_MODE: "host" });
      connection = await probeExisting();
      if (connection.ok) return result(target, "existing_ssh", connection.identity);
      if (/Host key verification failed/i.test(connection.stderr)) throw Error("VPS_SSH_HOST_UNVERIFIED");
    }
    if (!acceptsPassword()) throw Error("VPS_SSH_PASSWORD_UNAVAILABLE");
    if (!managed) await createKey(publicPath, signal);
    const publicKey = await readFile(publicPath, "utf8");
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+ CodePilot VPS\n$/.test(publicKey))
      throw Error("VPS_SSH_INVALID_PUBLIC_KEY");
    const installation = await ssh(target, [
      "-o", "BatchMode=no", "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
      "-o", "PreferredAuthentications=password", "-o", "NumberOfPasswordPrompts=1",
      "-o", "ControlPath=none",
    ], installKey, signal, { ...env, CODEPILOT_SSH_PROMPT_MODE: "password" }, publicKey);
    if (!installation.ok) throw Error("VPS_SSH_SETUP_CANCELLED_OR_FAILED");
    if (!(await probe(target, signal, managedIdentity)).ok) throw Error("VPS_SSH_KEY_NOT_ACCEPTED");
    return result(target, "key_installed", managedIdentity);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}


// This fixed remote helper must be installed and authorized by the VPS owner.
export async function coordinatorStatus(target:SshTarget,signal:AbortSignal,identity?:string,ownerIdentity?:string){
  const managed=publicKeyPath(target).slice(0,-4);
  const identities=buildVpsIdentityCandidates(identity,managed,await exists(managed),ownerIdentity);
  for(const candidate of identities){
    const result=await ssh(target,["-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","UpdateHostKeys=no","-o","ControlPath=none",...(candidate?["-i",candidate,"-o","IdentitiesOnly=yes"]:[])],"/usr/local/bin/codepilot-coordinator-status",signal);
    if(result.ok)return parseCoordinatorStatus(result.stdout);
    if(!shouldRetryVpsIdentity(result.stderr))break;
  }
  throw Error("VPS_SSH_STATUS_UNAVAILABLE");
}
