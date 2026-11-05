import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import vm from "node:vm";
import { traceKotlinAuth } from "./kotlin-analyzer.js";
import { discoverKotlinApis } from "./kotlin-analyzer.js";
import { getDataDirectory } from "../storage.js";
import { getApprovedProject } from "../workspace/registry.js";
import { getProjectSourceIdentity } from "../workspace/source-identity.js";

export type PostmanDraft = {
  draft_id: string;
  project_id: string;
  created_at: string;
  source_identity: Awaited<ReturnType<typeof getProjectSourceIdentity>>;
  target: { workspace_id: string | null; collection_id: string | null; status: "unselected" | "selected" };
  collection: Record<string, unknown>;
  collection_sha256: string;
  scripts: Array<{ endpoint_id: string; listen: string; sha256: string; source_refs: unknown[] }>;
  unresolved: string[];
  risks: string[];
};

const COLLECTION_SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const DRAFT_ID = /^pd_[a-f0-9]{24}$/;

function draftDirectory(): string {
  return resolve(getDataDirectory(), "postman-drafts");
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${sortedJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function scriptForLogin(): string[] {
  return [
    "// CodePilot managed: capture the confirmed Login response token locally.",
    "// Keep this request in a local Postman environment with a sensitive access_token variable.",
    "pm.test('Login succeeded', function () { pm.response.to.have.status(200); });",
    "const responseBody = pm.response.json();",
    "if (!responseBody || typeof responseBody.access_token !== 'string' || responseBody.access_token.length === 0) {",
    "  throw new Error('Login response did not contain access_token');",
    "}",
    "pm.environment.set('access_token', responseBody.access_token);",
  ];
}

function pathForPostman(path: string | null): string {
  if (!path) return "{{unresolved_path}}";
  return path.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "{{$1}}");
}

function endpointItem(endpoint: {
  endpoint_id: string; service: string; function: string; method: string; normalized_path: string | null;
  request_type: string | null; response_type: string | null; headers: Array<{ name: string; source: string; dynamic: boolean; evidence: unknown }>;
  source_refs: unknown[];
}, auth: Awaited<ReturnType<typeof traceKotlinAuth>>) {
  const headerRows = new Map<string, { key: string; value: string; disabled?: boolean; description?: string }>();
  const unresolved: string[] = [];
  for (const header of auth.headers) {
    const key = header.name.toLowerCase();
    if (["x-request-id", "traceparent"].includes(key)) {
      const variable = key.replace(/[^a-z0-9]+/g, "_");
      headerRows.set(key, { key: header.name, value: `{{${variable}}}`, description: `Source: ${header.origin}. Generation logic was not proven; supply a value before sending.` });
      unresolved.push(`Header ${header.name}: source is known, but generation logic is not proven; provide ${variable}.`);
    } else if (key === "authorization") {
      headerRows.set(key, { key: header.name, value: "Bearer {{access_token}}", disabled: true, description: `Candidate only: ${header.origin}; enable after confirming the same TokenStore instance is used by Login and this client.` });
      unresolved.push("Authorization: TokenStore identity across Login and this client is not proven; the candidate header is disabled.");
    } else if (header.origin.includes("SigningInterceptor") || key.includes("signature")) {
      headerRows.set(key, { key: header.name, value: `{{${key.replace(/[^a-z0-9]+/g, "_")}}}`, disabled: true, description: "Blocked: source uses nonportable signing or device-backed key material." });
      unresolved.push(`Header ${header.name}: source depends on signing that is not safe to port to Postman.`);
    }
  }
  const basePath = pathForPostman(endpoint.normalized_path);
  const request = {
    method: endpoint.method,
    header: [...headerRows.values()],
    url: { raw: `{{base_url}}${basePath.startsWith("/") ? "" : "/"}${basePath}`, host: ["{{base_url}}"], path: basePath.split("/").filter(Boolean) },
    description: `CodePilot source evidence: ${endpoint.source_refs.map((ref) => JSON.stringify(ref)).join("; ")}`,
  };
  const scripts: Array<{ listen: string; script: { type: "text/javascript"; exec: string[] } }> = [];
  const endpointScripts: PostmanDraft["scripts"] = [];
  if (/login|sign.?in/i.test(endpoint.function) && auth.login_token_lifecycle.state === "response_to_token_store_confirmed") {
    const exec = scriptForLogin();
    scripts.push({ listen: "test", script: { type: "text/javascript", exec } });
    endpointScripts.push({ endpoint_id: endpoint.endpoint_id, listen: "test", sha256: sha256(exec.join("\n")), source_refs: [auth.login_token_lifecycle.response, auth.login_token_lifecycle.store_write] });
  }
  if (endpoint.request_type) unresolved.push(`Request DTO ${endpoint.request_type} is identified, but its serializer field schema is not verified; no body was invented.`);
  else unresolved.push("Request body schema is unavailable; no body was invented.");
  if (!endpoint.normalized_path) unresolved.push("The endpoint path is dynamic; no URL was invented.");
  if (auth.signing.status === "blocked_nonportable_crypto") unresolved.push("The source uses nonportable signing; no equivalent Postman script was generated.");
  const item: Record<string, unknown> = { name: `${endpoint.service} ${endpoint.function}`, request };
  if (scripts.length) item.event = scripts;
  return { item, scripts: endpointScripts, unresolved };
}

export async function createPostmanDraft(input: {
  projectId: string;
  endpointIds: string[];
  workspaceId?: string;
  collectionId?: string;
}): Promise<PostmanDraft> {
  const project = await getApprovedProject(input.projectId);
  if (input.endpointIds.length < 1 || input.endpointIds.length > 20) throw new Error("POSTMAN_DRAFT_ENDPOINT_LIMIT");
  const discovery = await discoverKotlinApis(input.projectId);
  const endpoints = discovery.candidates.filter((endpoint) => input.endpointIds.includes(endpoint.endpoint_id));
  if (endpoints.length !== new Set(input.endpointIds).size) throw new Error("API_ENDPOINT_NOT_FOUND");
  const items = [] as Array<Record<string, unknown>>;
  const scripts: PostmanDraft["scripts"] = [];
  const unresolved: string[] = [];
  const risks = ["Local draft only; no Postman remote resource was read or changed.", "base_url and unresolved header inputs have no guessed values."];
  for (const endpoint of endpoints) {
    const auth = await traceKotlinAuth(input.projectId, endpoint.endpoint_id);
    const result = endpointItem(endpoint, auth);
    items.push(result.item);
    scripts.push(...result.scripts);
    unresolved.push(...result.unresolved.map((message) => `${endpoint.service}.${endpoint.function}: ${message}`));
  }
  if (scripts.length) risks.push("Login token capture writes to the active Postman environment; use a local environment with a sensitive access_token variable and keep it unsynced.");
  const draftId = `pd_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
  const collection = {
    info: { name: `${project.root_name} API Draft`, schema: COLLECTION_SCHEMA },
    item: items,
    variable: [{ key: "base_url", value: "", type: "default" }, { key: "access_token", value: "", type: "secret" }, { key: "x_request_id", value: "", type: "default" }, { key: "traceparent", value: "", type: "default" }],
  };
  const draft: PostmanDraft = {
    draft_id: draftId,
    project_id: input.projectId,
    created_at: new Date().toISOString(),
    source_identity: await getProjectSourceIdentity(input.projectId),
    target: {
      workspace_id: input.workspaceId ?? null,
      collection_id: input.collectionId ?? null,
      status: input.workspaceId && input.collectionId ? "selected" : "unselected",
    },
    collection,
    collection_sha256: sha256(sortedJson(collection)),
    scripts,
    unresolved: [...new Set(unresolved)],
    risks,
  };
  const directory = draftDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = resolve(directory, `${draftId}.json`);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(draft, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  try { await rename(temporary, target); }
  catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return draft;
}

export async function readPostmanDraft(draftId: string): Promise<PostmanDraft> {
  if (!DRAFT_ID.test(draftId)) throw new Error("POSTMAN_DRAFT_NOT_FOUND");
  const path = resolve(draftDirectory(), `${draftId}.json`);
  try { return JSON.parse(await readFile(path, "utf8")) as PostmanDraft; }
  catch { throw new Error("POSTMAN_DRAFT_NOT_FOUND"); }
}

export async function verifyPostmanDraftStatic(draftId: string) {
  const draft = await readPostmanDraft(draftId);
  const collection = draft.collection as { info?: { schema?: string }; item?: Array<{ name?: string; request?: { method?: string; url?: { raw?: string } }; event?: Array<{ listen?: string; script?: { exec?: string[] } }> }> };
  const errors: string[] = [];
  if (collection.info?.schema !== COLLECTION_SCHEMA) errors.push("COLLECTION_SCHEMA_UNSUPPORTED");
  if (!Array.isArray(collection.item) || collection.item.length === 0) errors.push("COLLECTION_ITEMS_MISSING");
  const checkedScripts: Array<{ endpoint: string; listen: string; sha256: string }> = [];
  for (const item of collection.item ?? []) {
    if (!item.request?.method || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(item.request.method)) errors.push(`INVALID_METHOD:${item.name ?? "unknown"}`);
    if (!item.request?.url?.raw || !item.request.url.raw.startsWith("{{base_url}}/")) errors.push(`INVALID_OR_UNSCOPED_URL:${item.name ?? "unknown"}`);
    for (const event of item.event ?? []) {
      const code = (event.script?.exec ?? []).join("\n");
      try { new vm.Script(code, { filename: `${item.name ?? "request"}.${event.listen ?? "script"}.js` }); }
      catch { errors.push(`SCRIPT_SYNTAX_ERROR:${item.name ?? "unknown"}`); }
      if (/\b(?:eval|new Function)\b|pm\.sendRequest|console\.log\s*\([^)]*(?:token|secret|authorization)/i.test(code)) errors.push(`SCRIPT_POLICY_VIOLATION:${item.name ?? "unknown"}`);
      checkedScripts.push({ endpoint: item.name ?? "unknown", listen: event.listen ?? "unknown", sha256: sha256(code) });
    }
  }
  return {
    draft_id: draftId,
    mode: "static" as const,
    status: errors.length ? "failed" as const : "passed" as const,
    errors,
    unresolved: draft.unresolved,
    scripts: checkedScripts,
    collection_sha256: draft.collection_sha256,
    network_requests_sent: 0,
  };
}
