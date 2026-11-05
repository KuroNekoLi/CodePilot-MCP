import { unwrapPostman } from "../adapters/postman-shapes.js";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { getApprovedProject } from "../workspace/registry.js";
import { PostmanReadAdapter } from "../adapters/postman.js";

export type Target = { collection_id: string; collection_uid?: string | undefined; request_id: string; yaml_property: string; header: string };
type Config = { version: 1; yaml_source: string; targets: Record<string, Target> };
type Header = { key: string; value: string; description?: string };

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function readScoped(root: string, name: string): Promise<string> {
  if (!name || isAbsolute(name) || name.includes("\0")) throw new Error("POSTMAN_SYNC_SOURCE_INVALID");
  const path = await realpath(resolve(root, name));
  if (!within(root, path)) throw new Error("POSTMAN_SYNC_SOURCE_OUTSIDE_PROJECT");
  return readFile(path, "utf8");
}

function requestObject(raw: Record<string, unknown>): Record<string, unknown> {
  raw = unwrapPostman(raw);
  const request = raw.request && typeof raw.request === "object" && !Array.isArray(raw.request) ? raw.request : raw;
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("POSTMAN_REQUEST_INVALID");
  return request as Record<string, unknown>;
}

function readHeaders(request: Record<string, unknown>): Header[] {
  const headers = request.headerData ?? request.header;
  if (!Array.isArray(headers)) return [];
  return headers.map((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.key !== "string") throw new Error("POSTMAN_HEADERS_INVALID");
    if (Object.keys(entry).some((key) => !["key", "value", "description"].includes(key))) throw new Error("POSTMAN_HEADER_METADATA_UNSUPPORTED");
    return { key: entry.key, value: typeof entry.value === "string" ? entry.value : "", ...(typeof entry.description === "string" ? { description: entry.description } : {}) };
  });
}

function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

export async function preparePostmanHeaderSync(projectId: string, targetName: string, adapter: PostmanReadAdapter, explicitTarget?: Target) {
  const project = await getApprovedProject(projectId);
  let config: Config;
  let target: Target | undefined = explicitTarget;
  if (explicitTarget) {
    const { getProjectWorkflow, GBP_WORKFLOW } = await import("../workflows/gbp.js");
    if (!(await getProjectWorkflow(projectId)).matched) throw new Error("GBP_IDENTITY_NOT_PROVEN");
    config = { version: 1, yaml_source: GBP_WORKFLOW.yaml_source, targets: {} };
  } else {
    const configText = await readScoped(project.canonical_root, "codepilot.postman.json");
    if (configText.length > 64_000) throw new Error("POSTMAN_SYNC_CONFIG_TOO_LARGE");
    config = JSON.parse(configText) as Config;
    if (config.version !== 1 || !config.targets || typeof config.yaml_source !== "string") throw new Error("POSTMAN_SYNC_CONFIG_INVALID");
    target = config.targets[targetName];
  }
  if (!target || ![target.collection_id, target.request_id, target.yaml_property, target.header].every((v) => typeof v === "string" && v.length > 0)) throw new Error("POSTMAN_SYNC_TARGET_INVALID");
  if (!/^[A-Za-z0-9-]+$/.test(target.header) || target.yaml_property.split(".").some((part) => !part)) throw new Error("POSTMAN_SYNC_TARGET_INVALID");
  let document: unknown;
  try { document = YAML.parse(await readScoped(project.canonical_root, config.yaml_source), { uniqueKeys: true }); } catch { throw new Error("POSTMAN_YAML_INVALID_OR_DUPLICATE_KEY"); }
  let value: unknown = document;
  for (const part of target.yaml_property.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, part)) throw new Error("POSTMAN_YAML_PROPERTY_MISSING");
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value !== "string" || !value || value.includes("\n") || value.includes("\r") || value.includes("${")) throw new Error("POSTMAN_YAML_VALUE_INVALID");
  const remote = requestObject(await adapter.getRequestRaw(target.collection_id, target.request_id, target.collection_uid));
  const headers = readHeaders(remote);
  const matches = headers.filter((h) => h.key.toLowerCase() === target.header.toLowerCase());
  if (matches.length > 1) throw new Error("POSTMAN_DUPLICATE_HEADER");
  const changed = matches.length === 0 || matches[0]?.value !== value;
  const nextHeaders = headers.filter((h) => h.key.toLowerCase() !== target.header.toLowerCase());
  nextHeaders.push({ key: target.header, value, ...(matches[0]?.description ? { description: matches[0].description } : {}) });
  const remoteHash = digest(remote);
  return {
    preview: { target: targetName, collection_id: target.collection_id, collection_uid: target.collection_uid, request_id: target.request_id, yaml_source: config.yaml_source, yaml_property: target.yaml_property, header: target.header, changed, remote_hash: remoteHash, value: "[REDACTED]" },
    target, nextHeaders, remoteHash, changed,
  };
}
