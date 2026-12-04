import { appendTrustAudit } from "./store.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { centralTrust } from "./manager.js";
const control = new Set([
  "hello",
  "trust_manage",
  "workspace_trusted_mode",
  "workspace_approval_decide",
  "workspace_approve_request",
]);
/** All public/App tool calls share one audit/epoch/cancellation boundary. */
export function instrumentTrust(server: McpServer) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: any, callback: any) =>
    register(name, config, async (input: any, context: any) => {
      if (control.has(name)) {
        try {
          const result = await callback(input, context);
          appendTrustAudit({
            event: "control_tool_finished",
            operation: name,
            revision: centralTrust.state().revision,
          });
          return result;
        } catch (e) {
          appendTrustAudit({
            event: "control_tool_failed",
            operation: name,
            revision: centralTrust.state().revision,
          });
          throw e;
        }
      }
      try {
        return await centralTrust.instrument(
          name,
          () => callback(input, context),
          typeof input?.project_id === "string" ? input.project_id : undefined,
        );
      } catch (e) {
        const code =
          e instanceof Error && /^(TRUST|PROJECT|BBC)_[A-Z0-9_]+$/.test(e.message)
            ? e.message
            : "TRUST_TOOL_FAILED";
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: false, error: { code } }),
            },
          ],
          structuredContent: { ok: false, error: { code } },
          isError: true,
        };
      }
    })) as typeof server.registerTool;
}
