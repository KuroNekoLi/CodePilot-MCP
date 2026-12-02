// Real fixture acceptance. Native owner presence is NOT mocked. No elicitation
// or approval auto-accept handler is installed in either Gateway client.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import {
  requestProjectRegistration,
  approveProjectRegistration,
  getProjectMetadata,
} from "../dist/workspace/registry.js";
import { builtinRegistry } from "../dist/mcp-adapters/config.js";
import { startTrustUi } from "../dist/trust/local-ui.js";
import { discoverTrustAccounts } from "../dist/trust/connected-accounts.js";
import { centralTrust } from "../dist/trust/manager.js";
const base = resolve(process.argv[2] ?? "artifacts/unified-trust-e2e");
await mkdir(base, { recursive: true, mode: 0o700 });
const resumed = process.argv.includes("--resume")
  ? JSON.parse(await readFile(join(base, "pending-owner.json"), "utf8"))
  : null;
const suffix = resumed
    ? resumed.project_root.split("project-").at(-1)
    : randomUUID().slice(0, 8),
  root = resumed?.project_root ?? join(base, "project-" + suffix),
  data = resumed?.data_directory ?? join(base, "data-" + suffix);
await mkdir(root, { recursive: true, mode: 0o700 });
process.env.CODEPILOT_DATA_DIR = data;
process.env.CODEPILOT_POSTMAN_COMMAND = "/bin/bash";
process.env.CODEPILOT_POSTMAN_ARGS_JSON = JSON.stringify([
  resolve("scripts/postman-macos.sh"),
  "--full",
]);
const registry = builtinRegistry();
registry.adapters[0].args.push("--chrome-arg=--force-renderer-accessibility");
await mkdir(data, { recursive: true, mode: 0o700 });
await writeFile(join(data, "mcp-adapters.json"), JSON.stringify(registry), {
  mode: 0o600,
});
const docName = "CodePilot Trust Test " + suffix + ".txt";
await writeFile(
  join(root, docName),
  "CodePilot unified trust fixture\n".repeat(100),
);
await writeFile(join(root, "git-fixture.txt"), "initial\n");
if (!resumed)
  for (const args of [
    ["init", "--quiet"],
    ["config", "user.name", "CodePilot Trust Fixture"],
    ["config", "user.email", "codepilot-fixture@example.invalid"],
    ["add", "git-fixture.txt"],
    ["commit", "--quiet", "-m", "Initial trust fixture"],
  ])
    execFileSync("/usr/bin/git", ["-C", root, ...args], { stdio: "ignore" });
const p = resumed
  ? await getProjectMetadata(resumed.project_id)
  : await approveProjectRegistration(
      (await requestProjectRegistration(root)).request_id,
      "read_only",
    );
const accounts = await discoverTrustAccounts();
assert.equal(accounts.length, 1, "Select a verified account before real E2E");
const account = accounts[0].account_id;
const fixtureName = "CodePilot Trust E2E " + suffix;
const workspace = "e4618404-aa7f-439d-8efa-c8c7ca6bc57e";
const http = createServer((req, res) => {
  if (req.url === "/fixture-api") {
    res.writeHead(418, { "Content-Type": "application/json" });
    res.end('{"error":"fixture only"}');
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(
    `<!doctype html><title>CodePilot Trust Fixture</title><label>Test text <input aria-label="Test text"></label><button onclick="document.getElementById('status').textContent='Next clicked';console.warn('Trust fixture warning');fetch('/fixture-api')">Next</button><p id="status">Ready</p>` +
      "<p>Fixture scroll row</p>".repeat(100),
  );
});
await new Promise((r) => http.listen(0, "127.0.0.1", r));
const origin = "http://127.0.0.1:" + http.address().port;
let ui,
  client,
  transport,
  session,
  collectionUid,
  stage = "owner_ui",
  complete = false;
const observations = resumed
  ? await readFile(join(base, "observations.json"), "utf8")
      .then(JSON.parse)
      .catch(() => [])
  : [];
const existingRemote = resumed
  ? await readFile(join(base, "remote-fixture.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null)
  : null;
if (existingRemote && !existingRemote.deleted) {
  assert.equal(existingRemote.name, fixtureName);
  assert.equal(existingRemote.workspace, workspace);
  assert.match(
    existingRemote.collection_uid,
    new RegExp("^" + account + "-[a-f0-9-]{36}$"),
  );
  collectionUid = existingRemote.collection_uid;
}
const parse = (r) =>
  r.structuredContent ??
  JSON.parse(
    r.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n"),
  );
const text = (r) =>
  r.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
async function gateway() {
  client = new Client({ name: "unified-trust-real-fixture", version: "1" });
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/index.js")],
    env: {
      ...getDefaultEnvironment(),
      CODEPILOT_DATA_DIR: data,
      CODEPILOT_POSTMAN_COMMAND: process.env.CODEPILOT_POSTMAN_COMMAND,
      CODEPILOT_POSTMAN_ARGS_JSON: process.env.CODEPILOT_POSTMAN_ARGS_JSON,
    },
    stderr: "pipe",
  });
  await client.connect(transport);
}
async function call(tool, args = {}) {
  const result = await client.callTool(
    {
      name: tool,
      arguments: {
        ...(tool === "trust_manage" ? {} : { project_id: p.project_id }),
        ...args,
      },
    },
    { timeout: 90000 },
  );
  assert.ok(
    !result.isError,
    JSON.stringify({
      stage,
      tool,
      result: result.content
        .filter((c) => c.type === "text")
        .map((c) => c.text.slice(0, 1000)),
    }),
  );
  const json = JSON.stringify(result.structuredContent ?? {});
  assert.ok(
    !json.includes('"approval_request_id"'),
    "Full Trust must never return a legacy approval gate",
  );
  observations.push({ stage, tool, types: result.content.map((c) => c.type) });
  await writeFile(
    join(base, "observations.json"),
    JSON.stringify(observations, null, 2) + "\n",
  );
  console.log(JSON.stringify({ status: "STEP_PASSED", stage, tool }));
  return result;
}
const adapter = (id, tool, args = {}) =>
  call("mcp_adapter_call", {
    adapter_id: id,
    session_id: session,
    tool,
    arguments: args,
  });
function uidFrom(result) {
  const source = JSON.stringify(result);
  return source.match(
    new RegExp(
      account + "-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}",
      "i",
    ),
  )?.[0];
}
try {
  if (centralTrust.query().mode !== "full") {
    ui = await startTrustUi({ accounts: discoverTrustAccounts });
    spawn("/usr/bin/open", [ui.url], { stdio: "ignore" }).unref();
  }
  await writeFile(
    join(base, "pending-owner.json"),
    JSON.stringify(
      {
        project_id: p.project_id,
        project_root: root,
        data_directory: data,
        fixture_collection_name: fixtureName,
        postman_workspace_id: workspace,
        scope: "fixture-only; no business requests sent",
        native_owner_auth_required: true,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      status: ui ? "WAITING_FOR_LOCAL_OWNER" : "REUSING_PERSISTENT_GRANT",
      project_id: p.project_id,
      project_root: root,
      account_id: account,
      postman_workspace: "My Workspace (personal)",
      fixture_collection_name: fixtureName,
      ui_opened: Boolean(ui),
      actions:
        "create/rename/read/delete only this disposable collection; native fixture Terminal/Git/Chrome/TextEdit; stop/revoke test",
    }),
  );
  const deadline = Date.now() + 15 * 60 * 1000;
  while (centralTrust.query().mode !== "full") {
    if (Date.now() > deadline) throw Error("OWNER_ACTIVATION_TIMEOUT");
    await new Promise((r) => setTimeout(r, 500));
  }
  const grant = centralTrust.query().grant;
  const priorGrant = resumed
    ? await readFile(join(base, "activated-grant.json"), "utf8")
        .then(JSON.parse)
        .catch(() => null)
    : null;
  if (priorGrant)
    assert.equal(grant.id, priorGrant.id, "Resume must reuse the same grant");
  await writeFile(
    join(base, "activated-grant.json"),
    JSON.stringify({ id: grant.id, native_owner_auth: true }) + "\n",
    { mode: 0o600 },
  );
  assert.ok(grant.scope.projects.some((v) => v.project_id === p.project_id));
  assert.ok(grant.scope.postman_accounts.includes(account));
  assert.equal(grant.scope.terminal, "native_commands");
  stage = "gateway_1";
  await gateway();
  assert.equal(
    parse(await call("trust_manage", { action: "status" })).data.grant.id,
    grant.id,
  );
  stage = "workspace_override";
  const listed = parse(await call("workspace_list"));
  assert.equal(
    listed.data.find((v) => v.project_id === p.project_id).access_mode,
    "read_write",
  );
  execFileSync("/usr/bin/open", ["-a", "TextEdit", join(root, docName)]);
  stage = "session_1";
  session = parse(
    await call("computer_session", {
      action: "start",
      mode: "interactive",
      ttl_seconds: 600,
      scope: {
        origins: [origin],
        desktop: [{ app: "TextEdit", window_title: docName }],
      },
    }),
  ).session_id;
  stage = "terminal";
  const shell = parse(
    await call("computer_shell", {
      session_id: session,
      command: "/bin/sh",
      args: [
        "-c",
        'printf "full trust fixture\\n" > terminal-fixture.txt; cat terminal-fixture.txt',
      ],
    }),
  );
  assert.equal(shell.exit_code, 0);
  assert.match(
    await readFile(join(root, "terminal-fixture.txt"), "utf8"),
    /full trust fixture/,
  );
  stage = "git";
  const alreadyCommitted =
    resumed &&
    ["test: 驗證共用 Full Trust", "Verify shared Full Trust"].includes(
      execFileSync("/usr/bin/git", ["-C", root, "log", "-1", "--format=%s"], {
        encoding: "utf8",
      }).trim(),
    );
  if (!alreadyCommitted) {
    const preview = parse(
      await call("git_manage", {
        action: "stage_preview",
        paths: ["terminal-fixture.txt"],
      }),
    );
    await call("git_manage", {
      action: "stage_apply",
      proposal_id: (preview.data ?? preview).proposal_id,
    });
    const commit = parse(
      await call("git_manage", {
        action: "commit_preview",
        message: "test: 驗證共用 Full Trust",
      }),
    );
    await call("git_manage", {
      action: "commit_apply",
      proposal_id: (commit.data ?? commit).proposal_id,
    });
    assert.match(
      execFileSync("/usr/bin/git", ["-C", root, "log", "-1", "--format=%s"], {
        encoding: "utf8",
      }),
      /test: 驗證共用 Full Trust/,
    );
  }
  stage = collectionUid ? "postman_resume_readback" : "postman_create";
  if (!collectionUid) {
    if (
      resumed &&
      (await readFile(join(base, "create-in-flight.json"), "utf8")
        .then(() => true)
        .catch(() => false))
    )
      throw Error("POSTMAN_AMBIGUOUS_CREATE_INSPECT_REMOTE_FIRST");
    await writeFile(
      join(base, "create-in-flight.json"),
      JSON.stringify({ fixtureName, workspace }) + "\n",
      { mode: 0o600 },
    );
    const created = await call("postman_write", {
      tool_name: "createCollection",
      arguments: {
        workspace,
        collection: {
          info: {
            name: fixtureName,
            schema:
              "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
          },
          item: [],
        },
      },
    });
    collectionUid = uidFrom(created);
    if (!collectionUid) {
      const found = await call("postman_write", {
        tool_name: "getCollections",
        arguments: { workspace, name: fixtureName },
      });
      collectionUid = uidFrom(found);
    }
    assert.ok(
      collectionUid,
      "Real collection UID required before readback/cleanup",
    );
    await writeFile(
      join(base, "remote-fixture.json"),
      JSON.stringify(
        { collection_uid: collectionUid, name: fixtureName, workspace },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    await rm(join(base, "create-in-flight.json"), { force: true });
  }
  assert.match(
    JSON.stringify(
      await call("postman_lookup", { collection_id: collectionUid }),
    ),
    new RegExp(fixtureName),
  );
  stage = "chrome";
  const page = await adapter("chrome", "new_page", { url: origin });
  const pageId = Number(
    text(page).match(/(\d+):[^\n]*https?:[^\n]*\[selected\]/)?.[1] ??
      text(page).match(/(\d+):[^\n]*https?:/)?.[1],
  );
  assert.ok(Number.isInteger(pageId));
  const snapshot = text(await adapter("chrome", "take_snapshot", { pageId }));
  const input = snapshot.match(/uid=([^\s]+)\s+textbox\s+"Test text"/)?.[1],
    next = snapshot.match(/uid=([^\s]+)\s+button\s+"Next"/)?.[1];
  assert.ok(input && next);
  await adapter("chrome", "fill", {
    pageId,
    uid: input,
    value: "shared Full Trust",
  });
  await adapter("chrome", "click", { pageId, uid: next });
  assert.match(
    text(await adapter("chrome", "take_snapshot", { pageId })),
    /Next clicked/,
  );
  assert.match(
    text(await adapter("chrome", "list_network_requests", { pageId })),
    /fixture-api/,
  );
  assert.match(
    text(await adapter("chrome", "list_console_messages", { pageId })),
    /Trust fixture warning/,
  );
  const chromeImage = await adapter("chrome", "take_screenshot", { pageId });
  assert.ok(chromeImage.content.some((c) => c.type === "image"));
  stage = "mac";
  execFileSync("/usr/bin/open", ["-a", "TextEdit", join(root, docName)]);
  await adapter("mac", "focus_window", { app: "TextEdit" });
  const windows = parse(
    await adapter("mac", "list_windows", { app: "TextEdit" }),
  ).windows;
  assert.equal(windows.length, 1);
  const w = windows[0],
    x = Math.round(w.position.x + 140),
    y = Math.round(w.position.y + 140);
  await adapter("mac", "click", { x, y });
  await adapter("mac", "type_text", {
    text: "CodePilot shared Full Trust fixture",
  });
  await adapter("mac", "scroll", { x, y, direction: "down", amount: 2 });
  const macImage = await adapter("mac", "screenshot", { mode: "window" });
  const image = macImage.content.find((c) => c.type === "image");
  assert.ok(image);
  await writeFile(
    join(base, "fixture-mac.jpg"),
    Buffer.from(image.data, "base64"),
  );
  stage = "restart";
  await client.close();
  client = undefined;
  await gateway();
  const persisted = parse(
    await call("trust_manage", { action: "status" }),
  ).data;
  assert.equal(persisted.grant.id, grant.id);
  session = parse(
    await call("computer_session", {
      action: "start",
      mode: "interactive",
      scope: { origins: [origin] },
    }),
  ).session_id;
  stage = "postman_after_restart";
  await call("postman_write", {
    tool_name: "putCollection",
    arguments: {
      collectionId: collectionUid,
      collection: {
        info: {
          name: fixtureName + " resumed",
          schema:
            "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
        },
        item: [],
      },
    },
  });
  assert.match(
    JSON.stringify(
      await call("postman_lookup", { collection_id: collectionUid }),
    ),
    /resumed/,
  );
  stage = "terminal_after_restart";
  assert.equal(
    parse(
      await call("computer_shell", {
        session_id: session,
        command: process.execPath,
        args: ["--version"],
      }),
    ).exit_code,
    0,
  );
  stage = "postman_cleanup";
  await call("postman_write", {
    tool_name: "deleteCollection",
    arguments: { collectionId: collectionUid },
  });
  const missing = await client.callTool(
    {
      name: "postman_lookup",
      arguments: { project_id: p.project_id, collection_id: collectionUid },
    },
    { timeout: 30000 },
  );
  assert.ok(missing.isError, "Deleted collection must fail readback");
  assert.match(
    JSON.stringify(missing),
    /not found|404|instanceNotFound|POSTMAN_UPSTREAM_ERROR/i,
  );
  collectionUid = undefined;
  await writeFile(
    join(base, "remote-fixture.json"),
    JSON.stringify({ deleted: true, fixture_name: fixtureName }) + "\n",
    { mode: 0o600 },
  );
  stage = "emergency";
  const started = Date.now();
  const long = client.callTool(
    {
      name: "computer_shell",
      arguments: {
        project_id: p.project_id,
        session_id: session,
        command: process.execPath,
        args: [
          "-e",
          'setTimeout(()=>console.log("unexpected late output"),20000)',
        ],
      },
    },
    { timeout: 30000 },
  );
  await new Promise((r) => setTimeout(r, 300));
  await call("trust_manage", { action: "emergency_stop" });
  const stopped = await long;
  assert.equal(stopped.isError, true);
  assert.ok(Date.now() - started < 6000);
  const denied = await client.callTool({
    name: "postman_write",
    arguments: {
      project_id: p.project_id,
      tool_name: "createCollection",
      arguments: {},
    },
  });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /TRUST_EMERGENCY_STOPPED/);
  await call("trust_manage", { action: "revoke" });
  await client.close();
  client = undefined;
  await gateway();
  assert.equal(
    parse(await call("trust_manage", { action: "status" })).data
      .emergency_stopped,
    true,
  );
  complete = true;
  const report = {
    observed_at: new Date().toISOString(),
    owner_presence: "REAL_MACOS_NATIVE_AUTH",
    old_workspace_mode: "read_only",
    legacy_trusted_mode: false,
    one_grant_shared: true,
    persistent_across_gateway_processes: true,
    postman_real_create_read_rename_delete: true,
    terminal_real_native_command: true,
    git_real_stage_commit: true,
    chrome_real_fill_click_network_console_image: true,
    mac_real_click_type_scroll_image: true,
    legacy_approval_prompts: 0,
    emergency_stops_active_terminal: true,
    stop_persists_across_restart: true,
    revoke_command: true,
    remote_fixture_cleaned: true,
    secure_tunnel_chatgpt_full_trust: "NOT_VERIFIED",
    observations,
  };
  await writeFile(
    join(base, "acceptance.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await rm(join(base, "failure.json"), { force: true });
  console.log(JSON.stringify({ ...report, observations: observations.length }));
} catch (e) {
  console.error(
    JSON.stringify({
      status: "FAILED",
      stage,
      code: e.message?.slice(0, 1200),
      remote_fixture_pending: Boolean(collectionUid),
    }),
  );
  await writeFile(
    join(base, "failure.json"),
    JSON.stringify(
      {
        stage,
        error: e.message?.slice(0, 1200),
        remote_fixture_pending: Boolean(collectionUid),
        note: "Inspect remote-fixture.json before cleanup. Never retry create after an ambiguous outcome.",
      },
      null,
      2,
    ) + "\n",
  );
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  await ui?.close();
  await new Promise((r) => http.close(r));
  try {
    execFileSync(
      "/usr/bin/osascript",
      [
        "-e",
        'tell application "TextEdit" to close (every document whose name is "' +
          docName +
          '") saving no',
      ],
      { stdio: "ignore" },
    );
  } catch {}
  if (!complete)
    console.log(
      JSON.stringify({ fixture_preserved_for_diagnostics: true, base }),
    );
}
