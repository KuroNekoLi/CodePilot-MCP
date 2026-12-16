import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryTransport, McpServer, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  ProtocolDiagnosticTransport,
  instrumentMcpProtocol,
  type ProtocolDiagnostic,
} from "./mcp-protocol-diagnostics.js";

class FakeTransport implements Transport {
  onclose: Transport["onclose"] = undefined;
  onerror: Transport["onerror"] = undefined;
  onmessage: Transport["onmessage"] = undefined;
  sessionId: string | undefined;
  sent: JSONRPCMessage[] = [];

  async start() {}

  async send(message: JSONRPCMessage) {
    this.sent.push(message);
  }

  async close() {
    this.onclose?.();
  }

  receive(message: JSONRPCMessage) {
    this.onmessage?.(message);
  }
}

test("records MCP initialization transitions without recording payloads", async () => {
  const raw = new FakeTransport();
  const events: ProtocolDiagnostic[] = [];
  const transport = new ProtocolDiagnosticTransport(
    raw,
    (event) => events.push(event),
    "connection-test",
    "generation-test",
  );
  await transport.start();

  raw.receive({
    jsonrpc: "2.0",
    id: "initialize-1",
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: { experimental: { private: "SECRET_PAYLOAD" } },
      clientInfo: { name: "test-client", version: "1" },
    },
  } as JSONRPCMessage);
  await transport.send({
    jsonrpc: "2.0",
    id: "initialize-1",
    result: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      serverInfo: { name: "test-server", version: "1" },
    },
  } as JSONRPCMessage);
  raw.receive({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  } as JSONRPCMessage);
  raw.receive({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "computer_session", arguments: { secret: "SECRET_ARGUMENT" } },
  } as JSONRPCMessage);

  assert.deepEqual(
    events.map((event) => [
      event.event,
      event.method,
      event.initialization_state_before,
      event.initialization_state_after,
    ]),
    [
      ["transport_started", null, "not_initialized", "not_initialized"],
      ["rpc_received", "initialize", "not_initialized", "initializing"],
      ["rpc_sent", "initialize", "initializing", "awaiting_initialized_notification"],
      ["rpc_received", "notifications/initialized", "awaiting_initialized_notification", "initialized"],
      ["rpc_received", "tools/call", "initialized", "initialized"],
    ],
  );
  assert.equal(events[1]?.rpc_request_id, "initialize-1");
  assert.equal(events[3]?.session_id, null, "stdio has no MCP session ID");
  assert.equal(events[3]?.connection_id, "connection-test");
  assert.equal(events[3]?.connection_generation, "generation-test");
  assert.equal(events[4]?.tool_name, "computer_session");
  assert.doesNotMatch(JSON.stringify(events), /SECRET_PAYLOAD|SECRET_ARGUMENT/);
});

test("identifies requests rejected before initialization and captures response codes", async () => {
  const raw = new FakeTransport();
  const events: ProtocolDiagnostic[] = [];
  const transport = new ProtocolDiagnosticTransport(raw, (event) => events.push(event));

  raw.receive({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "computer_shell", arguments: { command: "private-value" } },
  } as JSONRPCMessage);
  await transport.send({
    jsonrpc: "2.0",
    id: 42,
    error: { code: -32000, message: "MCP server is not initialized" },
  } as JSONRPCMessage);

  assert.equal(events[0]?.event, "pre_initialization_request");
  assert.equal(events[0]?.pre_initialization_request, true);
  assert.equal(events[0]?.method, "tools/call");
  assert.equal(events[0]?.tool_name, "computer_shell");
  assert.equal(events[0]?.initialization_state_before, "not_initialized");
  assert.equal(events[1]?.method, "tools/call");
  assert.equal(events[1]?.tool_name, "computer_shell");
  assert.equal(events[1]?.error_source, "mcp_protocol_transport");
  assert.equal(events[1]?.response_error_code, -32000);
  assert.equal(events[1]?.initialization_state_after, "not_initialized");
  assert.doesNotMatch(JSON.stringify(events), /private-value|not initialized/);
});

test("does not treat protocol discovery before initialize as an invalid operational request", async () => {
  const raw = new FakeTransport();
  const events: ProtocolDiagnostic[] = [];
  const transport = new ProtocolDiagnosticTransport(raw, (event) => events.push(event));

  raw.receive({
    jsonrpc: "2.0",
    id: "discover-1",
    method: "server/discover",
    params: { protocolVersions: ["2026-07-28"] },
  } as JSONRPCMessage);
  await transport.send({
    jsonrpc: "2.0",
    id: "discover-1",
    result: { protocolVersion: "2026-07-28" },
  } as JSONRPCMessage);

  assert.equal(events[0]?.event, "protocol_negotiation_request");
  assert.equal(events[0]?.method, "server/discover");
  assert.equal(events[0]?.initialization_state_before, "not_initialized");
  assert.equal(events[0]?.initialization_state_after, "not_initialized");
  assert.equal(events[0]?.pre_initialization_request, undefined);
  assert.equal(events[1]?.method, "server/discover");
  assert.doesNotMatch(JSON.stringify(events), /2026-07-28/);
});

test("preserves initialized state when a duplicate initialize is rejected", async () => {
  const raw = new FakeTransport();
  const events: ProtocolDiagnostic[] = [];
  const transport = new ProtocolDiagnosticTransport(raw, (event) => events.push(event));

  raw.receive({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} } as JSONRPCMessage);
  await transport.send({ jsonrpc: "2.0", id: 1, result: {} } as JSONRPCMessage);
  raw.receive({ jsonrpc: "2.0", method: "notifications/initialized" } as JSONRPCMessage);
  raw.receive({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} } as JSONRPCMessage);
  await transport.send({
    jsonrpc: "2.0",
    id: 2,
    error: { code: -32600, message: "already initialized" },
  } as JSONRPCMessage);

  assert.equal(events.at(-1)?.response_error_code, -32600);
  assert.equal(events.at(-1)?.initialization_state_after, "initialized");
});

test("does not disrupt the real MCP initialize and tool-call lifecycle", async () => {
  const events: ProtocolDiagnostic[] = [];
  const server = new McpServer({ name: "protocol-diagnostics-test", version: "1" });
  server.registerTool(
    "probe",
    { title: "Probe", description: "Protocol diagnostics test", inputSchema: z.object({}) },
    async () => ({ content: [{ type: "text", text: "ok" }] }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "protocol-diagnostics-client", version: "1" });
  await server.connect(instrumentMcpProtocol(server, serverTransport, (event) => events.push(event)));

  try {
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "probe", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.ok(events.some((event) => event.method === "initialize" && event.event === "rpc_received"));
    assert.ok(events.some((event) => event.method === "initialize" && event.event === "rpc_sent"));
    assert.ok(events.some((event) => event.method === "notifications/initialized" && event.initialization_state_after === "initialized"));
    assert.ok(events.some((event) => event.event === "server_initialized_callback"));
    assert.ok(events.some((event) => event.method === "tools/call" && event.initialization_state_before === "initialized"));
  } finally {
    await client.close();
    await server.close();
  }
});
