import { centralTrust, currentTrustSignal } from "../trust/manager.js";
import { getProjectMetadata } from "../workspace/registry.js";
import { runOwnedProcess } from "../trust/process.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { loadRegistry } from "./config.js";
import { validateArgs, type AdapterManager } from "./manager.js";
import { forwardResult } from "./forward.js";
import { inspectNativeShellStdin } from "../git/credential-detector.js";
export const NATIVE_STDIN_MAX_BYTES = 64 * 1024;
export type NativeShellInput = { stdin?: string; output_mode?: "capture" | "status_only" };
const exec = promisify(execFile);
export async function runShell(
  manager: AdapterManager,
  project: string,
  sessionId: string,
  id: string,
  args: string[] = [],
  signal?: AbortSignal,
) {
  const session = await manager.sessions.require(
    project,
    sessionId,
    "interactive",
  );
  const command = (await loadRegistry()).shell_commands[id];
  if (!command) throw new Error("MCP_SHELL_COMMAND_NOT_REGISTERED");
  if (
    args.length > 60 ||
    args.some((a) => a.length > 2000 || /[\x00\r\n]/.test(a))
  )
    throw new Error("MCP_SHELL_ARGUMENTS_INVALID");
  validateArgs(command.arguments_schema, { args });
  centralTrust.decision({
    project: await getProjectMetadata(project),
    domain: "terminal",
    operation: id,
    effect: "write",
  });
  const combined = AbortSignal.any([
    session.abort.signal,
    ...(signal ? [signal] : []),
    ...(currentTrustSignal() ? [currentTrustSignal()!] : []),
  ]);
  const { stdout, stderr, exit_code } = await runOwnedProcess(
    command.command,
    [...command.fixed_args, ...args],
    { cwd: session.root, signal: combined, timeout: command.timeout_ms },
  );
  await manager.sessions.require(project, sessionId, "interactive");
  await manager.audit(project, "computer_shell_call", {
    command_id: id,
    exit_code,
  });
  return forwardResult({
    content: [
      {
        type: "text",
        text: JSON.stringify({ command_id: id, stdout, stderr, exit_code }),
      },
    ],
    structuredContent: { command_id: id, stdout, stderr, exit_code },
    isError: exit_code !== 0,
  });
}

export async function runNativeShell(
  manager: AdapterManager,
  project: string,
  sessionId: string,
  command: string,
  args: string[],
  signal?: AbortSignal,
  options: NativeShellInput = {},
) {
  const metadata = await getProjectMetadata(project);
  if (
    !centralTrust.isFull(metadata) ||
    centralTrust.state().grant?.scope.terminal !== "native_commands"
  )
    throw Error("TRUST_NATIVE_TERMINAL_NOT_GRANTED");
  const session = await manager.sessions.require(
    project,
    sessionId,
    "interactive",
  );
  if (
    !command ||
    command.length > 1000 ||
    /[\x00\r\n]/.test(command) ||
    args.length > 60 ||
    args.some((a) => a.length > 10000 || a.includes("\0"))
  )
    throw Error("MCP_SHELL_ARGUMENTS_INVALID");
  if (options.stdin !== undefined) {
    if (Buffer.byteLength(options.stdin, "utf8") > NATIVE_STDIN_MAX_BYTES || options.stdin.includes("\0"))
      throw Error("MCP_SHELL_STDIN_INVALID");
    // This is an ordinary MCP text field, not a confidential provider channel.
    // Reject recognized credential formats as defense in depth.
    if (inspectNativeShellStdin(options.stdin, command, args).blocked)
      throw Error("MCP_SHELL_STDIN_CREDENTIAL_DENIED");
  }
  centralTrust.decision({
    project: metadata,
    domain: "terminal",
    operation: "native_command",
    effect: "write",
  });
  const combined = AbortSignal.any([
    session.abort.signal,
    ...(signal ? [signal] : []),
    ...(currentTrustSignal() ? [currentTrustSignal()!] : []),
  ]);
  const result = await runOwnedProcess(command, args, {
    cwd: session.root,
    signal: combined,
    timeout: 120000,
    ...(options.stdin !== undefined ? { input: options.stdin } : {}),
    ...(options.output_mode === "status_only" ? { discardOutput: true } : {}),
  });
  await manager.sessions.require(project, sessionId, "interactive");
  const response = options.output_mode === "status_only"
    ? { exit_code: result.exit_code, output_suppressed: true }
    : result;
  return forwardResult({
    content: [{ type: "text", text: JSON.stringify(response) }],
    structuredContent: response,
    isError: result.exit_code !== 0,
  });
}
