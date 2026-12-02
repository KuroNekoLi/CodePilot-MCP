import type { McpServer } from "@modelcontextprotocol/server";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function registerLearningContentWorkflow(server: McpServer) {
  server.registerTool("learning_content_workflow", {
    title: "Generate English learning material from SRT / 製作英文學習教材",
    description: "Call FIRST whenever asked to turn .srt subtitles into English lessons, 英文學習教材, 製作教學, 單字片語文法教材, or English Learning Player .learning.json. Returns the installed versioned Learning Content Generation Skill and exact local paths, without relying on prior chats or ZIP upload. Read all instructions, use existing authorized computer_shell to run the bundled canonical kit, read every chunk, author and substantively review language, assemble, publish and validate. This discovery tool itself does not access user subtitles, grant permission or generate content.",
    annotations: {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
    inputSchema: {},
  }, async () => {
    const base = new URL("../../skills/learning-content/", import.meta.url);
    const workflow = await readFile(new URL("WORKFLOW.md", base), "utf8");
    const provenance = JSON.parse(await readFile(new URL("PROVENANCE.json", base), "utf8"));
    const result = {ok:true, skill:"learning-content-generation", skillVersion:"1.0", kit:provenance,
      workflowPath:fileURLToPath(new URL("workflow.py", base)),
      kitPath:fileURLToPath(new URL("chatgpt-learning-kit/learning_kit.py", base)),
      candidateContractPath:fileURLToPath(new URL("chatgpt-learning-kit/candidate-contract.json", base)),
      skillPath:fileURLToPath(new URL("chatgpt-learning-kit/SKILL.md", base)),
      workflow};
    return {content:[{type:"text" as const,text:JSON.stringify(result)}],structuredContent:result};
  });
}
