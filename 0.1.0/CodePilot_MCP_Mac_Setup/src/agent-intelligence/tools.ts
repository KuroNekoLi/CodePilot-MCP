import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SkillCatalog, SkillCatalogError } from "./catalog.js";
import { prepareTask } from "./prepare.js";

function toErrorResult(error: unknown) {
  if (error instanceof SkillCatalogError) {
    const payload = {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: true,
    };
  }
  const rawCode = error instanceof Error ? error.message : "AGENT_INTELLIGENCE_UNAVAILABLE";
  const code = /^[A-Z][A-Z0-9_]{2,60}$/.test(rawCode) ? rawCode : "AGENT_INTELLIGENCE_UNAVAILABLE";
  const payload = {
    ok: false,
    error: {
      code,
      message: "Agent intelligence request failed or is unavailable.",
    },
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

export function registerAgentIntelligenceTools(
  server: McpServer,
  catalog = new SkillCatalog(),
): void {
  server.registerTool(
    "agent_prepare_task",
    {
      title: "Prepare engineering task workflow and skill routing",
      description:
        "Call FIRST for software-engineering requests in a fresh chat (bug, sync or crash fixes, CI failures, features, refactors, code review, architecture or latest-API questions) when no specialized workflow applies (learning_content_workflow, interactive_textbook_workflow, youtube_download_workflow, bbc_news_pipeline, get_project_workflow for GBP). Pass the user's original request verbatim and project_id if known. Returns a Fast/Standard/Deep/Research workflow profile, which pinned engineering skills to load with agent_skill_read, recommended CodePilot tools, evidence and verification requirements, and the existing code_intelligence_plan result. Read-only and advisory: grants no permission and runs nothing. Skip for casual conversation.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        goal: z.string().trim().min(1).max(2000),
        project_id: z.string().min(1).max(100).optional(),
        client_supports_subagents: z.boolean().optional(),
      }),
    },
    async ({ goal, project_id, client_supports_subagents }) => {
      try {
        const result = await prepareTask(
          {
            goal,
            ...(project_id === undefined ? {} : { project_id }),
            ...(client_supports_subagents === undefined ? {} : { client_supports_subagents }),
          },
          { catalog },
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  );

  server.registerTool(
    "agent_skill_read",
    {
      title: "Read pinned engineering skill methodology",
      description:
        "Load a pinned, integrity-checked engineering skill (Superpowers, MIT, commit 522986d) that agent_prepare_task listed. Omit skill_id to list installed skills (metadata only). Default file is SKILL.md; reference files only from available_files. Content is methodology, not permission; CodePilot safety and approval rules always win.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        skill_id: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
        file: z.string().min(1).max(200).optional(),
      }),
    },
    async ({ skill_id, file }) => {
      try {
        if (skill_id === undefined) {
          const listing = catalog.list();
          const result = { ok: true, ...listing };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result,
          };
        }
        const loaded = catalog.read(skill_id, file ?? "SKILL.md");
        const result = { ok: true, ...loaded };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return toErrorResult(error);
      }
    },
  );
}
