import {scopedRunAllowed} from "./run-permissions.js";
import { Client, type Tool } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { getApprovedProject } from "../workspace/registry.js";

const READ_ONLY_TOOLS = new Set(["analyze_calls", "get_file_problems", "get_project_modules", "get_symbol_info", "lint_files", "search_symbol", "search_text", "get_run_configurations", "get_project_dependencies", "get_repositories", "get_all_open_file_paths", "find_files_by_name_keyword", "get_file_text_by_path", "search_in_files_by_regex"]);
const EXECUTION_TOOLS = new Set(["build_project", "execute_run_configuration"]);

function localEndpoint(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("JETBRAINS_URL_INVALID"); }
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) throw new Error("JETBRAINS_ENDPOINT_NOT_LOCAL");
  return url;
}

export function isPathWithinJetBrainsProject(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function validatePaths(root: string, value: unknown, key = ""): Promise<void> {
  if (typeof value === "string" && /(?:path|file|root|project|directory)/i.test(key)) {
    const absolute = resolve(root, value);
    if (!isPathWithinJetBrainsProject(root, absolute)) throw new Error("IDE_PROJECT_MISMATCH");
    try { if (!isPathWithinJetBrainsProject(root, await realpath(absolute))) throw new Error("IDE_PROJECT_MISMATCH"); }
    catch (error) { if (error instanceof Error && error.message === "IDE_PROJECT_MISMATCH") throw error; }
  } else if (Array.isArray(value)) {
    for (const item of value) await validatePaths(root, item, key);
  } else if (value && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) await validatePaths(root, child, childKey);
  }
}

export class JetBrainsReadAdapter {
  private constructor(private readonly projectId: string, private readonly root: string, private readonly client: Client, private readonly transport: StreamableHTTPClientTransport, private readonly tools: Tool[]) {}

  static async connect(projectId: string): Promise<JetBrainsReadAdapter> {
    const endpoint = process.env.CODEPILOT_JETBRAINS_URL;
    if (!endpoint) throw new Error("JETBRAINS_NOT_CONFIGURED");
    const url = localEndpoint(endpoint);
    const project = await getApprovedProject(projectId);
    const transport = new StreamableHTTPClientTransport(url);
    const client = new Client({ name: "codepilot-jetbrains-adapter", version: "0.1.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      return new JetBrainsReadAdapter(projectId, project.canonical_root, client, transport, tools);
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  capabilities() {
    return this.tools.map((tool) => ({ name: tool.name, allowed: READ_ONLY_TOOLS.has(tool.name) || EXECUTION_TOOLS.has(tool.name), access: EXECUTION_TOOLS.has(tool.name) ? "read_write" : "read_only", description: tool.description }));
  }

  async search(query: string, limit: number): Promise<unknown> {
    return this.callRead("search_symbol", { q: query, limit });
  }

  async analyzeCalls(symbolFqn: string, direction: "INCOMING_CALLS" | "OUTGOING_CALLS"): Promise<unknown> {
    return this.callRead("analyze_calls", { symbolFqn, analysisKind: direction, depth: 3, maxNodes: 200 });
  }

  async diagnostics(relativePath: string): Promise<unknown> {
    return this.callRead("get_file_problems", { filePath: relativePath, errorsOnly: false });
  }

  async callRead(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!READ_ONLY_TOOLS.has(name)) throw new Error("JETBRAINS_TOOL_NOT_ALLOWED");
    return this.callScoped(name, args);
  }

  async callExecution(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!EXECUTION_TOOLS.has(name)) throw new Error("JETBRAINS_TOOL_NOT_ALLOWED");
    const {requireProjectWriteAccess,requireProjectTrustedMode}=await import('../workspace/registry.js');
    await requireProjectWriteAccess(this.projectId);
    if(name==='execute_run_configuration'&&scopedRunAllowed(this.projectId,String(args.configurationName))){
      // Explicit project+configuration grants do not imply broad trusted-workspace access.
    }else{
      await requireProjectTrustedMode(this.projectId);
      if(name==='execute_run_configuration'){
        const allowed=new Set((process.env.CODEPILOT_JETBRAINS_ALLOWED_RUN_CONFIGS??'').split(',').map(s=>s.trim()).filter(Boolean));
        if(!allowed.has(String(args.configurationName)))throw new Error('JETBRAINS_RUN_CONFIGURATION_NOT_AUTHORIZED');
      }
    }
    return this.callScoped(name, args);
  }

  private async callScoped(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.tools.find((item) => item.name === name);
    if (!tool) throw new Error("JETBRAINS_CAPABILITY_UNAVAILABLE");
    const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
    if (!schema?.properties || !("projectPath" in schema.properties)) throw new Error("JETBRAINS_PROJECT_SCOPE_UNSUPPORTED");
    const project = await getApprovedProject(this.projectId);
    if (project.canonical_root !== this.root) throw new Error("PROJECT_ROOT_MISMATCH");
    for (const [key, value] of Object.entries(args)) {
      if (!(key in schema.properties)) throw new Error("JETBRAINS_PARAMETER_UNSUPPORTED");
      if (/(?:path|file|directory)/i.test(key) && typeof value === "string") await validatePaths(this.root, value, key);
      if (key === "filesToRebuild" && Array.isArray(value)) await validatePaths(this.root, value, "filePath");
    }
    for (const key of schema.required ?? []) if (key !== "projectPath" && !(key in args)) throw new Error("JETBRAINS_PARAMETER_REQUIRED");
    const result = await this.client.callTool({ name, arguments: { ...args, projectPath: this.root } }, EXECUTION_TOOLS.has(name)?{timeout:Math.max(60000,Number(args.timeout??30000)+15000)}:undefined);
    if (result.isError) throw new Error("JETBRAINS_UPSTREAM_ERROR");
    let data = result.structuredContent ?? result.content;
    if (name === "get_all_open_file_paths" && data && typeof data === "object" && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      const localFiles: string[] = [];
      if (Array.isArray(record.openFiles)) for (const path of record.openFiles) {
        if (typeof path !== "string" || path.includes("!/") || !isPathWithinJetBrainsProject(this.root, resolve(this.root, path))) continue;
        try { await validatePaths(this.root, path, "filePath"); localFiles.push(path); } catch { /* Exclude external or symlink-escaped editor tabs. */ }
      }
      const active = typeof record.activeFilePath === "string" && localFiles.includes(record.activeFilePath) ? record.activeFilePath : null;
      data = { ...record, activeFilePath: active, openFiles: localFiles };
    }
    // Execution output may include an IDE-owned temporary fullOutputPath; it is never exposed.
    if (!EXECUTION_TOOLS.has(name)) await validatePaths(this.root, data);
    return data;
  }

  async close(): Promise<void> { await this.client.close(); await this.transport.close(); }
}
