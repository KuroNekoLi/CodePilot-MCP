import {currentTrustSignal} from "../trust/manager.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { getApprovedProject } from "../workspace/registry.js";

const PATH_ARGUMENT = /(?:path|file|root|repo|project)/i;

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function validatePathValue(root: string, value: string): Promise<void> {
  if (isAbsolute(value)) {
    let canonical: string;
    try { canonical = await realpath(value); } catch { throw new Error("ADAPTER_SCOPE_DENIED"); }
    if (!insideRoot(root, canonical)) throw new Error("ADAPTER_SCOPE_DENIED");
    return;
  }
  const lexical = resolve(root, value);
  if (!insideRoot(root, lexical)) throw new Error("ADAPTER_SCOPE_DENIED");
  try {
    const canonical = await realpath(lexical);
    if (!insideRoot(root, canonical)) throw new Error("ADAPTER_SCOPE_DENIED");
  } catch (error) {
    if (error instanceof Error && error.message === "ADAPTER_SCOPE_DENIED") throw error;
    // Nonexistent optional path values are still confined lexically under the approved root.
  }
}

async function checkPathArguments(root: string, value: unknown, key = ""): Promise<void> {
  if (typeof value === "string" && PATH_ARGUMENT.test(key)) {
    await validatePathValue(root, value);
  } else if (Array.isArray(value)) {
    for (const item of value) await checkPathArguments(root, item, key);
  } else if (value && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) await checkPathArguments(root, child, childKey);
  }
}

async function checkPathOutputs(root: string, value: unknown, key = ""): Promise<void> {
  if (typeof value === "string" && PATH_ARGUMENT.test(key)) {
    await validatePathValue(root, value);
  } else if (Array.isArray(value)) {
    for (const item of value) await checkPathOutputs(root, item, key);
  } else if (value && typeof value === "object") {
    for (const [childKey, child] of Object.entries(value)) await checkPathOutputs(root, child, childKey);
  }
}

export class ScopedMcpAdapter {
  private constructor(
    private readonly projectId: string,
    private readonly root: string,
    private readonly client: Client,
    private readonly transport: StdioClientTransport,
    private readonly tools: Tool[],
    private readonly allowedTools: Set<string>,
  ) {}

  static async connect(projectId: string, command: string, args: string[], allowedTools: string[], extraEnv: Record<string, string> = {}, connectTimeout = 60_000): Promise<ScopedMcpAdapter> {
    if (!command || args.some((arg) => typeof arg !== "string")) throw new Error("ADAPTER_CONFIG_INVALID");
    const project = await getApprovedProject(projectId);
    const env = { ...getDefaultEnvironment(), ...extraEnv };
    const transport = new StdioClientTransport({ command, args, cwd: project.canonical_root, env, stderr: "pipe" });
    const client = new Client({ name: "codepilot-adapter", version: "0.1.0" });
    try {
      await client.connect(transport, { timeout: connectTimeout,...(currentTrustSignal()?{signal:currentTrustSignal()!}:{}) });
      const { tools } = await client.listTools();
      return new ScopedMcpAdapter(projectId, project.canonical_root, client, transport, tools, new Set(allowedTools));
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  capabilities(): Array<{ name: string; description?: string }> {
    return this.tools.map(({ name, description }) => description ? { name, description } : { name });
  }

  hasTool(name: string): boolean {
    return (this.allowedTools.has("*") || this.allowedTools.has(name)) && this.tools.some((tool) => tool.name === name);
  }

  inputSchema(name: string): Tool["inputSchema"] | undefined {
    if (!this.hasTool(name)) throw new Error("UNSUPPORTED_CAPABILITY");
    return this.tools.find((tool) => tool.name === name)?.inputSchema;
  }

  async callReadTool(name: string, args: Record<string, unknown>, options?: { timeout: number }): Promise<CallToolResult> {
    if (!this.hasTool(name)) throw new Error("UNSUPPORTED_CAPABILITY");
    const refreshedProject = await getApprovedProject(this.projectId);
    if (refreshedProject.canonical_root !== this.root) throw new Error("PROJECT_ROOT_MISMATCH");
    await checkPathArguments(this.root, args);
    const result = await this.client.callTool({ name, arguments: args }, {...options,...(currentTrustSignal()?{signal:currentTrustSignal()!}:{})});
    await checkPathOutputs(this.root, result);
    return result;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    if (!this.hasTool(name)) throw new Error("UNSUPPORTED_CAPABILITY");
    const refreshedProject = await getApprovedProject(this.projectId);
    if (refreshedProject.canonical_root !== this.root) throw new Error("PROJECT_ROOT_MISMATCH");
    const result = await this.client.callTool({ name, arguments: args },{...(currentTrustSignal()?{signal:currentTrustSignal()!}:{})});
    return result;
  }

  async callApprovedIndexer(args: Record<string, unknown>): Promise<CallToolResult> {
    const refreshedProject = await getApprovedProject(this.projectId);
    if (refreshedProject.canonical_root !== this.root) throw new Error("PROJECT_ROOT_MISMATCH");
    const tool = this.tools.find((candidate) => candidate.name === "index_repository");
    if (!tool) throw new Error("UNSUPPORTED_CAPABILITY");
    if (args.repo_path !== this.root || args.persistence !== false) throw new Error("ADAPTER_SCOPE_DENIED");
    await checkPathArguments(this.root, args);
    const result = await this.client.callTool({ name: "index_repository", arguments: args }, { timeout: 600_000,...(currentTrustSignal()?{signal:currentTrustSignal()!}:{}) });
    await checkPathOutputs(this.root, result);
    return result;
  }

  async validateReturnedPaths(value: unknown): Promise<void> {
    const refreshedProject = await getApprovedProject(this.projectId);
    if (refreshedProject.canonical_root !== this.root) throw new Error("PROJECT_ROOT_MISMATCH");
    await checkPathOutputs(this.root, value);
  }

  async close(): Promise<void> {
    await this.client.close();
    await this.transport.close();
  }
}
