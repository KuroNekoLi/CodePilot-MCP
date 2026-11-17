import { z } from "zod";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  symlink,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  requestProjectRegistration,
  approveProjectRegistration,
  setProjectTrustedMode,
} from "../workspace/registry.js";
import { AdapterManager } from "../mcp-adapters/manager.js";
import { RecordingService } from "./service.js";
import { getRecording, listRecordings, recordingFile } from "./store.js";
import { analyzeVideo, videoFrame, mediaBinary } from "./media.js";
import { selectKeyframes } from "./vendor/watch-select.js";
async function fixture(
  run: (
    service: RecordingService,
    project: string,
    root: string,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "codepilot-recordings-")),
    old = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(dir, "data");
  const m = new AdapterManager(),
    service = new RecordingService(m);
  try {
    const root = join(dir, "root");
    await mkdir(root);
    const project = await approveProjectRegistration(
      (await requestProjectRegistration(root)).request_id,
    );
    execFileSync(
      mediaBinary("ffmpeg"),
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=10:duration=2",
        "-c:v",
        "mpeg4",
        "-y",
        join(root, "fixture.mp4"),
      ],
      { stdio: "ignore" },
    );
    await run(service, project.project_id, root);
  } finally {
    await service.close();
    await m.close();
    if (old === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = old;
    await rm(dir, { recursive: true, force: true });
  }
}
test("local video import persists across service restart, exposes real frames and adaptive timeline", () =>
  fixture(async (service, p) => {
    const summary = await service.import(p, "fixture.mp4");
    assert.equal(summary.state, "complete");
    const r = await getRecording(p, summary.recording_id);
    assert.ok(r.sha256);
    assert.equal(r.media?.width, 640);
    const frame = await videoFrame(r, 0);
    assert.ok(frame.length > 1000);
    assert.equal(frame[0], 0xff);
    assert.equal(frame[1], 0xd8);
    const report = await analyzeVideo(r, 0, r.media!.duration, 4);
    assert.ok(report.frames.length > 0 && report.frames.length <= 4);
    assert.equal(report.inference.error_cause, "UNVERIFIED");
    assert.equal((await listRecordings(p)).length, 1);
    const second = new RecordingService(new AdapterManager());
    try {
      assert.equal((await second.list(p))[0]?.recording_id, r.id);
    } finally {
      await second.close();
    }
    await assert.rejects(videoFrame(r, -1), /RECORDING_TIME_INVALID/);
    await assert.rejects(analyzeVideo(r, 2, 1), /RECORDING_RANGE_INVALID/);
  }));
test("imports reject traversal, symlink escape, corrupt data and unapproved projects", () =>
  fixture(async (service, p, root) => {
    await writeFile(join(root, "bad.mp4"), "not a video");
    await assert.rejects(
      service.import(p, "bad.mp4"),
      /RECORDING_IMPORT_FAILED/,
    );
    await symlink("/etc/hosts", join(root, "escape.mp4"));
    await assert.rejects(
      service.import(p, "escape.mp4"),
      /RECORDING_IMPORT_PATH_DENIED/,
    );
    await assert.rejects(service.import(p, "../../outside.mp4"));
    await assert.rejects(getRecording("unknown", "not-found"));
    await assert.rejects(
      service.start(
        p,
        "00000000-0000-4000-8000-000000000000",
        "window",
        undefined,
        5,
      ),
    );
  }));
test("adaptive keyframe component retains a brief visual change and respects budget", () => {
  const signatures = [
    new Uint8Array(100),
    new Uint8Array(100).fill(255),
    new Uint8Array(100),
    new Uint8Array(100),
  ];
  const frames = selectKeyframes(signatures, { budget: 3 });
  assert.ok(frames.some((f) => f.index === 1));
  assert.ok(frames.length <= 3);
});
test("real Gateway exposes recording tools, requires sharing approval, and returns actual MCP images", () =>
  fixture(async (service, p) => {
    const r = await service.import(p, "fixture.mp4");
    let allow = true;
    const client = new Client(
      { name: "recording-fixture", version: "1" },
      {
        capabilities: {
          elicitation: { form: {} },
          extensions: { "openai/elicitation": { form: {} } },
        },
      },
    );
    client.setRequestHandler("elicitation/create", async () => ({
      action: "accept",
      content: { decision: allow ? "approve" : "deny" },
    }));
    client.setRequestHandler(
      "openai/elicitation/create",
      { params: z.record(z.string(), z.unknown()) },
      async () => ({
        action: "accept",
        content: { decision: allow ? "approve" : "deny" },
      }),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [new URL("../index.js", import.meta.url).pathname],
      env: { ...(process.env as Record<string, string>) },
      stderr: "pipe",
    });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      assert.ok(tools.tools.some((t) => t.name === "screen_recording"));
      assert.ok(tools.tools.some((t) => t.name === "recording_analysis"));
      const timeline = await client.callTool({
        name: "recording_analysis",
        arguments: {
          project_id: p,
          recording_id: r.recording_id,
          action: "timeline",
        },
      });
      assert.ok(!timeline.isError);
      const image = await client.callTool({
        name: "recording_analysis",
        arguments: {
          project_id: p,
          recording_id: r.recording_id,
          action: "frame",
          timestamp: 0,
        },
      });
      assert.ok(!image.isError, JSON.stringify(image));
      assert.ok(
        image.content.some(
          (c) => c.type === "image" && c.mimeType === "image/jpeg",
        ),
      );
      const blocks = await client.callTool({
        name: "recording_analysis",
        arguments: {
          project_id: p,
          recording_id: r.recording_id,
          action: "keyframes",
          budget: 4,
        },
      });
      assert.ok(!blocks.isError, JSON.stringify(blocks));
      assert.ok(blocks.content.some((c) => c.type === "image"));
      allow = false;
      const denied = await client.callTool({
        name: "recording_analysis",
        arguments: {
          project_id: p,
          recording_id: r.recording_id,
          action: "frame",
          timestamp: 0,
        },
      });
      assert.equal(denied.isError, true);
      assert.match(JSON.stringify(denied), /APPROVAL_DENIED/);
    } finally {
      await client.close();
    }
  }));
