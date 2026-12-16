import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { centralTrust } from "../trust/manager.js";
import { validateScheduleAdminRequest, type ScheduleAdminRequest } from "../coordinator/schedule-native-admin.js";

function ownerConfigDir(env = process.env): string {
  return process.platform === "win32" ? join(env.APPDATA || join(homedir(),"AppData","Roaming"),"CodePilotMCP") : join(homedir(),"Library","Application Support","CodePilotMCP");
}
function readPrivateJson(path: string): unknown {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || (process.platform !== "win32" && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
  return JSON.parse(readFileSync(path,"utf8"));
}
export function ownerScheduleEnabled(env = process.env): boolean {
  if (!["win32","darwin"].includes(process.platform)) return false;
  let raw: unknown;
  try { raw = readPrivateJson(join(ownerConfigDir(env),"autonomous-schedule-owner.json")); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
  const c = raw as {schema?: number; enabled?: boolean; binding?: string};
  if (Object.keys(c).some(k => !["schema","enabled","binding"].includes(k)) || c.schema !== 1 || c.enabled !== true || typeof c.binding !== "string" || !/^[a-f0-9]{64}$/.test(c.binding)) throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED");
  return true;
}
export function ownerScheduleRequest(value: ScheduleAdminRequest, env = process.env, spawn = spawnSync): unknown {
  const r = validateScheduleAdminRequest(value);
  if (!ownerScheduleEnabled(env)) throw Error("AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");
  centralTrust.requireGlobalFullTrust();
  const dir = ownerConfigDir(env);
  let c: {schema?: number; enabled?: boolean; ssh_target?: string; ssh_identity?: string};
  try {
    const p = join(dir,"automatic-runtime-update.json");
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || (process.platform !== "win32" && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) throw Error("invalid");
    c = JSON.parse(readFileSync(p,"utf8"));
    if (!c || Object.keys(c).some(k => !["schema","enabled","ssh_target","ssh_identity"].includes(k)) || c.schema !== 1 || c.enabled !== true || typeof c.ssh_target !== "string" || !/^[a-z_][a-z0-9_-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(c.ssh_target) || typeof c.ssh_identity !== "string" || !isAbsolute(c.ssh_identity) || /[\r\n\0]/.test(c.ssh_identity)) throw Error("invalid");
    const marker = readPrivateJson(join(dir,"autonomous-schedule-owner.json")) as {binding?: string};
    const binding = createHash("sha256").update(JSON.stringify([c.ssh_target,c.ssh_identity])).digest("hex");
    if (marker.binding !== binding) throw Error("invalid");
  } catch { throw Error("AUTONOMOUS_SCHEDULE_OWNER_CONFIG_REQUIRED"); }
  const result = spawn(process.platform === "darwin" ? "/usr/bin/ssh" : "ssh", [
    "-T", ...(process.platform === "darwin" ? ["-o","UseKeychain=yes"] : []),
    "-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=8","-o","IdentitiesOnly=yes","-i",c.ssh_identity,c.ssh_target,
    "sudo","-n","/usr/local/sbin/codepilot-coordinator-schedule-admin"
  ], { input: JSON.stringify(r), encoding: "utf8", timeout: 20000, maxBuffer: 262144, windowsHide: true });
  if (result.error || result.status !== 0) {
    const code = String(result.stderr ?? "").trim();
    throw Error(/^(AUTONOMOUS|COORDINATOR|SCHEDULER|MAINTENANCE)_[A-Z0-9_]{1,100}$/.test(code) ? code : "AUTONOMOUS_SCHEDULE_OWNER_HELPER_UNAVAILABLE");
  }
  try { return JSON.parse(result.stdout); } catch { throw Error("AUTONOMOUS_SCHEDULE_OWNER_RESPONSE_INVALID"); }
}
