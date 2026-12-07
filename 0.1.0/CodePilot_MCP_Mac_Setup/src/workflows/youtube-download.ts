import type { McpServer } from "@modelcontextprotocol/server";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function registerYoutubeDownloadWorkflow(server: McpServer) {
  server.registerTool("youtube_download_workflow", {
    title: "YouTube Download / YouTube 影音下載",
    description: "Call FIRST for general YouTube download, audio extraction, channel or playlist listing, URL lists and retrying downloads. Returns the installed standalone skill and script paths. It does not download, access user files, or grant permissions. Execute via the authorized local Terminal. For a full BBC pipeline, the BBC Skill calls this workflow only for its claimed DOWNLOAD-stage Video ID; it does not run a second discovery or edit BBC ledgers.",
    annotations: {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
    inputSchema: {},
  }, async () => {
    const base = new URL("../../skills/youtube-download/", import.meta.url);
    const result = {ok:true, skill:"youtube-download", skillVersion:"1.0.0",
      skillPath:fileURLToPath(new URL("SKILL.md",base)),
      workflowPath:fileURLToPath(new URL("workflow.py",base)),
      pythonExecutable:process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3"),
      dependencyCheck:"check-tools",
      workflow:await readFile(new URL("SKILL.md",base),"utf8")};
    return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
  });
}
