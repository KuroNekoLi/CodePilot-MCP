import assert from "node:assert/strict";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/server";
import { registerReasoningBridgeProbe } from "./reasoning-bridge-probe.js";

function fixture(capabilities?: object) {
  const server = new McpServer({ name: "probe-test", version: "1" });
  let invoke!: (input: any, ctx: any) => Promise<any>;
  server.registerTool = ((_name: string, _config: unknown, handler: typeof invoke) => {
    invoke = handler;
  }) as typeof server.registerTool;
  registerReasoningBridgeProbe(server);
  return (mode: "capabilities" | "sample", inputResponses?: object) =>
    invoke({ mode }, { mcpReq: { envelope: { protocolVersion: "2026-07-28", clientCapabilities: capabilities ?? {} }, inputResponses } });
}

test("capability report does not request input", async () => {
  const r = await fixture({ sampling: {} })("capabilities");
  assert.equal(r.structuredContent.status, "CAPABILITY_REPORT");
  assert.equal(r.structuredContent.sampling_advertised, true);
  assert.equal(r.structuredContent.background_wakeup_tested, false);
});
test("missing sampling capability fails closed", async () => {
  const r = await fixture()("sample");
  assert.equal(r.structuredContent.status, "SAMPLING_NOT_ADVERTISED");
});
test("advertised capability returns one MRTR sampling request", async () => {
  const r = await fixture({ sampling: {} })("sample");
  assert.equal(r.resultType, "input_required");
  assert.deepEqual(Object.keys(r.inputRequests), ["reasoning_probe_answer"]);
  assert.equal(r.inputRequests.reasoning_probe_answer.method, "sampling/createMessage");
});
test("valid client response is checked; incorrect response is not success", async () => {
  const call = fixture({ sampling: {} });
  for (const [text, status] of [["323", "SAMPLE_VERIFIED"], ["324", "SAMPLE_MISMATCH"]] as const) {
    const r = await call("sample", { reasoning_probe_answer: { role: "assistant", model: "fixture-model", content: { type: "text", text } } });
    assert.equal(r.structuredContent.status, status);
    assert.equal(r.structuredContent.model_reported, "fixture-model");
  }
});
