import {centralTrust} from "../trust/manager.js";
import { unwrapPostman } from "./postman-shapes.js";
import { ScopedMcpAdapter } from "./scoped-mcp.js";
import { scrub } from "../memory/tasks.js";

const READ_TOOLS = new Set(["getWorkspaces", "getWorkspace", "getCollections", "getCollection", "getCollectionFolder", "getCollectionRequest", "getEnvironments", "getEnvironment"]);
const MUTATION_PREFIX = /^(put|post|create|update|delete|remove|add|fork|merge|publish|archive|restore|run|send|invite|approve|deny|revoke|move|copy|push|pull|start|stop|activate|deactivate|rotate|generate|import|export|share|unshare|grant|request|sync|set|cancel|trigger|execute|edit|patch)/i;

function configuredArgs(): string[] {
  let value: unknown;
  try { value = JSON.parse(process.env.CODEPILOT_POSTMAN_ARGS_JSON ?? "[]"); } catch { throw new Error("POSTMAN_CONFIG_INVALID"); }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error("POSTMAN_CONFIG_INVALID");
  return value as string[];
}

function sensitiveKey(key: string): boolean {
  return /authorization|proxy.?authorization|cookie|set.?cookie|password|secret|api.?key|access.?token|refresh.?token|client.?secret|private.?key/i.test(key);
}

export function sanitizePostmanData(value: unknown, key = "", sibling: Record<string, unknown> = {}): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizePostmanData(item, key));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const variableName = typeof record.key === "string" ? record.key : "";
    const isSecretVariable = typeof record.value === "string" && typeof record.key === "string" || record.type === "secret" || sensitiveKey(variableName);
    return Object.fromEntries(Object.entries(record).map(([childKey, child]) => {
      if (["body", "response", "examples"].includes(childKey.toLowerCase()) && child !== null && child !== undefined) {
        return [childKey, { content_redacted: true }];
      }
      if (childKey === "exec" && (typeof child === "string" || Array.isArray(child))) {
        return [childKey, { content_redacted: true }];
      }
      const hide = sensitiveKey(childKey) || (childKey === "value" && (isSecretVariable || sensitiveKey(String(record.key ?? ""))));
      return [childKey, hide && child !== undefined && child !== null && child !== "" ? "[REDACTED]" : sanitizePostmanData(child, childKey, record)];
    }));
  }
  if (typeof value === "string") return scrub(value).replace(/\bPMAK-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_POSTMAN_API_KEY]");
  return value;
}

export class PostmanReadAdapter {
  private constructor(private readonly upstream: ScopedMcpAdapter, private readonly names: Set<string>) {}

  static async connect(projectId: string): Promise<PostmanReadAdapter> {
    const command = process.env.CODEPILOT_POSTMAN_COMMAND;
    if (!command) throw new Error("POSTMAN_NOT_CONFIGURED");
    const upstream = await ScopedMcpAdapter.connect(projectId, command, configuredArgs(), ["*"], {
      ...(process.env.POSTMAN_API_KEY ? { POSTMAN_API_KEY: process.env.POSTMAN_API_KEY } : {}),
    });
    return new PostmanReadAdapter(upstream, new Set(upstream.capabilities().map((tool) => tool.name)));
  }

  capabilities() { return [...this.names].map((name) => ({ name, allowed: READ_TOOLS.has(name) || MUTATION_PREFIX.test(name), access: READ_TOOLS.has(name) ? "read_only" : MUTATION_PREFIX.test(name) ? "write_requires_approval" : "blocked" })); }

  canWrite(name: string): boolean { return this.names.has(name) && (centralTrust.state().mode==='full'||MUTATION_PREFIX.test(name) && !READ_TOOLS.has(name)); }

  async write(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.canWrite(name)) throw new Error("POSTMAN_WRITE_TOOL_NOT_ALLOWED");
    const result = await this.upstream.callTool(name, args);
    if (result.isError) throw new Error("POSTMAN_UPSTREAM_ERROR");
    if (result.structuredContent !== undefined) return sanitizePostmanData(result.structuredContent);
    return result.content.map((item) => {
      if (item.type !== "text") return { type: item.type, content_redacted: true };
      try { return { type: "text", data: sanitizePostmanData(JSON.parse(item.text)) }; }
      catch { return { type: "text", data: sanitizePostmanData(item.text) }; }
    });
  }

  async accountScope():Promise<string|undefined>{
    if(!this.names.has("getAuthenticatedUser"))return undefined;
    try{const result=await this.upstream.callReadTool("getAuthenticatedUser",{});if(result.isError)return undefined;const raw=result.structuredContent??JSON.parse(result.content.find(item=>item.type==="text")?.text??"null");if(!raw||typeof raw!=="object")return undefined;const data=unwrapPostman(raw as Record<string,unknown>);const user=(data.user??data) as Record<string,unknown>;const id=user.id;return typeof id==="number"||typeof id==="string"&&/^\d+$/.test(id)?String(id):undefined;}catch{return undefined;}
  }

  async getRequestRaw(collectionId: string, requestId: string, collectionUid?: string): Promise<Record<string, unknown>> {
    const direct = this.names.has("getCollectionRequest");
    if (!direct && !this.names.has("getCollection")) throw new Error("POSTMAN_CAPABILITY_UNAVAILABLE");
    if (!direct && !collectionUid) throw new Error("POSTMAN_COLLECTION_UID_REQUIRED");
    const result = await this.upstream.callTool(direct ? "getCollectionRequest" : "getCollection", direct ? { collectionId, requestId } : { collectionId: collectionUid, model: "full" });
    if (result.isError) throw new Error("POSTMAN_UPSTREAM_ERROR");
    const raw = result.structuredContent ?? JSON.parse(result.content.find((item) => item.type === "text")?.text ?? "null");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("POSTMAN_RESPONSE_INVALID");
    if (direct) return unwrapPostman(raw as Record<string, unknown>);
    const unwrapped = unwrapPostman(raw as Record<string, unknown>);
    const collection = unwrapped.collection ?? unwrapped;
    const items = collection && typeof collection === "object" ? (collection as Record<string, unknown>).item : undefined;
    const findItem = (nodes: unknown): Record<string, unknown> | undefined => {
      if (!Array.isArray(nodes)) return undefined;
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const item = node as Record<string, unknown>;
        if (item.id === requestId || item.id === requestId.replace(/^\d+-/, "")) return item;
        const nested = findItem(item.item);
        if (nested) return nested;
      }
      return undefined;
    };
    const item = findItem(items);
    if (!item) throw new Error("POSTMAN_REQUEST_NOT_FOUND");
    return item;
  }

  async getCollectionRaw(collectionId: string): Promise<Record<string, unknown>> {
    const result = await this.upstream.callReadTool("getCollection", { collectionId, model: "full" });
    if (result.isError) throw new Error("POSTMAN_UPSTREAM_ERROR");
    const raw = result.structuredContent ?? JSON.parse(result.content.find(item => item.type === "text")?.text ?? "null");
    if (!raw || typeof raw !== "object") throw new Error("POSTMAN_RESPONSE_INVALID");
    return unwrapPostman(raw as Record<string, unknown>);
  }

  async getCollection(collectionId: string): Promise<unknown> {
    if (!this.names.has("getCollection")) throw new Error("POSTMAN_CAPABILITY_UNAVAILABLE");
    const schema = this.upstream.inputSchema("getCollection") as { properties?: Record<string, { enum?: unknown[] }> } | undefined;
    const properties = schema?.properties ?? {};
    const idField = ["collectionId", "collection_id"].find((field) => field in properties);
    if (!idField) throw new Error("POSTMAN_CAPABILITY_UNSUPPORTED_SCHEMA");
    const modelField = "model" in properties && (properties.model?.enum?.includes("full") ?? true) ? { model: "full" } : {};
    const result = await this.upstream.callReadTool("getCollection", { [idField]: collectionId, ...modelField });
    const sanitized = result.structuredContent !== undefined
      ? sanitizePostmanData(result.structuredContent)
      : result.content.map((item) => {
        if (item.type !== "text") return { type: item.type, content_redacted: true };
        try { return { type: "text", data: sanitizePostmanData(JSON.parse(item.text) as unknown) }; }
        catch { return { type: "text", content_redacted: true }; }
      });
    if (JSON.stringify(sanitized).length > 1_000_000) throw new Error("POSTMAN_RESPONSE_TOO_LARGE");
    return sanitized;
  }

  async close(): Promise<void> { await this.upstream.close(); }
}
