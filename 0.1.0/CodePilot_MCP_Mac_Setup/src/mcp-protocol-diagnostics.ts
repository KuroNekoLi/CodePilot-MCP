import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  JSONRPCMessage,
  McpServer,
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/server";

export type InitializationState =
  | "not_initialized"
  | "initializing"
  | "awaiting_initialized_notification"
  | "discovered"
  | "initialized"
  | "closed";

export type ProtocolDiagnostic = {
  timestamp: string;
  event: string;
  connection_id: string;
  session_id: string | null;
  connection_generation: string;
  rpc_request_id: string | number | null;
  method: string | null;
  tool_name?: string;
  error_source?: "mcp_protocol_transport";
  initialization_state_before: InitializationState;
  initialization_state_after: InitializationState;
  response_error_code: number | string | null;
  pre_initialization_request?: boolean;
  protocol_error_name?: string;
};

export type ProtocolDiagnosticWriter = (event: ProtocolDiagnostic) => void;

function localDate(value: Date) {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function writeProtocolDiagnostic(event: ProtocolDiagnostic) {
  if (
    process.env.CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS === "0" ||
    process.env.NODE_TEST_CONTEXT
  )
    return;
  const root =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Logs", "CodePilotDiagnostics")
      : join(homedir(), ".local", "state", "codepilot-mcp", "logs");
  const path = join(root, `mcp-protocol-${localDate(new Date())}.jsonl`);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  } catch {
    // Diagnostics must never prevent the MCP server from starting or replying.
  }
}

function messageId(message: JSONRPCMessage): string | number | null {
  if ("id" in message && (typeof message.id === "string" || typeof message.id === "number"))
    return message.id;
  return null;
}

function responseErrorCode(message: JSONRPCMessage): number | string | null {
  if (!("error" in message) || !message.error) return null;
  const code = message.error.code;
  return typeof code === "number" || typeof code === "string" ? code : null;
}

function requestMethod(message: JSONRPCMessage): string | null {
  return "method" in message && typeof message.method === "string"
    ? message.method
    : null;
}

function requestToolName(message: JSONRPCMessage, method: string | null): string | undefined {
  if (method !== "tools/call" || !("params" in message)) return undefined;
  const params = message.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const name = (params as Record<string, unknown>).name;
  return typeof name === "string" && name.length > 0 && name.length <= 128 ? name : undefined;
}

function isResponse(message: JSONRPCMessage) {
  return "id" in message && !("method" in message);
}

export class ProtocolDiagnosticTransport implements Transport {
  onclose: Transport["onclose"];
  onerror: Transport["onerror"];
  onmessage: Transport["onmessage"];
  private state: InitializationState = "not_initialized";
  private readonly pendingMethods = new Map<
    string,
    { method: string; toolName?: string; stateBefore: InitializationState }
  >();

  constructor(
    private readonly inner: Transport,
    private readonly write: ProtocolDiagnosticWriter = writeProtocolDiagnostic,
    readonly connectionId: string = randomUUID(),
    readonly connectionGeneration: string = randomUUID(),
  ) {
    this.onclose = undefined;
    this.onerror = undefined;
    this.onmessage = undefined;
    inner.onmessage = (message, extra) => {
      this.observeIncoming(message);
      this.onmessage?.(message, extra);
    };
    inner.onerror = (error) => {
      this.record("transport_error", null, null, null, this.state, this.state, undefined, undefined, "mcp_protocol_transport");
      this.onerror?.(error);
    };
    inner.onclose = () => {
      const before = this.state;
      this.state = "closed";
      this.record("transport_closed", null, null, null, before, this.state);
      this.onclose?.();
    };
  }

  get sessionId() {
    // Stdio has no MCP session ID. Preserve a real transport ID when one exists.
    return this.inner.sessionId;
  }

  set sessionId(value: string | undefined) {
    this.inner.sessionId = value;
  }

  get hasPerRequestStream() {
    return this.inner.hasPerRequestStream ?? false;
  }

  setProtocolVersion(version: string) {
    this.inner.setProtocolVersion?.(version);
  }

  setSupportedProtocolVersions(versions: string[]) {
    this.inner.setSupportedProtocolVersions?.(versions);
  }

  async start() {
    this.record("transport_started", null, null, null, this.state, this.state);
    await this.inner.start();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions) {
    this.observeOutgoing(message);
    await this.inner.send(message, options);
  }

  async close() {
    await this.inner.close();
  }

  markServerInitialized() {
    const before = this.state;
    this.state = "initialized";
    this.record("server_initialized_callback", null, null, null, before, this.state);
  }

  recordServerError(error: Error) {
    this.record(
      "server_protocol_error",
      null,
      null,
      null,
      this.state,
      this.state,
      false,
      error.name || "Error",
      "mcp_protocol_transport",
    );
  }

  private observeIncoming(message: JSONRPCMessage) {
    const before = this.state;
    const method = requestMethod(message);
    const toolName = requestToolName(message, method);
    const id = messageId(message);
    let preInitializationRequest = false;

    if (method === "initialize" && id !== null) {
      if (this.state === "not_initialized") this.state = "initializing";
      this.pendingMethods.set(String(id), { method, stateBefore: before });
    } else if (method === "server/discover" && id !== null && before === "not_initialized") {
      this.pendingMethods.set(String(id), { method, stateBefore: before });
    } else if (method === "notifications/initialized") {
      this.state = "initialized";
    } else if (method && id !== null) {
      this.pendingMethods.set(String(id), {
        method,
        ...(toolName ? { toolName } : {}),
        stateBefore: before,
      });
      preInitializationRequest = this.state !== "initialized";
    }

    this.record(
      preInitializationRequest
        ? "pre_initialization_request"
        : method === "server/discover" && before === "not_initialized"
          ? "protocol_negotiation_request"
          : "rpc_received",
      id,
      method,
      responseErrorCode(message),
      before,
      this.state,
      preInitializationRequest,
      undefined,
      undefined,
      toolName,
    );
  }

  private observeOutgoing(message: JSONRPCMessage) {
    const before = this.state;
    const id = messageId(message);
    const pending = isResponse(message) && id !== null
      ? this.pendingMethods.get(String(id))
      : undefined;
    const method = pending
      ? pending.method
      : requestMethod(message);
    const toolName = pending?.toolName;
    const errorCode = responseErrorCode(message);

    if (isResponse(message) && id !== null) {
      if (method === "server/discover" && pending) {
        this.state = errorCode === null ? "discovered" : pending.stateBefore;
      } else if (method === "initialize" && pending) {
        this.state = errorCode === null
          ? "awaiting_initialized_notification"
          : pending.stateBefore;
      }
      this.pendingMethods.delete(String(id));
    }

    this.record(
      "rpc_sent",
      id,
      method,
      errorCode,
      before,
      this.state,
      undefined,
      undefined,
      errorCode !== null ? "mcp_protocol_transport" : undefined,
      toolName,
    );
  }

  private record(
    event: string,
    rpcRequestId: string | number | null,
    method: string | null,
    errorCode: number | string | null,
    before: InitializationState,
    after: InitializationState,
    preInitializationRequest?: boolean,
    protocolErrorName?: string,
    errorSource?: "mcp_protocol_transport",
    toolName?: string,
  ) {
    this.write({
      timestamp: new Date().toISOString(),
      event,
      connection_id: this.connectionId,
      session_id: this.sessionId ?? null,
      connection_generation: this.connectionGeneration,
      rpc_request_id: rpcRequestId,
      method,
      ...(toolName ? { tool_name: toolName } : {}),
      ...(errorSource ? { error_source: errorSource } : {}),
      initialization_state_before: before,
      initialization_state_after: after,
      response_error_code: errorCode,
      ...(preInitializationRequest ? { pre_initialization_request: true } : {}),
      ...(protocolErrorName ? { protocol_error_name: protocolErrorName } : {}),
    });
  }
}

export function instrumentMcpTransport(
  transport: Transport,
  write: ProtocolDiagnosticWriter = writeProtocolDiagnostic,
) {
  return new ProtocolDiagnosticTransport(transport, write);
}

export function instrumentMcpServer(server: McpServer, observed: ProtocolDiagnosticTransport) {
  const previousInitialized = server.server.oninitialized;
  const previousError = server.server.onerror;
  server.server.oninitialized = () => {
    observed.markServerInitialized();
    previousInitialized?.();
  };
  server.server.onerror = (error) => {
    observed.recordServerError(error);
    previousError?.(error);
  };
}

export function instrumentMcpProtocol(
  server: McpServer,
  transport: Transport,
  write: ProtocolDiagnosticWriter = writeProtocolDiagnostic,
) {
  const observed = instrumentMcpTransport(transport, write);
  instrumentMcpServer(server, observed);
  return observed;
}
