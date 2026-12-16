import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ScheduleAdminRequest = { method: "GET" | "POST" | "PUT"; path: string; key?: string; body?: unknown };
const collection = "/api/v1/admin/schedules";
// Canonical URI encoding permits colon in schedule IDs; reject all other escapes.
const item = /^\/api\/v1\/admin\/schedules\/[A-Za-z0-9](?:[A-Za-z0-9._:-]|%3A){0,159}$/;
const control = /^\/api\/v1\/admin\/schedules\/[A-Za-z0-9](?:[A-Za-z0-9._:-]|%3A){0,159}\/control$/;
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
export function validateScheduleAdminRequest(value: unknown): ScheduleAdminRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("AUTONOMOUS_SCHEDULE_REQUEST_INVALID");
  const r = value as ScheduleAdminRequest;
  if (Object.keys(r).some(k => !["method","path","key","body"].includes(k)) || typeof r.path !== "string" || /[\r\n\0]/.test(r.path)) throw Error("AUTONOMOUS_SCHEDULE_REQUEST_INVALID");
  const tick = r.method === "POST" && r.path === collection + "/tick";
  const read = r.method === "GET" && r.path === collection;
  const write = (r.method === "POST" && (r.path === collection || control.test(r.path))) || (r.method === "PUT" && item.test(r.path) && r.path !== collection + "/tick");
  if (!(read || tick || write) || (read && (r.key !== undefined || r.body !== undefined)) ||
      (tick && (r.key !== undefined || !r.body || typeof r.body !== "object" || Array.isArray(r.body) || Object.keys(r.body).length !== 0)) ||
      (write && (typeof r.key !== "string" || !keyPattern.test(r.key) || !r.body || typeof r.body !== "object" || Array.isArray(r.body)))) throw Error("AUTONOMOUS_SCHEDULE_REQUEST_INVALID");
  return r;
}
export async function scheduleNativeAdminRequest(value: unknown, credential: string, request: typeof fetch = fetch) {
  const r = validateScheduleAdminRequest(value);
  if (!credential) throw Error("AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");
  const response = await request("http://127.0.0.1:8090" + r.path, {
    method: r.method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "x-coordinator-admin-token": credential, ...(r.key ? {"idempotency-key": r.key} : {}), ...(r.method !== "GET" ? {"content-type":"application/json"} : {}) },
    ...(r.method !== "GET" ? {body: JSON.stringify(r.body)} : {})
  });
  const body = await response.json() as {error?: {code?: string}};
  if (!response.ok) {
    const code = body.error?.code;
    throw Error(typeof code === "string" && /^[A-Z0-9_]{1,100}$/.test(code) ? code : "AUTONOMOUS_SCHEDULE_ADMIN_FAILED");
  }
  return body;
}
async function main() {
  const raw = readFileSync(0);
  if (raw.length > 65536) throw Error("AUTONOMOUS_SCHEDULE_REQUEST_TOO_LARGE");
  const data = await scheduleNativeAdminRequest(JSON.parse(raw.toString("utf8")), process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN ?? "");
  process.stdout.write(JSON.stringify(data) + "\n");
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => {
  console.error(e instanceof Error && /^(AUTONOMOUS|COORDINATOR|SCHEDULER|MAINTENANCE)_[A-Z0-9_]{1,100}$/.test(e.message) ? e.message : "AUTONOMOUS_SCHEDULE_ADMIN_FAILED");
  process.exitCode = 1;
});
