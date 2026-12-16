import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

async function connectClient(dataDir: string, extraEnv: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/index.js")],
    cwd: process.cwd(),
    env: {
      ...(process.env as Record<string, string>),
      CODEPILOT_DATA_DIR: dataDir,
      CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS: "0",
      ...extraEnv,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "agent-intelligence-protocol-test", version: "0.1.0" });
  await client.connect(transport);
  return { client, transport };
}

test("MCP protocol exposes agent_prepare_task and agent_skill_read with safe read-only behavior", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-ai-proto-"));
  const { client } = await connectClient(join(scratch, "data"));
  try {
    const instructions = client.getInstructions() ?? "";
    assert.match(instructions, /agent_prepare_task/);
    assert.match(instructions, /agent_skill_read/);

    const { tools } = await client.listTools();
    const prepareTool = tools.find((t) => t.name === "agent_prepare_task");
    const readTool = tools.find((t) => t.name === "agent_skill_read");
    assert.ok(prepareTool, "agent_prepare_task should be registered");
    assert.ok(readTool, "agent_skill_read should be registered");
    assert.equal(prepareTool.annotations?.readOnlyHint, true);
    assert.equal(prepareTool.annotations?.destructiveHint, false);
    assert.equal(readTool.annotations?.readOnlyHint, true);
    assert.equal(readTool.annotations?.destructiveHint, false);

    const flutterCall = await client.callTool({
      name: "agent_prepare_task",
      arguments: { goal: "幫我修復這個 Flutter 專案的同步問題。" },
    });
    assert.equal(flutterCall.isError, undefined);
    const flutter = flutterCall.structuredContent as {
      ok: boolean;
      task: { profile: string };
      skills: Array<{ id: string; load: string; available: boolean }>;
      recommended_tools: string[];
    };
    assert.equal(flutter.ok, true);
    assert.equal(flutter.task.profile, "deep");
    assert.deepEqual(
      flutter.skills.filter((s) => s.load === "required").map((s) => s.id).sort(),
      ["systematic-debugging", "test-driven-development", "verification-before-completion"],
    );
    assert.equal(flutter.recommended_tools[0], "workspace_list");

    const simpleCall = await client.callTool({
      name: "agent_prepare_task",
      arguments: { goal: "把設定頁儲存按鈕的文字改成「確認」" },
    });
    assert.equal(simpleCall.isError, undefined);
    const simple = simpleCall.structuredContent as {
      task: { profile: string };
      skills: Array<{ id: string; load: string }>;
    };
    assert.equal(simple.task.profile, "fast");
    assert.equal(simple.skills.filter((s) => s.load === "required").length, 0);

    const skillList = await client.callTool({
      name: "agent_skill_read",
      arguments: {},
    });
    assert.equal(skillList.isError, undefined);
    const listed = skillList.structuredContent as { ok: boolean; catalog_available: boolean; skills: unknown[] };
    assert.equal(listed.ok, true);
    assert.equal(listed.catalog_available, true);
    assert.equal(listed.skills.length, 6);

    const skillRead = await client.callTool({
      name: "agent_skill_read",
      arguments: { skill_id: "systematic-debugging" },
    });
    assert.equal(skillRead.isError, undefined);
    const loaded = skillRead.structuredContent as { ok: boolean; verified: boolean; content: string };
    assert.equal(loaded.ok, true);
    assert.equal(loaded.verified, true);
    assert.match(loaded.content, /root cause/i);

    const badRead = await client.callTool({
      name: "agent_skill_read",
      arguments: { skill_id: "systematic-debugging", file: "../LICENSE" },
    });
    assert.equal(badRead.isError, true);
  } finally {
    await client.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("CODEPILOT_AGENT_INTELLIGENCE=0 disables agent intelligence tools and instructions cleanly", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-ai-off-"));
  const { client } = await connectClient(join(scratch, "data"), {
    CODEPILOT_AGENT_INTELLIGENCE: "0",
  });
  try {
    const instructions = client.getInstructions() ?? "";
    assert.doesNotMatch(instructions, /agent_prepare_task/);

    const { tools } = await client.listTools();
    assert.equal(tools.some((t) => t.name === "agent_prepare_task"), false);
    assert.equal(tools.some((t) => t.name === "agent_skill_read"), false);
  } finally {
    await client.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
