import { inputRequired, inputResponse, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const key = "reasoning_probe_answer";
const challenge = "Return only the decimal integer equal to 17 multiplied by 19.";
const expected = "323";

/** Diagnostic only. No external calls, user data, credentials or durable writes. */
export function registerReasoningBridgeProbe(server: McpServer) {
  server.registerTool("reasoning_bridge_probe", {
    title: "Inspect ChatGPT Reasoning Bridge Capability",
    description: "Test the connected MCP client's declared sampling capability and, only in sample mode, request one fixed harmless arithmetic completion through MCP input_required. This does not test background wake-up or authorize any action.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { mode: z.enum(["capabilities", "sample"]).default("capabilities") },
  }, async ({ mode }, ctx) => {
    // Modern clients declare capabilities per request; legacy clients negotiate at initialization.
    const envelope = ctx.mcpReq.envelope as { protocolVersion?: string; clientCapabilities?: { sampling?: unknown } } | undefined;
    const capabilities = envelope?.clientCapabilities ?? server.server.getClientCapabilities();
    const sampling = capabilities?.sampling != null;
    const base = {
      protocol_version: envelope?.protocolVersion ?? null,
      capability_source: envelope?.clientCapabilities ? "request_envelope" : "legacy_handshake",
      sampling_advertised: sampling,
      background_wakeup_tested: false,
    };
    const report = (status: string, extra: Record<string, unknown> = {}) => {
      const data = { ...base, status, ...extra };
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
    };
    if (mode === "capabilities") return report("CAPABILITY_REPORT");
    if (!sampling) return report("SAMPLING_NOT_ADVERTISED");
    const response = inputResponse(ctx.mcpReq.inputResponses, key);
    if (response.kind === "missing") {
      // SDK 2.x provides the legacy sampling shim and modern MRTR path.
      return inputRequired({
        inputRequests: {
          [key]: inputRequired.createMessage({
            messages: [{ role: "user", content: { type: "text", text: challenge } }],
            maxTokens: 32,
          }),
        },
      });
    }
    if (response.kind !== "sampling") return report("UNEXPECTED_RESPONSE_KIND");
    const result = response.result;
    const content = Array.isArray(result.content) ? result.content : [result.content];
    const answer = content.length === 1 && content[0]?.type === "text" ? content[0].text.trim() : "";
    return report(answer === expected && result.role === "assistant" ? "SAMPLE_VERIFIED" : "SAMPLE_MISMATCH", {
      model_reported: result.model,
      answer_matches: answer === expected,
      assistant_role: result.role === "assistant",
    });
  });
}
