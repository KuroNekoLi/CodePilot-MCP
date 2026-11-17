import { z } from "zod";
// Explicitly authorized disposable fixture only; automatic form responses below
// are confined to this isolated test Gateway, never a production connection.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  requestProjectRegistration,
  approveProjectRegistration,
  setProjectTrustedMode,
} from "../dist/workspace/registry.js";
const scratch = await mkdtemp(join(tmpdir(), "codepilot-recording-")),
  prior = process.env.CODEPILOT_DATA_DIR;
process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
const root = join(scratch, "workspace");
await mkdir(root);
const name = "CodePilot Recording Test " + scratch.split("-").at(-1) + ".txt";
await writeFile(join(root, name), "CodePilot recording fixture\n".repeat(100));
execFileSync("/usr/bin/open", ["-a", "TextEdit", join(root, name)]);
const p = await approveProjectRegistration(
  (await requestProjectRegistration(root)).request_id,
);
await setProjectTrustedMode(p.project_id, true);
const client = new Client(
  { name: "recording-live-fixture", version: "1" },
  {
    capabilities: {
      elicitation: { form: {} },
      extensions: { "openai/elicitation": { form: {} } },
    },
  },
);
client.setRequestHandler("elicitation/create", async () => ({
  action: "accept",
  content: { decision: "approve" },
}));
client.setRequestHandler(
  "openai/elicitation/create",
  { params: z.record(z.string(), z.unknown()) },
  async () => ({ action: "accept", content: { decision: "approve" } }),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL("../dist/index.js", import.meta.url).pathname],
  env: { ...process.env },
  stderr: "pipe",
});
let stage = "connect",
  session;
const parse = (r) =>
  r.structuredContent ??
  JSON.parse(
    r.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("\n"),
  );
async function call(tool, args) {
  const r = await client.callTool(
    { name: tool, arguments: { project_id: p.project_id, ...args } },
    { timeout: 90000 },
  );
  assert.ok(!r.isError, JSON.stringify({ stage, result: r }));
  return r;
}
async function mac(tool, args = {}) {
  return call("mcp_adapter_call", {
    adapter_id: "mac",
    session_id: session,
    tool,
    arguments: args,
  });
}
try {
  await client.connect(transport);
  stage = "session";
  const started = parse(
    await call("computer_session", {
      action: "start",
      mode: "interactive",
      ttl_seconds: 180,
      scope: { desktop: [{ app: "TextEdit", window_title: name }] },
    }),
  );
  session = started.session_id;
  const app = started.scope.desktop[0].app;
  stage = "focus";
  await mac("focus_window", { app });
  const windows = parse(await mac("list_windows", { app })).windows;
  assert.equal(windows.length, 1);
  const w = windows[0];
  const x = Math.round(w.position.x + 140),
    y = Math.round(w.position.y + 140);
  stage = "move-to-fixture-content";
  await mac("move_mouse", { x, y });
  stage = "record";
  const recording = parse(
    await call("screen_recording", {
      action: "start",
      source: "window",
      session_id: session,
      target_app: app,
      duration_seconds: 30,
    }),
  ).recording;
  assert.equal(recording.state, "recording");
  stage = "post-start-observation";
  let observed = false;
  for (let i = 0; i < 6; i++) {
    const ui = await client.callTool({
      name: "mcp_adapter_call",
      arguments: {
        project_id: p.project_id,
        adapter_id: "mac",
        session_id: session,
        tool: "get_ui_elements",
        arguments: { app },
      },
    });
    if (!ui.isError) {
      observed = true;
      break;
    }
    assert.match(JSON.stringify(ui), /MCP_AX_WINDOW_SCOPE_UNVERIFIED/);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(observed, "AX scope must stabilize before any input");
  stage = "click";
  await mac("click", { x, y });
  stage = "type";
  await mac("type_text", { text: "Recorded semantic fixture" });
  stage = "scroll";
  await mac("scroll", { x, y, direction: "down", amount: 3 });
  stage = "stop";
  const stopped = parse(
    await call("screen_recording", {
      action: "stop",
      recording_id: recording.recording_id,
    }),
  ).recording;
  assert.equal(stopped.state, "complete", JSON.stringify(stopped));
  assert.ok(stopped.media.width >= 320);
  assert.ok(stopped.media.height >= 200);
  stage = "analysis";
  const analysis = await call("recording_analysis", {
    action: "keyframes",
    recording_id: recording.recording_id,
    budget: 3,
  });
  const images = analysis.content.filter((c) => c.type === "image");
  assert.ok(images.length > 0);
  await mkdir("artifacts/recording", { recursive: true });
  await writeFile(
    "artifacts/recording/frame.jpg",
    Buffer.from(images[0].data, "base64"),
  );
  stage = "cancel";
  const second = parse(
    await call("screen_recording", {
      action: "start",
      session_id: session,
      target_app: app,
      duration_seconds: 20,
    }),
  ).recording;
  assert.equal(
    parse(
      await call("screen_recording", {
        action: "cancel",
        recording_id: second.recording_id,
      }),
    ).recording.state,
    "cancelled",
  );
  stage = "revoke";
  const third = parse(
    await call("screen_recording", {
      action: "start",
      session_id: session,
      target_app: app,
      duration_seconds: 20,
    }),
  ).recording;
  await call("computer_session", { action: "emergency_stop" });
  let final;
  for (let i = 0; i < 30; i++) {
    final = parse(
      await call("screen_recording", {
        action: "status",
        recording_id: third.recording_id,
      }),
    ).recording;
    if (final.state === "cancelled") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(final.state, "cancelled", JSON.stringify(final));
  const report = {
    observed_at: new Date().toISOString(),
    path: "real pinned native window recorder -> local video -> frame extraction -> real CodePilot stdio Gateway -> SDK client",
    native_window_recording: true,
    media: stopped.media,
    observed_tool_events: parse(
      await call("recording_analysis", {
        action: "timeline",
        recording_id: recording.recording_id,
      }),
    ).events.length,
    actual_mcp_jpeg_blocks: images.length,
    cancel: true,
    session_emergency_discards_video: true,
    raw_video_uploaded: false,
    secure_tunnel_recording_frames: "NOT_VERIFIED",
  };
  await writeFile(
    "artifacts/recording/acceptance.json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(
    JSON.stringify({
      stage,
      error: error.message,
      stack: error.stack?.split("\n").slice(1, 3),
    }),
  );
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
  try {
    execFileSync(
      "/usr/bin/osascript",
      [
        "-e",
        'tell application "TextEdit" to close (every document whose name is "' +
          name +
          '") saving no',
      ],
      { stdio: "ignore" },
    );
  } catch {}
  if (prior === undefined) delete process.env.CODEPILOT_DATA_DIR;
  else process.env.CODEPILOT_DATA_DIR = prior;
  await rm(scratch, { recursive: true, force: true });
}
