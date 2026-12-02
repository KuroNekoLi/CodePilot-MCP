import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Script } from "node:vm";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { approvePatch, getPatchPreview, previewCodePatch } from "./patch/proposals.js";
import { approveProjectRegistration } from "./workspace/registry.js";
import { buildDockerRunArgs } from "./runner/docker-runner.js";
import { SerenaReadAdapter } from "./adapters/serena.js";
import { ScopedMcpAdapter } from "./adapters/scoped-mcp.js";
import { connectCodebaseMemory, indexApprovedProject } from "./adapters/codebase-memory.js";
import { isPathWithinJetBrainsProject } from "./adapters/jetbrains.js";
import { redactIdeText, sanitizeIdeData } from "./adapters/ide-sessions.js";

test("JetBrains accepts project files and rejects parent or sibling paths", () => {
  assert.equal(isPathWithinJetBrainsProject("/project", "/project"), true);
  assert.equal(isPathWithinJetBrainsProject("/project", "/project/src/File.java"), true);
  assert.equal(isPathWithinJetBrainsProject("/project", "/project-other/File.java"), false);
  assert.equal(isPathWithinJetBrainsProject("/project", "/project/../outside/File.java"), false);
});

test("IDE output masks credentials and structured environment values", () => {
  const log = "Authorization: Bearer abcdefghijklmnop\npassword: testing123\nsecretKey: 1234567890\nCaused by: java.lang.IllegalStateException: missing bean";
  const redacted = redactIdeText(log);
  assert.doesNotMatch(redacted, /abcdefghijklmnop|testing123|1234567890/);
  assert.match(redacted, /Caused by: java.lang.IllegalStateException/);
  assert.deepEqual(sanitizeIdeData({ environment: { PASSWORD: "testing123" }, token: "abcdefgh", output: log }), { environment: "[REDACTED]", token: "[REDACTED]", output: redacted });
});

test("MCP stdio scopes files, approves patches, and resumes persisted tasks", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-mcp-contract-"));
  const priorDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  await writeFile(join(scratch, "sample.txt"), "approved read\n");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/index.js")],
    cwd: process.cwd(),
    env: { ...process.env as Record<string, string>, CODEPILOT_DATA_DIR: join(scratch, "data"), CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS: "0" },
    stderr: "pipe",
  });
  const client = new Client({ name: "codepilot-contract-test", version: "0.1.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const toolNames = tools.map((tool) => tool.name);
    const learning = tools.find(tool => tool.name === "learning_content_workflow");
    assert.ok(learning, "fresh client discovers the learning skill");
    assert.equal(learning.annotations?.readOnlyHint, true);
    const skill = await client.callTool({name:"learning_content_workflow", arguments:{}});
    assert.equal(skill.isError, undefined);
    const skillResult = skill.structuredContent as {ok:boolean;skillVersion:string;kit:{distribution:string};workflow:string;workflowPath:string};
    assert.equal(skillResult.ok,true);
    assert.equal(skillResult.kit.distribution,"1.2");
    assert.match(skillResult.workflow,/EVERY chunk/);
    assert.match(skillResult.workflow,/review\.json/);
    assert.match(await readFile(skillResult.workflowPath,"utf8"),/reviewDigestMismatch/);

    for (const required of ["workspace_register", "workspace_approval_decide", "workspace_list", "workspace_trusted_mode", "file_read", "code_change_set", "workspace_health", "fullstack_trace", "java_dependency_inspect", "jetbrains_get_run_configurations", "jetbrains_build_project", "jetbrains_execute_run_configuration", "ide_execution_list", "ide_console_read", "ide_error_summary"]) assert.ok(toolNames.includes(required), `missing tool ${required}`);
    for(const name of ["postman_approval_show","git_approval_show","change_approval_show","workspace_approval_show"]){const tool=tools.find(t=>t.name===name);assert.ok(tool);assert.equal(tool.annotations?.readOnlyHint,true);assert.equal(tool.annotations?.destructiveHint,false);}
    const registerTool = tools.find((tool) => tool.name === "workspace_register");
    assert.equal((registerTool?._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri, undefined);
    assert.equal(registerTool?._meta?.["ui/resourceUri"], undefined);
    const decisionTool = tools.find((tool) => tool.name === "workspace_approval_decide");
    assert.deepEqual((decisionTool?._meta?.ui as { visibility?: string[] } | undefined)?.visibility, ["app"]);
    assert.equal(decisionTool?._meta?.["ui/resourceUri"], undefined, "app action tools must not render a second widget");
    const uiResource = await client.readResource({ uri: "ui://codepilot/project-access-approval-v3.html" });
    const uiHtml = uiResource.contents[0];
    assert.ok(uiHtml && "text" in uiHtml);
    const uiScript = uiHtml.text.match(/<script>([\s\S]*)<\/script>/)?.[1];
    assert.equal(uiScript, await readFile(resolve("dist/project-approval-ui.js"), "utf8"), "embedded bundle must preserve dollar replacement sequences");
    assert.doesNotThrow(() => new Script(uiScript!), "served UI JavaScript must parse");
    const hello = await client.callTool({ name: "hello", arguments: { name: "MCP" } });
    assert.equal(hello.isError, undefined);
    assert.equal(hello.content[0]?.type, "text");
    if (hello.content[0]?.type !== "text") throw new Error("Expected text response");
    assert.equal(hello.content[0].text, "CodePilot MCP ready, MCP.");
    const unavailableSerena = await client.callTool({ name: "code_find", arguments: { project_id: "unknown", name_path: "LoginService.login" } });
    assert.equal(unavailableSerena.isError, true);
    assert.match(JSON.stringify(unavailableSerena.structuredContent), /SERENA_NOT_CONFIGURED/);

    const registration = await client.callTool({ name: "workspace_register", arguments: { root_path: scratch } });
    const registrationResult = registration.structuredContent as { ok: boolean; status: string; data: { registration_request_id: string; canonical_root: string } };
    assert.equal(registrationResult.ok, false);
    assert.equal(registrationResult.status, "pending_approval");
    assert.ok(registrationResult.data.registration_request_id);
    assert.equal(registrationResult.data.canonical_root, await realpath(scratch));
    const redisplay=await client.callTool({name:"workspace_approval_show",arguments:{registration_request_id:registrationResult.data.registration_request_id}});assert.equal((redisplay.structuredContent as {status:string}).status,"pending_approval");

    const projects = await client.callTool({ name: "workspace_list", arguments: {} });
    assert.deepEqual((projects.structuredContent as { data: unknown[] }).data, []);

    const project = await approveProjectRegistration(registrationResult.data.registration_request_id, "read_write");
    for (const args of [["init", "--quiet", scratch], ["-C", scratch, "config", "user.name", "CodePilot Test"], ["-C", scratch, "config", "user.email", "codepilot@example.invalid"], ["-C", scratch, "add", "sample.txt"], ["-C", scratch, "commit", "--quiet", "-m", "fixture"]]) {
      execFileSync("git", args, { stdio: "ignore", windowsHide: true });
    }
    const proposed = await client.callTool({ name: "memory_manage", arguments: {
      action: "propose", project_id: project.project_id, category: "decision", title: "Use SQLite for task records",
      body: "Task checkpoints remain in a local SQLite database with WAL enabled.", source_kind: "user", source_ref: "user-approved architecture discussion",
      confidence: 1, sensitivity: "internal", scope: "project", evidence: [{ path: "sample.txt", line_start: 1, line_end: 1, notes: "Fixture source file" }],
    } });
    assert.equal(proposed.isError, undefined);
    const memoryId = (proposed.structuredContent as { data: { memory_id: string } }).data.memory_id;
    const notYetApproved = await client.callTool({ name: "memory_query", arguments: { project_id: project.project_id, query: "SQLite task records" } });
    assert.deepEqual((notYetApproved.structuredContent as { data: { memories: unknown[] } }).data.memories, []);
    const memoryApproval = await new Promise<{ code: number | null; output: string }>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [resolve("dist/cli.js"), "memory", "approve", memoryId], {
        cwd: process.cwd(), env: { ...process.env, CODEPILOT_DATA_DIR: join(scratch, "data") }, stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolvePromise({ code, output }));
      child.stdin.end(`APPROVE MEMORY ${memoryId}\n`);
    });
    assert.equal(memoryApproval.code, 0, memoryApproval.output);
    const recalled = await client.callTool({ name: "memory_query", arguments: { project_id: project.project_id, query: "SQLite task records" } });
    const recalledEntries = (recalled.structuredContent as { data: { memories: Array<{ memory_id: string; status: string; source: { ref: string }; stale: boolean; evidence: Array<{ path: string; file_hash: string }> }> } }).data.memories;
    assert.equal(recalledEntries.length, 1);
    assert.equal(recalledEntries[0]?.memory_id, memoryId);
    assert.equal(recalledEntries[0]?.status, "approved");
    assert.equal(recalledEntries[0]?.source.ref, "user-approved architecture discussion");
    assert.equal(recalledEntries[0]?.stale, false);
    assert.equal(recalledEntries[0]?.evidence[0]?.path, "sample.txt");
    assert.match(recalledEntries[0]?.evidence[0]?.file_hash ?? "", /^[a-f0-9]{64}$/);
    const exported = await client.callTool({ name: "memory_manage", arguments: { action: "export", project_id: project.project_id } });
    assert.equal(((exported.structuredContent as { data: { memories: unknown[] } }).data.memories).length, 1);
    const backupRun = await new Promise<{ code: number | null; output: string }>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [resolve("dist/cli.js"), "memory", "backup"], {
        cwd: process.cwd(), env: { ...process.env, CODEPILOT_DATA_DIR: join(scratch, "data") }, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.on("error", reject);
      child.on("close", (code) => resolvePromise({ code, output }));
    });
    assert.equal(backupRun.code, 0, backupRun.output);
    const backupPath = (JSON.parse(backupRun.output) as { backup_file: string }).backup_file;
    assert.ok((await readFile(backupPath)).byteLength > 0);
    const secretMemory = await client.callTool({ name: "memory_manage", arguments: {
      action: "propose", project_id: project.project_id, category: "decision", title: "Unsafe credential",
      body: "Authorization: Bearer fake-secret-value-0123456789", source_kind: "user", source_ref: "user input",
      confidence: 1, sensitivity: "internal", scope: "project",
    } });
    assert.equal(secretMemory.isError, true);
    assert.match(JSON.stringify(secretMemory.structuredContent), /MEMORY_SENSITIVE_CONTENT_REJECTED/);
    const adapter = await ScopedMcpAdapter.connect(project.project_id, process.execPath, [resolve("dist/adapters/fake-upstream.js")], ["find_symbol", "find_referencing_symbols"]);
    try {
      assert.equal(adapter.hasTool("find_symbol"), true);
      assert.equal(adapter.hasTool("replace_symbol_body"), false);
      await assert.rejects(adapter.callReadTool("find_referencing_symbols", { name_path: "slow_reference" }, { timeout: 20 }), /timed out/i);
      const slowReferences = await adapter.callReadTool("find_referencing_symbols", { name_path: "slow_reference" }, { timeout: 5000 });
      assert.deepEqual(slowReferences.structuredContent, { references: [{ name_path: "slow_reference", path: "sample.txt" }] });
      const capabilities = adapter.capabilities();
      assert.ok(capabilities.some((tool) => tool.name === "replace_symbol_body"));
      const symbol = await adapter.callReadTool("find_symbol", { name_path: "LoginService.login", relative_path: "sample.txt" });
      assert.deepEqual(symbol.structuredContent, { symbol: "LoginService.login", path: "sample.txt" });
      await assert.rejects(adapter.callReadTool("find_symbol", { name_path: "LoginService.login", relative_path: "../outside.txt" }), /ADAPTER_SCOPE_DENIED/);
      await assert.rejects(adapter.callReadTool("find_symbol", { name_path: "evil" }), /ADAPTER_SCOPE_DENIED/);
      await assert.rejects(adapter.callReadTool("replace_symbol_body", { name_path: "LoginService.login", body: "unsafe" }), /UNSUPPORTED_CAPABILITY/);
    } finally {
      await adapter.close();
    }
    const modern=await SerenaReadAdapter.connect(project.project_id,process.execPath,[resolve("dist/adapters/fake-upstream.js"),"--modern-serena"]);
    try{
      const found=await modern.findSymbol("LoginService.login","sample.txt") as {result:string};
      assert.deepEqual(JSON.parse(found.result),[{name_path:"LoginService.login",relative_path:"sample.txt"}]);
      await assert.rejects(modern.findSymbol("evil"),/ADAPTER_SCOPE_DENIED/);
      await assert.rejects(modern.findSymbol("opaque"),/SERENA_RESULT_INVALID/);
      await assert.rejects(modern.findSymbol("LoginService.login","../outside.txt"),/ADAPTER_SCOPE_DENIED/);
    }finally{await modern.close();}
    const graphCommand = process.env.CODEPILOT_GRAPH_COMMAND;
    const graphArgs = process.env.CODEPILOT_GRAPH_ARGS_JSON;
      const graphInit = process.env.CODEPILOT_GRAPH_SKIP_SETTINGS_INIT;
    process.env.CODEPILOT_GRAPH_COMMAND = process.execPath;
    process.env.CODEPILOT_GRAPH_ARGS_JSON = JSON.stringify([resolve("dist/adapters/fake-upstream.js")]);
      process.env.CODEPILOT_GRAPH_SKIP_SETTINGS_INIT = "1";
    const graph = await connectCodebaseMemory(project.project_id);
    try {
      assert.equal(graph.hasTool("search_graph"), true);
      assert.equal(graph.hasTool("list_projects"), false);
      const graphResult = await graph.callReadTool("search_graph", { project: project.project_id, query: "auth flow" });
      assert.deepEqual(graphResult.structuredContent, { project: project.project_id, project_scoped: true, cache_scoped: true });
      const failedIndexer = {
        callApprovedIndexer: async () => ({ content: [], structuredContent: { status: "error", reason: "over_memory_budget" } }),
      } as unknown as ScopedMcpAdapter;
      await assert.rejects(indexApprovedProject(failedIndexer, project.project_id), /CODEGRAPH_INDEX_FAILED:over_memory_budget/);
    } finally {
      await graph.close();
      if (graphCommand === undefined) delete process.env.CODEPILOT_GRAPH_COMMAND;
      else process.env.CODEPILOT_GRAPH_COMMAND = graphCommand;
      if (graphArgs === undefined) delete process.env.CODEPILOT_GRAPH_ARGS_JSON;
      else process.env.CODEPILOT_GRAPH_ARGS_JSON = graphArgs;
        if (graphInit === undefined) delete process.env.CODEPILOT_GRAPH_SKIP_SETTINGS_INIT;
        else process.env.CODEPILOT_GRAPH_SKIP_SETTINGS_INIT = graphInit;
    }
    const routedEnv = {
      ...process.env as Record<string, string>,
      CODEPILOT_DATA_DIR: join(scratch, "data"),
      CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS: "0",
      CODEPILOT_SERENA_COMMAND: process.execPath,
      CODEPILOT_SERENA_ARGS_JSON: JSON.stringify([resolve("dist/adapters/fake-upstream.js")]),
      CODEPILOT_GRAPH_COMMAND: process.execPath,
      CODEPILOT_GRAPH_ARGS_JSON: JSON.stringify([resolve("dist/adapters/fake-upstream.js")]),
        CODEPILOT_GRAPH_SKIP_SETTINGS_INIT: "1",
    };
    const routedTransport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/index.js")], cwd: process.cwd(), env: routedEnv, stderr: "pipe" });
    const routedClient = new Client({ name: "codepilot-routed-adapter-test", version: "0.1.0" });
    try {
      await routedClient.connect(routedTransport);
      const found = await routedClient.callTool({ name: "code_find", arguments: { project_id: project.project_id, name_path: "LoginService.login", relative_path: "sample.txt" } });
      assert.equal(found.isError, undefined);
      assert.deepEqual((found.structuredContent as { data: unknown }).data, { symbol: "LoginService.login", path: "sample.txt" });
      const impact = await routedClient.callTool({ name: "code_impact", arguments: { project_id: project.project_id, name_path: "LoginService.login", relative_path: "sample.txt" } });
      assert.equal(impact.isError, undefined);
      const inspected = await routedClient.callTool({ name: "code_inspect", arguments: { project_id: project.project_id, mode: "references", name_path: "LoginService.login", relative_path: "sample.txt" } });
      assert.equal(inspected.isError, undefined);
      const graphSearch = await routedClient.callTool({ name: "code_graph_search", arguments: { project_id: project.project_id, query: "auth flow" } });
      assert.equal(graphSearch.isError, undefined);
      assert.deepEqual((graphSearch.structuredContent as { data: { results: unknown } }).data.results, { project: project.project_id, project_scoped: true, cache_scoped: true });
    } finally {
      await routedClient.close();
    }
    const file = await client.callTool({ name: "file_read", arguments: { project_id: project.project_id, path: "sample.txt" } });
    assert.equal(file.isError, undefined);
    assert.deepEqual((file.structuredContent as { data: { lines: string[] } }).data.lines, ["approved read", ""]);
    const eventRecall = await client.callTool({ name: "memory_query", arguments: { project_id: project.project_id, query: "file_read" } });
    assert.ok(((eventRecall.structuredContent as { data: { events: unknown[] } }).data.events).length > 0);

    const initial = await readFile(join(scratch, "sample.txt"), "utf8");
    const fileHash = createHash("sha256").update(initial, "utf8").digest("hex");
    const preview = await client.callTool({ name: "code_patch", arguments: {
      action: "preview", project_id: project.project_id, path: "sample.txt", expected_file_hash: fileHash,
      search_text: "approved read", replacement_text: "patched by approved change",
    } });
    assert.equal(preview.isError, undefined);
    const previewData = (preview.structuredContent as { data: { proposal_id: string; diff: string } }).data;
    assert.match(previewData.diff, /patched by approved change/);
    const withoutApproval = await client.callTool({ name: "code_patch", arguments: {
      action: "apply", proposal_id: previewData.proposal_id, approval_id: "not-approved",
    } });
    assert.equal(withoutApproval.isError, true);

    const approval = await approvePatch(previewData.proposal_id);
    const applied = await client.callTool({ name: "code_patch", arguments: {
      action: "apply", proposal_id: previewData.proposal_id, approval_id: approval.approval_id,
    } });
    assert.equal(applied.isError, undefined);
    assert.equal(await readFile(join(scratch, "sample.txt"), "utf8"), "patched by approved change\n");

    const updatedText = await readFile(join(scratch, "sample.txt"), "utf8");
    const updatedHash = createHash("sha256").update(updatedText, "utf8").digest("hex");
    const staleProposal = await previewCodePatch({
      project_id: project.project_id, path: "sample.txt", expected_file_hash: updatedHash,
      search_text: "patched by approved change", replacement_text: "stale update",
    });
    await writeFile(join(scratch, "sample.txt"), "external concurrent edit\n");
    await assert.rejects(getPatchPreview(staleProposal.proposal_id), /STALE_FILE_HASH/);
    await assert.rejects(previewCodePatch({
      project_id: project.project_id, path: "sample.txt", expected_file_hash: updatedHash,
      search_text: "external concurrent edit", replacement_text: "Authorization: Bearer fake-secret-value-0123456789",
    }), /SECRET_LEAK_PREVENTED/);

    const started = await client.callTool({ name: "task_begin", arguments: {
      project_id: project.project_id, goal: "Patch the sample and verify the saved checkpoint", mode: "implement",
    } });
    assert.equal(started.isError, undefined);
    const task = (started.structuredContent as { data: { task_id: string; head: string | null; context_capsule: { decisions: Array<{ memory_id: string }>; estimated: boolean; estimated_tokens: number } } }).data;
    assert.ok(task.head);
    assert.equal(task.context_capsule.decisions[0]?.memory_id, memoryId);
    assert.equal(task.context_capsule.estimated, true);
    assert.ok(task.context_capsule.estimated_tokens < 3000);
    const blocked = await client.callTool({ name: "task_update", arguments: {
      project_id: project.project_id, task_id: task.task_id, state: "BLOCKED",
      summary: "Waiting for token=secret-token-0123456789",
      next_action: "Wait for the isolated runner to become available.",
    } });
    assert.equal(blocked.isError, undefined);
    await client.close();

    const resumedClient = new Client({ name: "codepilot-restart-contract-test", version: "0.1.0" });
    const resumedTransport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/index.js")],
      cwd: process.cwd(),
      env: { ...process.env as Record<string, string>, CODEPILOT_DATA_DIR: join(scratch, "data"), CODEPILOT_MCP_PROTOCOL_DIAGNOSTICS: "0" },
      stderr: "pipe",
    });
    try {
      await resumedClient.connect(resumedTransport);
      const resumed = await resumedClient.callTool({ name: "task_resume", arguments: { project_id: project.project_id } });
      assert.equal(resumed.isError, undefined);
      const checkpoint = (resumed.structuredContent as { data: { task_id: string; state: string; stale: boolean; next_action: string | null; context_capsule: { decisions: Array<{ memory_id: string }> }; events: Array<{ payload: { summary?: string } }> } }).data;
      assert.equal(checkpoint.task_id, task.task_id);
      assert.equal(checkpoint.state, "BLOCKED");
      assert.equal(checkpoint.stale, false);
      assert.equal(checkpoint.next_action, "Wait for the isolated runner to become available.");
      assert.equal(checkpoint.context_capsule.decisions[0]?.memory_id, memoryId);
      assert.match(checkpoint.events.at(-1)?.payload.summary ?? "", /\[REDACTED\]/);
      const secretRendered = JSON.stringify(checkpoint).includes("secret-token-0123456789");
      assert.equal(secretRendered, false);
      const completed = await resumedClient.callTool({ name: "task_update", arguments: {
        project_id: project.project_id, task_id: task.task_id, state: "IN_PROGRESS", summary: "Blocker resolved; continuing.",
      } });
      assert.equal(completed.isError, undefined);
      const runRequest = await resumedClient.callTool({ name: "dev_run", arguments: {
        project_id: project.project_id, task_id: task.task_id, profile: "npm_test", timeout_seconds: 30,
      } });
      assert.equal(runRequest.isError, undefined);
      const runData = (runRequest.structuredContent as { data: { run_id: string; status: string; requires_local_approval: boolean } }).data;
      assert.equal(runData.status, "pending_approval");
      assert.equal(runData.requires_local_approval, true);
      const pendingRunStatus = await resumedClient.callTool({ name: "dev_run_status", arguments: { project_id: project.project_id, run_id: runData.run_id } });
      assert.equal(pendingRunStatus.isError, undefined);
      assert.equal((pendingRunStatus.structuredContent as { data: { status: string; output_tail: string | null } }).data.status, "pending_approval");
      assert.equal((pendingRunStatus.structuredContent as { data: { output_tail: string | null } }).data.output_tail, null);
      const crossProjectRunStatus = await resumedClient.callTool({ name: "dev_run_status", arguments: { project_id: "another-project", run_id: runData.run_id } });
      assert.equal(crossProjectRunStatus.isError, true);
      const runWithoutApproval = await resumedClient.callTool({ name: "dev_run", arguments: { run_id: runData.run_id, approval_id: "wrong" } });
      assert.equal(runWithoutApproval.isError, true);
      const dockerArgs = buildDockerRunArgs({
        root: scratch, image: `node@sha256:${"a".repeat(64)}`, profile: "npm_test", timeout: 30, containerName: "codepilot-test",
      });
      assert.ok(dockerArgs.includes("--network=none"));
      assert.ok(dockerArgs.includes("--read-only"));
      assert.ok(dockerArgs.includes("--cap-drop=ALL"));
      assert.ok(dockerArgs.includes(`type=bind,source=${scratch},target=/workspace`));
      assert.equal(dockerArgs.includes("sh"), false);
      const health = await resumedClient.callTool({ name: "workspace_health", arguments: {} });
      assert.equal(health.isError, undefined);
      const healthText = JSON.stringify(health.structuredContent);
      assert.equal(healthText.includes(scratch), false);
      assert.match(healthText, /"integrity":"ok"/);
      const finished = await resumedClient.callTool({ name: "task_update", arguments: {
        project_id: project.project_id, task_id: task.task_id, state: "COMPLETED", summary: "Checkpoint recovery passed.",
      } });
      assert.equal(finished.isError, undefined);
    } finally {
      await resumedClient.close();
    }

  } finally {
    await client.close();
    if (priorDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = priorDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
});
