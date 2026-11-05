import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve("dist/index.js")],
  cwd: process.cwd(),
  stderr: "inherit",
});
const client = new Client({ name: "codepilot-smoke", version: "0.1.0" });
try {
  await client.connect(transport);
  const listing = await client.listTools();
  const call = await client.callTool({ name: "hello", arguments: { name: "smoke" } });
  process.stdout.write(`${JSON.stringify({ tools: listing.tools.map(({ name, description }) => ({ name, description })), hello: call }, null, 2)}\n`);
} finally {
  await client.close();
}
