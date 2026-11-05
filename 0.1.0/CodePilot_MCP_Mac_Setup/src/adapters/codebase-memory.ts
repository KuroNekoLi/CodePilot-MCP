import { resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { getApprovedProject } from "../workspace/registry.js";
import { ScopedMcpAdapter } from "./scoped-mcp.js";
import { getDataDirectory } from "../storage.js";
import { getGraphIndexState, saveGraphIndexState } from "../memory/tasks.js";
import { getProjectSourceIdentity } from "../workspace/source-identity.js";

export const CODEBASE_MEMORY_READ_TOOLS = [
  "index_status",
  "check_index_coverage",
  "search_graph",
  "trace_path",
  "detect_changes",
  "get_code_snippet",
  "get_graph_schema",
  "get_architecture",
] as const;

function resultData(result: { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> }): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (!text) return result.content;
  try { return JSON.parse(text) as unknown; }
  catch { return result.content; }
}

function configuredArgs(): string[] {
  const raw = process.env.CODEPILOT_GRAPH_ARGS_JSON ?? "[]";
  const args = JSON.parse(raw) as unknown;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) throw new Error("CODEGRAPH_CONFIG_INVALID");
  return args as string[];
}

export async function connectCodebaseMemory(projectId: string): Promise<ScopedMcpAdapter> {
  const command = process.env.CODEPILOT_GRAPH_COMMAND;
  if (!command) throw new Error("CODEGRAPH_NOT_CONFIGURED");
  const cache = resolve(getDataDirectory(), "codegraph-cache");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const args = configuredArgs();
  const runtimeEnv: Record<string, string> = {
    CBM_CACHE_DIR: cache,
    CBM_DIAGNOSTICS: "false",
    ...(process.env.CODEPILOT_GRAPH_WORKERS ? { CBM_WORKERS: process.env.CODEPILOT_GRAPH_WORKERS } : {}),
    ...(process.env.CODEPILOT_GRAPH_MEMORY_MB ? { CBM_MEM_BUDGET_MB: process.env.CODEPILOT_GRAPH_MEMORY_MB } : {}),
  };
  if (process.env.CODEPILOT_GRAPH_SKIP_SETTINGS_INIT !== "1") {
    const initialized = spawnSync(command, [...args, "config", "list"], {
      env: { ...process.env, ...runtimeEnv },
      windowsHide: true,
      stdio: "ignore",
      timeout: 20_000,
    });
    if (initialized.error || initialized.status !== 0) throw new Error("CODEGRAPH_SETTINGS_INIT_FAILED");
  }
  return ScopedMcpAdapter.connect(projectId, command, args, [...CODEBASE_MEMORY_READ_TOOLS], runtimeEnv);
}

export async function indexApprovedProject(adapter: ScopedMcpAdapter, projectId: string): Promise<unknown> {
  const project = await getApprovedProject(projectId);
  const indexedSource = await getProjectSourceIdentity(projectId);
  const result = await adapter.callApprovedIndexer({
    repo_path: project.canonical_root,
    name: project.project_id,
    mode: "moderate",
    persistence: false,
    async: false,
  });
  const data = resultData(result) as { status?: string; reason?: string; error?: unknown } | undefined;
  if (result.isError || data?.status === "error" || data?.error) {
    throw new Error(`CODEGRAPH_INDEX_FAILED:${data?.reason ?? "UPSTREAM_ERROR"}`);
  }
  if (indexedSource) saveGraphIndexState({
    projectId,
    root: project.canonical_root,
    branch: indexedSource.branch,
    head: indexedSource.head,
    workingTreeSha256: indexedSource.working_tree_sha256,
  });
  return result.structuredContent ?? result.content;
}

async function graphFreshness(projectId: string) {
  const project = await getApprovedProject(projectId);
  const indexed = getGraphIndexState(projectId, project.canonical_root);
  if (!indexed) return { state: "never_indexed" as const, changed_fields: [] as string[] };
  const current = await getProjectSourceIdentity(projectId);
  if (!current) return { state: "unknown" as const, indexed_at: indexed.indexed_at, changed_fields: [] as string[] };
  const changedFields = [
    ...(indexed.branch !== current.branch ? ["branch"] : []),
    ...(indexed.head !== current.head ? ["commit"] : []),
    ...(indexed.working_tree_sha256 !== current.working_tree_sha256 ? ["working_tree"] : []),
  ];
  return { state: changedFields.length ? "stale" as const : "current" as const, indexed_at: indexed.indexed_at, changed_fields: changedFields };
}

export async function queryProjectGraph(adapter: ScopedMcpAdapter, projectId: string, query: string): Promise<unknown> {
  const result = await adapter.callReadTool("search_graph", {
    project: projectId,
    query,
    limit: 50,
    max_output_tokens: 6000,
    format: "json",
  });
  return { results: result.structuredContent ?? result.content, freshness: await graphFreshness(projectId) };
}

export async function readProjectArchitecture(adapter: ScopedMcpAdapter, projectId: string): Promise<unknown> {
  const result = await adapter.callReadTool("get_architecture", {
    project: projectId,
    aspects: ["overview", "routes", "hotspots"],
    format: "json",
  });
  return { architecture: result.structuredContent ?? result.content, freshness: await graphFreshness(projectId) };
}

export async function readProjectGraphStatus(adapter: ScopedMcpAdapter, projectId: string): Promise<unknown> {
  const result = await adapter.callReadTool("index_status", {
    project: projectId,
    verbose: true,
    diagnostics: "full",
    format: "json",
  });
  return { upstream: result.structuredContent ?? result.content, freshness: await graphFreshness(projectId) };
}

export async function traceProjectGraph(adapter: ScopedMcpAdapter, projectId: string, functionName: string): Promise<unknown> {
  const result = await adapter.callReadTool("trace_path", {
    project: projectId,
    function_name: functionName,
    direction: "both",
    depth: 3,
    limit: 50,
    max_output_tokens: 6000,
    format: "json",
  });
  return { trace: result.structuredContent ?? result.content, freshness: await graphFreshness(projectId) };
}

export async function traceProjectApiEndpoint(adapter: ScopedMcpAdapter, projectId: string, service: string, functionName: string): Promise<unknown> {
  const search = await adapter.callReadTool("search_graph", {
    project: projectId,
    name_pattern: functionName,
    file_pattern: `**/${service}.kt`,
    label: "Function",
    limit: 50,
    max_output_tokens: 6000,
    format: "json",
  });
  const data = resultData(search) as { cols?: string[]; rows?: unknown[][]; groups?: Array<{ qn_prefix?: string; file?: string; rows?: unknown[][] }> } | undefined;
  const qnIndex = data?.cols?.indexOf("qn") ?? -1;
  const fileIndex = data?.cols?.indexOf("file") ?? -1;
  const flat = [
    ...(data?.rows ?? []).map((row) => ({ qn: qnIndex >= 0 ? row[qnIndex] : undefined, path: fileIndex >= 0 ? row[fileIndex] : undefined })),
    ...(data?.groups ?? []).flatMap((group) => (group.rows ?? []).map((row) => ({
      qn: `${group.qn_prefix ?? ""}.${String(row[0] ?? "")}`,
      path: group.file ?? null,
    }))),
  ];
  const row = flat.find((candidate) => typeof candidate.qn === "string" && String(candidate.qn).endsWith(`.${service}.${functionName}`));
  if (!row) throw new Error("API_GRAPH_SYMBOL_NOT_FOUND");
  const trace = await traceProjectGraph(adapter, projectId, String(row.qn));
  return {
    symbol: { qn: row.qn, path: row.path ?? null },
    trace,
  };
}
