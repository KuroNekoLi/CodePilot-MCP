import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { getDataDirectory } from "../storage.js";
import { getApprovedProject } from "../workspace/registry.js";
import { listBridgeSessions, readBridgeConsole } from "./ide-bridge.js";

type Session = { session_id: string; project_id: string; root: string; configuration_name: string; session_type: "Run" | "Build"; status: string; started_at: string; observed_elapsed_ms?: number; timing_complete?: boolean; ended_at?: string; exit_code?: number; output_path?: string; preview: string };
const sessionsPath = () => resolve(getDataDirectory(), "ide-sessions.json");
const MAX_SESSIONS = 30;
const MAX_LOG_BYTES = 1024 * 1024;

function paginateLog(content: string, maxLines: number, errorsOnly: boolean, unit: "chars" | "bytes") {
  const lines: string[] = [];
  let consumed = 0;
  let longLine = false;
  const fragments = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const fragment of fragments) {
    const line = fragment.replace(/\r?\n$/, "");
    consumed += unit === "bytes" ? Buffer.byteLength(fragment, "utf8") : fragment.length;
    if (!errorsOnly || /error|exception|caused by|\bat\s+\S+\(/i.test(line)) {
      if (line.length > 4000) longLine = true;
      lines.push(redactIdeText(line.slice(0, 4000)) + (line.length > 4000 ? " [LINE_TRUNCATED]" : ""));
    }
    if (lines.length >= maxLines) break;
  }
  return { lines, consumed, truncated_by_lines: longLine || (lines.length >= maxLines && consumed < (unit === "bytes" ? Buffer.byteLength(content, "utf8") : content.length)) };
}

export function redactIdeText(input: string): string {
  return input.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s;,]+/ig, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?key|secret[_-]?key|keypass|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret)\s*[:=]\s*)[^\s;,]+/ig, "$1[REDACTED]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, "Basic [REDACTED]");
}

export function sanitizeIdeData(value: unknown, key = "", depth = 0): unknown {
  if (depth > 15) return "[TRUNCATED]";
  if (/^(?:authorization|cookie|password|token|api[_-]?key|access[_-]?key|secret[_-]?key|keypass|secret|envs?|environment|fullOutputPath)$/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactIdeText(value.slice(0, 120_000));
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => sanitizeIdeData(item, key, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([child, item]) => [child, sanitizeIdeData(item, child, depth + 1)]));
  return value;
}

async function load(): Promise<Session[]> {
  try { return JSON.parse(await readFile(sessionsPath(), "utf8")) as Session[]; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}

function extract(result: unknown): Record<string, unknown> {
  if (result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  if (Array.isArray(result)) {
    const text = result.find((item) => item && typeof item === "object" && item.type === "text")?.text;
    if (typeof text === "string") { try { return JSON.parse(text) as Record<string, unknown>; } catch { return { output: text }; } }
  }
  return {};
}

export async function saveIdeSession(projectId: string, name: string, type: "Run" | "Build", raw: unknown, startedAt: string) {
  const project = await getApprovedProject(projectId);
  const value = extract(raw);
  const output = typeof value.output === "string" ? value.output : JSON.stringify(sanitizeIdeData(raw));
  const candidate = value.fullOutputPath;
  const outputPath = typeof candidate === "string" && isAbsolute(candidate) ? candidate : undefined;
  const exitCode = typeof value.exitCode === "number" ? value.exitCode : undefined;
  const buildSuccess = type === "Build" && typeof value.isSuccess === "boolean" ? value.isSuccess : undefined;
  const status = buildSuccess === undefined ? exitCode === undefined ? "unknown_or_running" : exitCode === 0 ? "exited_success" : "exited_failure" : buildSuccess ? "build_success" : "build_failure";
  const session: Session = { session_id: randomUUID(), project_id: projectId, root: project.canonical_root, configuration_name: name, session_type: type, status, started_at: startedAt, preview: redactIdeText(output.slice(-MAX_LOG_BYTES)),observed_elapsed_ms:Math.max(0,Date.now()-Date.parse(startedAt)),timing_complete:exitCode!==undefined };
  if (exitCode !== undefined) { session.exit_code = exitCode; session.ended_at = new Date().toISOString(); }
  if (outputPath) session.output_path = outputPath;
  const sessions = await load();
  sessions.unshift(session);
  await mkdir(dirname(sessionsPath()), { recursive: true, mode: 0o700 });
  const temp = `${sessionsPath()}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(sessions.slice(0, MAX_SESSIONS)), { flag: "wx", mode: 0o600 });
  await rename(temp, sessionsPath());
  return { session_id: session.session_id, status: session.status, exit_code: session.exit_code, observed_elapsed_ms:session.observed_elapsed_ms,timing_complete:session.timing_complete,timing_scope:'mcp_execution_call',output_preview: redactIdeText(session.preview.slice(-16_000)), has_live_output: Boolean(session.output_path) };
}

export async function listIdeSessions(projectId: string) {
  const project = await getApprovedProject(projectId);
  const sessions = (await load()).filter((s) => s.project_id === projectId && s.root === project.canonical_root);
  let live: Array<Record<string, unknown>> = [];
  let bridgeStatus = "unavailable";
  try { const data = await listBridgeSessions(projectId); live = Array.isArray(data.sessions) ? data.sessions as Array<Record<string, unknown>> : []; bridgeStatus = "connected"; }
  catch { /* The IDE plugin may not be installed or may not have started yet. */ }
  return { sessions: [...live.map((s) => ({ ...s, project_id: projectId, source: "ide_bridge" })), ...sessions.map(({ session_id, configuration_name, session_type, status, started_at, ended_at, exit_code,observed_elapsed_ms,timing_complete }) => ({ session_id, project_id: projectId, configuration_name, session_type, status, started_at, ended_at, exit_code,observed_elapsed_ms,timing_complete, source: "codepilot" }))], bridge_status: bridgeStatus, limitations: bridgeStatus === "connected" ? ["Only currently open Run/Debug tabs are available from the IDE bridge. Closed tabs and prior IDE restarts are unavailable unless CodePilot captured their output.", "IntelliJ does not expose original start/end timestamps for pre-existing tabs."] : ["Existing Run/Debug console tabs require the CodePilot IDE Console Bridge plugin.", "Official JetBrains MCP does not expose historical Run/Build sessions."] };
}

async function exactSession(projectId: string, sessionId: string): Promise<Session> {
  const project = await getApprovedProject(projectId);
  const session = (await load()).find((s) => s.project_id === projectId && s.root === project.canonical_root && s.session_id === sessionId);
  if (!session) throw new Error("IDE_SESSION_NOT_FOUND");
  return session;
}

async function safeOutputPath(path: string): Promise<string> {
  const canonicalTemp = await realpath(tmpdir());
  const canonicalPath = await realpath(path);
  const rel = relative(canonicalTemp, canonicalPath);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("IDE_OUTPUT_PATH_UNTRUSTED");
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.()) throw new Error("IDE_OUTPUT_PATH_UNTRUSTED");
  return canonicalPath;
}

export async function readIdeConsole(projectId: string, sessionId: string, cursor = 0, maxLines = 200, errorsOnly = false) {
  const session = await exactSession(projectId, sessionId).catch((error) => {
    if (error instanceof Error && error.message === "IDE_SESSION_NOT_FOUND") return undefined;
    throw error;
  });
  if (!session) {
    const list = await listBridgeSessions(projectId);
    if (!Array.isArray(list.sessions) || !list.sessions.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).session_id === sessionId)) throw new Error("IDE_SESSION_NOT_FOUND");
    const page = await readBridgeConsole(projectId, sessionId, cursor);
    const pageData = paginateLog(String(page.text ?? ""), maxLines, errorsOnly, "chars");
    return { session_id: sessionId, started_at: null, status: "from_ide_tab", lines: pageData.lines, next_cursor: cursor + pageData.consumed, truncated: Boolean(page.more) || pageData.truncated_by_lines, limitations: ["This is a snapshot of the currently open IDE console tab; its original start/end time and stream split are unavailable."] };
  }
  let content = session.preview;
  let nextCursor = 0;
  let liveAvailable = false;
  if (session.output_path) {
    try {
      const path = await safeOutputPath(session.output_path);
      const size = (await stat(path)).size;
      if (cursor > size) throw new Error("IDE_CURSOR_OUT_OF_RANGE");
      liveAvailable = true;
      const end = Math.min(size, cursor + MAX_LOG_BYTES);
      if (end > cursor) {
        const chunks: Buffer[] = [];
        for await (const chunk of createReadStream(path, { start: cursor, end: end - 1 })) chunks.push(chunk as Buffer);
        content = Buffer.concat(chunks).toString("utf8");
      } else content = "";
      nextCursor = end;
    } catch (error) {
      if (error instanceof Error && error.message === "IDE_CURSOR_OUT_OF_RANGE") throw error;
      content = session.preview;
    }
  }
  const pageData = paginateLog(content, maxLines, errorsOnly, "bytes");
  nextCursor = liveAvailable ? cursor + pageData.consumed : 0;
  return { session_id: sessionId, started_at: session.started_at, status: session.status, lines: pageData.lines, next_cursor: nextCursor, truncated: pageData.truncated_by_lines || (liveAvailable && nextCursor === cursor + MAX_LOG_BYTES), limitations: liveAvailable ? [] : ["Only the output preview returned by JetBrains MCP is available for this session."] };
}

export async function summarizeIdeError(projectId: string, sessionId: string) {
  const listed = await listIdeSessions(projectId);
  const selected = (listed.sessions as Array<Record<string, unknown>>).find((item) => item.session_id === sessionId);
  const start = selected?.source === "ide_bridge" && typeof selected.console_chars === "number" ? Math.max(0, selected.console_chars - 64_000) : 0;
  const log = await readIdeConsole(projectId, sessionId, start, 1000, false);
  const lines = log.lines;
  const match = lines.find((line) => /(?:[\w.$]+Exception|[\w.$]+Error):\s*.+/.test(line));
  const causes = lines.filter((line) => /^\s*Caused by:\s*/.test(line)).slice(0, 20);
  const frames = lines.filter((line) => /^\s*at\s+.+\([^)]*:\d+\)/.test(line)).slice(0, 50);
  return { session_id: sessionId, error_type: match?.match(/([\w.$]+(?:Exception|Error)):/)?.[1] ?? null, message: match ?? null, root_causes: causes, stack_frames: frames, source_locations: frames.map((line) => line.match(/\(([^():]+):(\d+)\)/)).filter((m) => m).map((m) => ({ file: m![1], line: Number(m![2]) })), evidence: [match, ...causes].filter(Boolean), analysis_limitations: [...log.limitations, "This is a structured extraction of console evidence, not a confirmed root-cause diagnosis."] };
}

/** Refresh completion only from an explicit IDE console exit marker; never infer success from silence. */
export async function refreshIdeSession(projectId:string,sessionId:string){
 const session=await exactSession(projectId,sessionId);if(session.exit_code!==undefined)return {status:session.status,exit_code:session.exit_code};
 if(!session.output_path)return {status:session.status};
 try{const path=await safeOutputPath(session.output_path);const size=(await stat(path)).size;const chunks:Buffer[]=[];if(size)for await(const chunk of createReadStream(path,{start:Math.max(0,size-65536)}))chunks.push(chunk as Buffer);const tail=Buffer.concat(chunks).toString('utf8');
 const marker=/Process (?:finished|exited) with exit code (-?\d+)/i.exec(tail);if(!marker)return {status:session.status};
 const code=Number(marker[1]);return {status:code===0?'exited_success':'exited_failure',exit_code:code,completion_evidence:'ide_console_exit_marker',angular_build_seconds:Number(/Application bundle generation complete\.\s*\[([\d.]+) seconds\]/.exec(tail)?.[1])||null};
 }catch{return {status:session.status};}
}
