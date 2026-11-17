import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unwrapPostman } from "../adapters/postman-shapes.js";
/** Local owner UI inventory; only authenticated ID is returned, never tokens. */
export async function discoverTrustAccounts(): Promise<
  Array<{ provider: "postman"; account_id: string }>
> {
  let command = process.env.CODEPILOT_POSTMAN_COMMAND,
    args: string[] = [];
  if (command) {
    const parsed = JSON.parse(process.env.CODEPILOT_POSTMAN_ARGS_JSON ?? "[]");
    if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string"))
      throw Error("POSTMAN_CONFIG_INVALID");
    args = parsed;
  } else {
    const entry = fileURLToPath(
      new URL(
        "../../../../tools/postman-mcp/node_modules/@postman/postman-mcp-server/dist/src/index.js",
        import.meta.url,
      ),
    );
    if (process.platform !== "darwin" || !existsSync(entry)) return [];
    command = "/bin/bash";
    args = [
      fileURLToPath(new URL("../../scripts/postman-macos.sh", import.meta.url)),
    ];
  }
  const client = new Client({
      name: "codepilot-local-trust-inventory",
      version: "1",
    }),
    transport = new StdioClientTransport({
      command,
      args,
      env: {
        ...getDefaultEnvironment(),
        ...(process.env.POSTMAN_API_KEY
          ? { POSTMAN_API_KEY: process.env.POSTMAN_API_KEY }
          : {}),
      },
      stderr: "pipe",
    });
  transport.stderr?.on("data", () => {});
  try {
    await client.connect(transport, { timeout: 15000 });
    const listed = await client.listTools(undefined, { timeout: 10000 });
    if (!listed.tools.some((t) => t.name === "getAuthenticatedUser")) return [];
    const result = await client.callTool(
      { name: "getAuthenticatedUser", arguments: {} },
      { timeout: 10000 },
    );
    if (result.isError) return [];
    const raw =
      result.structuredContent ??
      JSON.parse(result.content.find((c) => c.type === "text")?.text ?? "null");
    if (!raw || typeof raw !== "object") return [];
    const data = unwrapPostman(raw as Record<string, unknown>),
      user = (data.user ?? data) as Record<string, unknown>;
    const id = String(user.id ?? "");
    return /^\d+$/.test(id) ? [{ provider: "postman", account_id: id }] : [];
  } catch {
    return [];
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
