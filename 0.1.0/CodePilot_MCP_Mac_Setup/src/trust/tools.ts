import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { nativeFileWriteInstructions } from "../approval-routing.js";
import { centralTrust } from "./manager.js";
import type { AdapterManager } from "../mcp-adapters/manager.js";
import { listProjectMetadata } from "../workspace/registry.js";
import { fileURLToPath } from "node:url";
import { startTrustUi } from "./local-ui.js";
import { spawn } from "node:child_process";
import { discoverTrustAccounts } from "./connected-accounts.js";
import { discoverOracleProfile } from "../oracle/profile.js";
import { classifyErrorSource } from "../error-attribution.js";
export function registerTrustTools(
  server: McpServer,
  adapters: AdapterManager,
) {
  const stop = async () => {
    await Promise.allSettled(
      (await listProjectMetadata()).map((p) =>
        adapters.emergency(p.project_id),
      ),
    );
  };
  server.registerTool(
    "trust_status",
    {
      title: "Inspect centralized trust status and audit log",
      description:
        "Read-only query of the persistent local central trust mode, active scope, and metadata-only audit events. Never modifies trust grants, revokes access, or opens local UI.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        action: z.enum(["status", "audit"]).default("status"),
        after: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(100),
      }),
    },
    async ({ action, after, limit }) => {
      try {
        const data = action === "audit" ? centralTrust.audit(after, limit) : centralTrust.query();
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ ok: true, data }) },
          ],
          structuredContent: { ok: true, data },
        };
      } catch (e) {
        const code =
          e instanceof Error && /^TRUST_[A-Z_]+$/.test(e.message)
            ? e.message
            : "TRUST_MANAGEMENT_FAILED";
        const error = { code, ...classifyErrorSource(code, { domain: "trust" }) };
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: false, error }),
            },
          ],
          structuredContent: { ok: false, error },
          isError: true,
        };
      }
    },
  );
  server.registerTool(
    "trust_manage",
    {
      title: "Centralized trust and Emergency Stop",
      description:
        "Manage the persistent local device/user/account-bound authority shared by Workspace, Postman, Git, Terminal, Chrome, Computer Use and adapters; revoke, trigger emergency-stop, or open the local owner Trust UI (prefer trust_status for read-only checks, also supported here for compatibility). Global Full Trust covers local projects and connected services without per-operation approval; enable/expand/resume requires the local UI with native owner authentication, never an MCP argument. Revocation invalidates pending approvals and running leases. " + nativeFileWriteInstructions,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        action: z.enum([
          "status",
          "audit",
          "revoke",
          "emergency_stop",
          "local_ui",
        ]),
        after: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(200).default(100),
      }),
    },
    async ({ action, after, limit }) => {
      try {
        let data: unknown;
        if (action === "audit") data = centralTrust.audit(after, limit);
        else if (action === "local_ui") {
          const ui = await startTrustUi({ accounts: discoverTrustAccounts, oracleProfiles: async () => [await discoverOracleProfile()], onEmergency: stop });
          if (process.platform === "darwin") spawn("/usr/bin/open", [ui.url], { stdio: "ignore" }).unref();
          else if (process.platform === "win32") spawn("rundll32.exe", ["url.dll,FileProtocolHandler", ui.url], { stdio: "ignore", windowsHide: true }).unref();
          else { await ui.close(); throw Error("TRUST_NATIVE_AUTH_PLATFORM_UNSUPPORTED"); }
          data = {
            opened: true,
            expires_in_seconds: 900,
            local_command:
              "node " +
              fileURLToPath(
                new URL("../../scripts/codepilot.mjs", import.meta.url),
              ) +
              " cli trust ui",
            enable: "requires_local_owner_presence",
            native_auth: process.platform === "win32"
              ? "Windows Hello, the current account password, or local UAC consent for global Full Trust"
              : process.platform === "darwin"
                ? "macOS Touch ID / Apple Watch / user password; never bypassed"
                : "Native owner authentication required; never bypassed",
          };
        } else {
          if (action === "revoke") {
            centralTrust.revoke();
            await stop();
          }
          if (action === "emergency_stop") {
            centralTrust.emergencyStop();
            await stop();
          }
          data = centralTrust.query();
        }
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ ok: true, data }) },
          ],
          structuredContent: { ok: true, data },
        };
      } catch (e) {
        const code =
          e instanceof Error && /^TRUST_[A-Z_]+$/.test(e.message)
            ? e.message
            : "TRUST_MANAGEMENT_FAILED";
        const error = { code, ...classifyErrorSource(code, { domain: "trust" }) };
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ok: false, error }),
            },
          ],
          structuredContent: { ok: false, error },
          isError: true,
        };
      }
    },
  );
}
