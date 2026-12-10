// Owner-only staging entrypoint. No Production URL or caller-selected identity.
import { constants, openSync, fstatSync, closeSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { pathToFileURL } from "node:url";

export const identity = Object.freeze({
  worker_id: "muse-staging-worker",
  device_id: "muse-staging-vps",
  runtime_id: "muse-staging-runtime",
  session_id: "muse-staging-session",
  instance_id: "muse-staging-instance",
  platform: "linux",
  capabilities: Object.freeze(["bbc.pipeline"]),
});
export const flags = Object.freeze([
  "MUSE_ENABLE_LEASE_WRITES", "MUSE_ENABLE_PIPELINE_TOOLS",
  "MUSE_ENABLE_NATIVE_VALIDATION", "MUSE_ENABLE_PUBLICATION",
  "MUSE_ENABLE_EXECUTION", "MUSE_ENABLE_COMPLETION",
]);
const credentialPattern = /^[A-Za-z0-9_-]{40,64}$/;
const adminPath = "/run/muse-owner/admin";
const connectorPath = "/run/muse-owner/connector";
const publicHost = "muse.kuronekoli.uk";

export function readPrivate(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 ||
        (process.platform !== "win32" &&
         ((stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()))) {
      throw Error("MUSE_PRIVATE_FILE_INVALID");
    }
    const value = readFileSync(fd, "utf8").trim();
    if (!credentialPattern.test(value)) throw Error("MUSE_PRIVATE_VALUE_INVALID");
    return value;
  } finally { closeSync(fd); }
}

function isLoopback(base) {
  const u = new URL(base);
  return u.protocol === "http:" && u.hostname === "127.0.0.1" &&
    !!u.port && u.pathname === "/" && !u.username && !u.password &&
    !u.search && !u.hash;
}

export async function enroll({ base, admin, requested = identity }) {
  if (!isLoopback(base)) throw Error("MUSE_STAGING_LOOPBACK_REQUIRED");
  if (!credentialPattern.test(admin ?? "")) throw Error("MUSE_OWNER_AUTH_REQUIRED");
  if (!requested || Object.keys(requested).length !== Object.keys(identity).length ||
      Object.entries(identity).some(([k,v]) =>
        JSON.stringify(requested[k]) !== JSON.stringify(v))) {
    throw Error("MUSE_IDENTITY_MISMATCH");
  }
  const response = await fetch(new URL("/api/v1/admin/workers", base), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json",
      "x-coordinator-admin-token": admin,
      "idempotency-key": identity.worker_id },
    body: JSON.stringify(identity),
  });
  if (response.status !== 201) throw Error("MUSE_ENROLLMENT_REJECTED");
  const body = await response.json();
  if (body.worker_id !== identity.worker_id ||
      !credentialPattern.test(body.token ?? "") ||
      JSON.stringify(body.capabilities) !== JSON.stringify(identity.capabilities) ||
      typeof body.created !== "boolean") throw Error("MUSE_ENROLLMENT_RESPONSE_INVALID");
  return body;
}

// Probe the existing stateless Streamable HTTP contract, without printing
// JSON-RPC bodies, headers, connector credentials, or signed transfer URLs.
export async function verifyGateway({ base, key, host = publicHost }) {
  if (!credentialPattern.test(key ?? "")) throw Error("MUSE_CONNECTOR_KEY_INVALID");
  const url = new URL("/mcp", base);
  if (!isLoopback(base) &&
      (base !== "https://" + publicHost + "/" || host !== publicHost)) {
    throw Error("MUSE_PROBE_TARGET_INVALID");
  }
  let id = 0;
  const rpc = async (method, params = {}, auth = true) => {
    const notification = method.startsWith("notifications/");
    const body = JSON.stringify({jsonrpc:"2.0", ...(!notification ? {id:++id} : {}), method, params});
    return new Promise((resolve, reject) => {
      const req = (url.protocol === "https:" ? httpsRequest : request)(url, {
        method:"POST", headers:{ host, "content-type":"application/json",
          accept:"application/json, text/event-stream",
          "mcp-protocol-version":"2025-11-25", "content-length":Buffer.byteLength(body),
          ...(auth ? {authorization:"Bearer " + key} : {}) },
        timeout:12000,
      }, res => {
        const chunks = []; let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > 1024*1024) req.destroy(Error("MUSE_PROBE_RESPONSE_TOO_LARGE"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          try { resolve({status:res.statusCode, body:size ? JSON.parse(Buffer.concat(chunks)) : null}); }
          catch { reject(Error("MUSE_PROBE_RESPONSE_INVALID")); }
        });
      });
      req.on("timeout", () => req.destroy(Error("MUSE_PROBE_TIMEOUT")));
      req.on("error", reject); req.end(body);
    });
  };
  const init = await rpc("initialize", {protocolVersion:"2025-11-25", capabilities:{},
    clientInfo:{name:"muse-owner-provision",version:"1"}});
  if (init.status !== 200 || init.body?.result?.protocolVersion !== "2025-11-25" ||
      !init.body.result.capabilities?.tools) throw Error("MUSE_INITIALIZE_FAILED");
  if ((await rpc("notifications/initialized")).status !== 202) throw Error("MUSE_INITIALIZED_FAILED");
  const list = await rpc("tools/list");
  const names = list.body?.result?.tools?.map(t => t.name).sort();
  if (list.status !== 200 || !Array.isArray(names) ||
      JSON.stringify(names) !== JSON.stringify(["yt_skill_manifest","yt_task_list","yt_worker_status"])) {
    throw Error("MUSE_UNEXPECTED_TOOL_SURFACE");
  }
  const status = await rpc("tools/call", {name:"yt_worker_status",arguments:{}});
  const result = status.body?.result;
  const worker = result?.structuredContent;
  if (status.status !== 200 || !result || result.isError ||
      worker?.worker_id !== identity.worker_id ||
      JSON.stringify(worker.capabilities) !== JSON.stringify(identity.capabilities) ||
      worker.lease_writes_enabled !== false) throw Error("MUSE_WORKER_STATUS_INVALID");
  if ((await rpc("tools/list", {}, false)).status !== 401) throw Error("MUSE_UNAUTHENTICATED_ACCEPTED");
  return {worker_id:identity.worker_id, tools:names, lease_writes_enabled:false};
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (args.length) throw Error("MUSE_ARGUMENTS_INVALID");
  if (mode === "serve") {
    // Existing Coordinator startup and Admin API are the sole authority.
    if (Object.keys(process.env).some(k => k.startsWith("COORDINATOR_FIREBASE_") ||
        k === "WORKFLOW_COORDINATOR_MIGRATION_TOKEN")) throw Error("MUSE_PRODUCTION_ENV_FORBIDDEN");
    process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN = readPrivate(adminPath);
    await import("/app/dist/coordinator/main.js");
  } else if (mode === "enroll") {
    const body = await enroll({base:"http://127.0.0.1:8090/",admin:readPrivate(adminPath)});
    // Sole private delivery pipe: the owner script redirects this to a 0600
    // temporary file, never to a terminal or application log.
    process.stdout.write(body.token + "\n");
  } else if (mode === "verify" || mode === "verify-public") {
    const result = await verifyGateway({
      base:mode === "verify" ? "http://127.0.0.1:18091/" : "https://" + publicHost + "/",
      key:readPrivate(connectorPath),
    });
    console.log(JSON.stringify({status:"PASS",...result}));
  } else throw Error("MUSE_MODE_INVALID");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); }
  catch { console.error("MUSE_OWNER_OPERATION_FAILED"); process.exitCode = 1; }
}
