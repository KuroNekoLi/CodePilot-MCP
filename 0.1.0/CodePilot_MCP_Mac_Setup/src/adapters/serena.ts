import { getApprovedProject, resolveProjectFilePath } from "../workspace/registry.js";
import { ScopedMcpAdapter } from "./scoped-mcp.js";
import { lstat, realpath, mkdir } from "node:fs/promises";
import { isAbsolute, dirname, delimiter, resolve } from "node:path";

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

  static async connect(projectId: string, command: string, args: string[], env: Record<string, string> = {}, timeout = 180_000): Promise<SerenaReadAdapter> {
    const upstream = await ScopedMcpAdapter.connect(projectId, command, args, [...SERENA_DIRECT_READ_TOOLS, ...SERENA_REPL_CONTROL_TOOLS], env, timeout);
    try {
      if (upstream.hasTool("find_symbol")) return new SerenaReadAdapter(upstream, "direct", null);
      if (!SERENA_REPL_CONTROL_TOOLS.every((tool) => upstream.hasTool(tool))) throw new Error("SERENA_CAPABILITIES_UNSUPPORTED");
      const instructions = await upstream.callReadTool("initial_instructions", {},{timeout:Math.min(timeout,30_000)}).catch(e=>{if(e instanceof Error&&/timed?\s*out|timeout/i.test(e.message))throw Error("SERENA_INSTRUCTIONS_TIMEOUT");throw e;});
      const instructionText = instructions.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
      const session = instructionText.match(/Your Serena session id is `([A-Za-z0-9_-]{4,128})`/)?.[1];
      if (!session) throw new Error("SERENA_SESSION_NOT_FOUND");
      const project = await getApprovedProject(projectId);
      await upstream.callReadTool("activate_project", { project: project.canonical_root, session }, { timeout }).catch(e=>{if(e instanceof Error&&/timed?\s*out|timeout/i.test(e.message))throw Error("SERENA_ACTIVATION_TIMEOUT");throw e;});
      return new SerenaReadAdapter(upstream, "repl", session);
    } catch (error) {
      await upstream.close();
      throw error;
    }
  }

  async findSymbol(namePath: string, relativePath?: string, timeout = 180_000): Promise<unknown> {
    if (this.mode === "direct") {
      const schema=this.upstream.inputSchema("find_symbol");
      const properties=schema?.properties??{};
      const key=Object.hasOwn(properties,"name_path_pattern")?"name_path_pattern":Object.hasOwn(properties,"name_path")?"name_path":null;
      if(!key)throw Error("SERENA_CAPABILITIES_UNSUPPORTED");
      return this.callDirect("find_symbol",{[key]:namePath,...(relativePath?{relative_path:relativePath}:{}),
        ...(Object.hasOwn(properties,"include_body")?{include_body:false}:{}),
        ...(Object.hasOwn(properties,"max_matches")?{max_matches:20}:{}),
        ...(Object.hasOwn(properties,"max_answer_chars")?{max_answer_chars:24000}:{})},timeout);
    }
    return this.callFixedRepl(`s.lsp.find_symbol(name_path_pattern=${pythonString(namePath)}, relative_path=${pythonString(relativePath ?? "")}, include_body=False, max_matches=20, max_answer_chars=12000)`, timeout);
  }

  async findReferences(namePath: string, relativePath: string, bounded = false, timeout = 180_000): Promise<unknown> {
    try {
      if (this.mode === "direct") {
        const properties=this.upstream.inputSchema("find_referencing_symbols")?.properties??{};
        return this.callDirect("find_referencing_symbols",{name_path:namePath,relative_path:relativePath,...(Object.hasOwn(properties,"max_answer_chars")?{max_answer_chars:24000}:{})},timeout);
      }
      const references = `s.lsp.find_referencing_symbols(name_path=${pythonString(namePath)}, relative_path=${pythonString(relativePath)}).references`;
      const serialize = (items: string) => `[{"name_path": ref.symbol.get_name_path(), "name": ref.symbol.name, "relative_path": ref.symbol.relative_path, "line": ref.line, "column": ref.character} for ref in ${items}]`;
      const code = bounded
        ? `refs = list(__import__("itertools").islice(${references}, 101))\n__import__("json").dumps({"references": ${serialize("refs[:100]")}, "truncated": len(refs) > 100})`
        : `__import__("json").dumps(${serialize(references)})`;
      return await this.callFixedRepl(code, timeout);
    } catch (error) {
      if (error instanceof Error && /timed?\s*out|timeout/i.test(error.message)) throw new Error("SERENA_REFERENCES_TIMEOUT");
      throw error;
    }
  }

  async findSymbolAndReferences(projectId: string, namePath: string, relativePath: string) {
    const target = await resolveProjectFilePath(projectId, relativePath);
    const before = await lstat(target.realFile, { bigint: true });
    if (!before.isFile()) throw Error("NOT_A_FILE");

    const symbol = await this.findSymbol(namePath, target.normalized);
    let references: unknown;
    try {
      references = await this.findReferences(namePath, target.normalized, true);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "SERENA_REFERENCE_OUTPUT_LIMIT") throw error;
      references = { status: "unavailable", reason: error.message };
    }

    const current = await resolveProjectFilePath(projectId, relativePath);
    const after = await lstat(current.realFile, { bigint: true });
    if (
      current.realFile !== target.realFile || current.project.approval_id !== target.project.approval_id ||
      before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
    ) throw Error("SERENA_SOURCE_CHANGED");

    return {
      provider: "serena",
      symbol,
      references,
      reference_completeness: "provider_reported",
      usable_as_current_fact: false,
    };
  }

  async inspectFile(mode: "overview" | "diagnostics", relativePath: string): Promise<unknown> {
    const name = mode === "overview" ? "get_symbols_overview" : "get_diagnostics_for_file";
    if (this.mode === "direct") return this.callDirect(name,{relative_path:relativePath});
    const code = mode === "overview"
      ? `s.lsp.get_symbols_overview(relative_path=${pythonString(relativePath)}, depth=1, max_answer_chars=10000)`
      : `__import__("json").dumps({file: {severity: {symbol: [{"message": diagnostic.get("message"), "range": diagnostic.get("range"), "severity": diagnostic.get("severity"), "code": diagnostic.get("code"), "source": diagnostic.get("source")} for diagnostic in diagnostics] for symbol, diagnostics in symbols.items()} for severity, symbols in severities.items()} for file, severities in s.lsp.get_diagnostics_for_file(relative_path=${pythonString(relativePath)}, start_line=0, end_line=-1).grouped.get_dict().items()})`;
    return this.callFixedRepl(code);
  }

  private async callDirect(name:string,args:Record<string,unknown>,timeout?:number):Promise<unknown>{
    const response=await this.upstream.callReadTool(name,args,{timeout:timeout??30_000}).catch(e=>{if(e instanceof Error&&/timed?\s*out|timeout/i.test(e.message))throw Error("SERENA_"+(name==="find_symbol"?"SYMBOL":name==="find_referencing_symbols"?"REFERENCES":"INSPECTION")+"_TIMEOUT");throw e;});
    if(response.isError)throw Error("SERENA_UPSTREAM_ERROR");
    const data=response.structuredContent;
    if(data&&typeof data==="object"&&"result" in data&&typeof data.result==="string"){
      if (/^The answer is too long\b/i.test(data.result)) throw Error("SERENA_REFERENCE_OUTPUT_LIMIT");
      // Modern Serena wraps the JSON payload in a string. Validate the decoded
      // paths, not merely the outer MCP envelope. Reject opaque/compacted prose
      // rather than returning unvalidated source locations as trusted results.
      const parsed=structuredResult(data);
      await this.upstream.validateReturnedPaths(parsed);
    }
    if(data===undefined)throw Error("SERENA_RESULT_INVALID");
    return data;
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

export async function connectSerena(projectId: string, timeout = 180_000): Promise<SerenaReadAdapter> {
  const command = process.env.CODEPILOT_SERENA_COMMAND;
  if (!command) throw new Error("SERENA_NOT_CONFIGURED");
  const args = configuredArgs();
  const extraEnv: Record<string,string> = {};
  // Bind the managed launcher to the exact approved root, never an ancestor discovered from cwd.
  if (args.includes("@CODEPILOT_APPROVED_PROJECT_ROOT@")) {
    const project = await getApprovedProject(projectId);
    if (!isAbsolute(command)) throw Error("SERENA_CONFIG_INVALID");
    const providerDir = dirname(dirname(dirname(command)));
    extraEnv.PATH = [dirname(command), process.env.PATH].filter(Boolean).join(delimiter);
    // uv installs language-server runtimes as well as packages; keep all of
    // those writes on the same managed volume as the Serena installation.
    extraEnv.UV_CACHE_DIR = resolve(providerDir, "uv-cache");
    extraEnv.UV_PYTHON_INSTALL_DIR = resolve(providerDir, "uv-python");
    extraEnv.UV_TOOL_DIR = resolve(providerDir, "uv-tools");
    extraEnv.TEMP = extraEnv.TMP = extraEnv.TMPDIR = resolve(providerDir, "tmp");
    await mkdir(extraEnv.TEMP, { recursive: true, mode: 0o700 });
    for (let i=0;i<args.length;i++) if (args[i]==="@CODEPILOT_APPROVED_PROJECT_ROOT@") args[i]=project.canonical_root;
  }
  const home = process.env.CODEPILOT_SERENA_HOME;
  if (!home) return SerenaReadAdapter.connect(projectId, command, args, extraEnv, timeout);
  if (!isAbsolute(home) || process.getuid === undefined) throw Error("SERENA_HOME_UNSAFE");
  const info = await lstat(home);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw Error("SERENA_HOME_UNSAFE");
  }
  return SerenaReadAdapter.connect(projectId, command, args, { ...extraEnv, SERENA_HOME: await realpath(home) }, timeout);
}
