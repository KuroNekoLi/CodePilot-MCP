import type { McpServer } from "@modelcontextprotocol/server";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function registerInteractiveTextbookWorkflow(server: McpServer) {
  server.registerTool("interactive_textbook_workflow", {
    title: "Interactive Technical Textbook Generation / 互動技術電子書",
    description: "Call FIRST when creating or updating interactive technical textbooks, 互動電子書, 技術教材出版. Returns the installed versioned workflow, schema and executable publisher paths. Discovery only: no user data access, no permission grant, no generation or deployment. Use authorized Terminal and existing project safeguards.",
    annotations: {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
    inputSchema: {},
  }, async () => {
    const base = new URL("../../skills/interactive-textbook/", import.meta.url);
    const skill = await readFile(new URL("SKILL.md", base), "utf8");
    const data = {ok:true, skill:"interactive-technical-textbook", skillVersion:"1.0.0", adapter:"nia-v1",
      skillPath:fileURLToPath(new URL("SKILL.md",base)),
      buildPath:fileURLToPath(new URL("build.mjs",base)),
      schemaPath:fileURLToPath(new URL("content.schema.json",base)),
      verifyPath:fileURLToPath(new URL("verify.mjs",base)),
      servePath:fileURLToPath(new URL("serve.mjs",base)),
      researchPath:fileURLToPath(new URL("UPSTREAM_RESEARCH.md",base)), workflow:skill};
    return {content:[{type:"text" as const,text:JSON.stringify(data)}],structuredContent:data};
  });
}
