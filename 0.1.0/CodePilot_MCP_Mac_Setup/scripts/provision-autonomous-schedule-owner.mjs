import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { platformPaths } from "./codepilot.mjs";
import { readAutoConfig } from "./runtime-auto-update.mjs";

function updateHelperRevocation(configDir, helperId, revoked, platform = process.platform) {
  const policyPath = join(configDir, "owner-authorization.json");
  let current = { schema: 1, revoked_helpers: [] };
  if (existsSync(policyPath)) {
    const st = lstatSync(policyPath);
    if (!st.isFile() || st.isSymbolicLink() || (platform !== "win32" && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) {
      throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
    }
    current = JSON.parse(readFileSync(policyPath, "utf8"));
  } else if (!revoked) {
    return;
  }
  const set = new Set(Array.isArray(current.revoked_helpers) ? current.revoked_helpers : []);
  if (revoked) set.add(helperId);
  else set.delete(helperId);
  const next = { ...current, schema: 1, revoked_helpers: [...set], updated_at: new Date().toISOString() };
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const tmp = policyPath + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, policyPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function provisionScheduleOwner(configDir, spawn = spawnSync, platform = process.platform) {
  if (!["darwin","win32"].includes(platform)) throw Error("AUTONOMOUS_SCHEDULE_OWNER_PLATFORM_UNSUPPORTED");
  const config = readAutoConfig(configDir);
  const path = join(configDir,"autonomous-schedule-owner.json");
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || (platform !== "win32" && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
  } catch(e) { if (e.code !== "ENOENT") throw e; }
  const result = spawn(platform === "darwin" ? "/usr/bin/ssh" : "ssh", [
    "-T", ...(platform === "darwin" ? ["-o","UseKeychain=yes"] : []),
    "-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=8","-o","IdentitiesOnly=yes","-i",config.ssh_identity,config.ssh_target,
    "sudo","-n","/usr/local/sbin/codepilot-coordinator-schedule-admin"
  ], { input: JSON.stringify({method:"GET",path:"/api/v1/admin/schedules"}), encoding:"utf8", timeout:20000,maxBuffer:262144,windowsHide:true });
  if (result.error || result.status !== 0) throw Error("AUTONOMOUS_SCHEDULE_OWNER_HELPER_UNAVAILABLE");
  let status;
  try { status = JSON.parse(result.stdout); } catch { throw Error("AUTONOMOUS_SCHEDULE_OWNER_RESPONSE_INVALID"); }
  if (!Array.isArray(status?.schedules) || !Array.isArray(status?.timers) || !Array.isArray(status?.recent_runs)) throw Error("AUTONOMOUS_SCHEDULE_OWNER_RESPONSE_INVALID");
  const binding = createHash("sha256").update(JSON.stringify([config.ssh_target,config.ssh_identity])).digest("hex");
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp,JSON.stringify({schema:1,enabled:true,binding})+"\n",{flag:"wx",mode:0o600});
    renameSync(tmp,path);
  } finally { rmSync(tmp,{force:true}); }
  updateHelperRevocation(configDir, "schedule-admin", false, platform);
  return {status:"AUTHORIZED"};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const {configDir} = platformPaths();
    if (args.length === 1 && args[0] === "--disable") {
      rmSync(join(configDir,"autonomous-schedule-owner.json"),{force:true});
      updateHelperRevocation(configDir, "schedule-admin", true);
      console.log("AUTONOMOUS_SCHEDULE_OWNER_DISABLED");
    } else if (args.length === 1 && args[0] === "--enable") {
      provisionScheduleOwner(configDir);
      console.log("AUTONOMOUS_SCHEDULE_OWNER_AUTHORIZED");
    } else throw Error("AUTONOMOUS_SCHEDULE_OWNER_USE_ENABLE_OR_DISABLE");
  } catch(e) {
    console.error(typeof e.message === "string" && /^[A-Z0-9_]{1,100}$/.test(e.message) ? e.message : "AUTONOMOUS_SCHEDULE_OWNER_PROVISION_FAILED");
    process.exitCode = 1;
  }
}
