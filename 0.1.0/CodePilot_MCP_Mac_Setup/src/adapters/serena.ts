import { getApprovedProject } from "../workspace/registry.js";
import { ScopedMcpAdapter } from "./scoped-mcp.js";

const SERENA_DIRECT_READ_TOOLS = [
  "find_symbol", "find_declaration", "find_implementations", "find_referencing_symbols",
  "get_symbols_overview", "get_diagnostics_for_file",
] as const;
const SERENA_REPL_CONTROL_TOOLS = ["initial_instructions", "activate_project", "serena_repl"] as const;

function configuredArgs(): string[] {
  const raw = process.env.CODEPILOT_SERENA_ARGS_JSON ?? "[]";
  const args = JSON.parse(raw) as unknown;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) throw new Error("SERENA_CONFIG_INVALID");
  return args as string[];
}

function pythonString(value: string): string {
  // JSON string literals are also Python string literals for these scalar values.
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function structuredResult(value: unknown): unknown {
  if (!value || typeof value !== "object" || !("result" in value) || typeof (value as { result?: unknown }).result !== "string") throw new Error("SERENA_RESULT_INVALID");
  try { return JSON.parse((value as { result: string }).result) as unknown; }
  catch { throw new Error("SERENA_RESULT_INVALID"); }
}

export class SerenaReadAdapter {
  private constructor(
    private readonly upstream: ScopedMcpAdapter,
    private readonly mode: "direct" | "repl",
    private readonly session: string | null,
  ) {}

  static async connect(projectId: string, command: string, args: string[]): Promise<SerenaReadAdapter> {
    const upstream = await ScopedMcpAdapter.connect(projectId, command, args, [...SERENA_DIRECT_READ_TOOLS, ...SERENA_REPL_CONTROL_TOOLS], {}, 180_000);
    try {
      if (upstream.hasTool("find_symbol")) return new SerenaReadAdapter(upstream, "direct", null);
      if (!SERENA_REPL_CONTROL_TOOLS.every((tool) => upstream.hasTool(tool))) throw new Error("SERENA_CAPABILITIES_UNSUPPORTED");
      const instructions = await upstream.callReadTool("initial_instructions", {});
      const instructionText = instructions.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
      const session = instructionText.match(/Your Serena session id is `([A-Za-z0-9_-]{4,128})`/)?.[1];
      if (!session) throw new Error("SERENA_SESSION_NOT_FOUND");
      const project = await getApprovedProject(projectId);
      await upstream.callReadTool("activate_project", { project: project.canonical_root, session }, { timeout: 180_000 });
      return new SerenaReadAdapter(upstream, "repl", session);
    } catch (error) {
      await upstream.close();
      throw error;
    }
  }

  async findSymbol(namePath: string, relativePath?: string): Promise<unknown> {
    if (this.mode === "direct") return (await this.upstream.callReadTool("find_symbol", { name_path: namePath, ...(relativePath ? { relative_path: relativePath } : {}) }, { timeout: 180_000 })).structuredContent;
    return this.callFixedRepl(`s.lsp.find_symbol(name_path_pattern=${pythonString(namePath)}, relative_path=${pythonString(relativePath ?? "")}, include_body=False, max_matches=20, max_answer_chars=12000)`, 180_000);
  }

  async findReferences(namePath: string, relativePath: string): Promise<unknown> {
    try {
      if (this.mode === "direct") return (await this.upstream.callReadTool("find_referencing_symbols", { name_path: namePath, relative_path: relativePath }, { timeout: 180_000 })).structuredContent;
      const code = `__import__("json").dumps([{"name_path": ref.symbol.get_name_path(), "name": ref.symbol.name, "relative_path": ref.symbol.relative_path, "line": ref.line, "column": ref.character} for ref in s.lsp.find_referencing_symbols(name_path=${pythonString(namePath)}, relative_path=${pythonString(relativePath)}).references])`;
      return await this.callFixedRepl(code, 180_000);
    } catch (error) {
      if (error instanceof Error && /timed?\s*out|timeout/i.test(error.message)) throw new Error("SERENA_REFERENCES_TIMEOUT");
      throw error;
    }
  }

  async inspectFile(mode: "overview" | "diagnostics", relativePath: string): Promise<unknown> {
    const name = mode === "overview" ? "get_symbols_overview" : "get_diagnostics_for_file";
    if (this.mode === "direct") return (await this.upstream.callReadTool(name, { relative_path: relativePath })).structuredContent;
    const code = mode === "overview"
      ? `s.lsp.get_symbols_overview(relative_path=${pythonString(relativePath)}, depth=1, max_answer_chars=10000)`
      : `__import__("json").dumps({file: {severity: {symbol: [{"message": diagnostic.get("message"), "range": diagnostic.get("range"), "severity": diagnostic.get("severity"), "code": diagnostic.get("code"), "source": diagnostic.get("source")} for diagnostic in diagnostics] for symbol, diagnostics in symbols.items()} for severity, symbols in severities.items()} for file, severities in s.lsp.get_diagnostics_for_file(relative_path=${pythonString(relativePath)}, start_line=0, end_line=-1).grouped.get_dict().items()})`;
    return this.callFixedRepl(code);
  }

  private async callFixedRepl(code: string, timeout?: number): Promise<unknown> {
    if (!this.session) throw new Error("SERENA_SESSION_NOT_FOUND");
    const result = await this.upstream.callReadTool("serena_repl", { session: this.session, code }, timeout === undefined ? undefined : { timeout });
    const data = structuredResult(result.structuredContent);
    await this.upstream.validateReturnedPaths(data);
    return data;
  }

  async close(): Promise<void> { await this.upstream.close(); }
}

export async function connectSerena(projectId: string): Promise<SerenaReadAdapter> {
  const command = process.env.CODEPILOT_SERENA_COMMAND;
  if (!command) throw new Error("SERENA_NOT_CONFIGURED");
  return SerenaReadAdapter.connect(projectId, command, configuredArgs());
}
