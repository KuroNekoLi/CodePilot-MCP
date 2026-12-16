import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer as createMcpServer } from "../index.js";
import { commandDigest } from "../coordinator/schedule-policy.js";
import type { SchedulerRoot } from "../coordinator/scheduler-store.js";
import { createCoordinatorServer } from "../coordinator/server.js";

test("chat-driven autonomous schedule MCP tools create, inspect, edit, and control schedules via Coordinator", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-schedule-mcp-"));
  const adminToken = "a".repeat(48);
  const schedulerRoot: SchedulerRoot = {
    initialize: true,
    scope: {
      environment: "synthetic",
      workflowId: "bbc-pipeline-v1",
      target: {
        project: "demo-scheduler",
        database: "default",
        bucket: "demo-scheduler",
        ownerUid: "isolated-owner",
      },
    },
    epoch: "chat-test",
    contract: {
      repositoryRevision: "b".repeat(40),
      contractDigest: commandDigest("schema"),
      schemaVersion: 6,
      workerContract: "fixture-worker",
      publisherContract: "fixture-publisher",
      catalogProtocol: 3,
      qualityPolicyDigest: commandDigest("quality"),
      validatorDigest: commandDigest("validator"),
      kitDigest: commandDigest("kit"),
    },
  };

  const coordinator = createCoordinatorServer({
    databasePath: join(scratch, "coordinator.db"),
    artifactDirectory: join(scratch, "artifacts"),
    adminToken,
    schedulerRoot,
  });
  await new Promise<void>((resolveListen) => coordinator.listen(0, "127.0.0.1", resolveListen));
  const address = coordinator.address() as AddressInfo;
  const coordinatorUrl = `http://127.0.0.1:${address.port}`;

  const prevUrl = process.env.AUTONOMOUS_COORDINATOR_URL;
  const prevToken = process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN;
  const prevDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  delete process.env.AUTONOMOUS_COORDINATOR_URL;
  delete process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN;

  const mcp = createMcpServer();
  const client = new Client({ name: "autonomous-schedule-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    // 1. Fail closed when Coordinator URL/Admin token are not configured.
    const unconfigured = await client.callTool({ name: "autonomous_schedule_status", arguments: {} });
    assert.equal(unconfigured.isError, true);
    assert.equal((unconfigured.structuredContent as Record<string, unknown>).code, "AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");

    process.env.AUTONOMOUS_COORDINATOR_URL = coordinatorUrl;
    process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN = adminToken;

    // 2. Create & activate an Asia/Taipei 08:00 daily schedule (daily_cap 5).
    const created = await client.callTool({
      name: "autonomous_schedule_create",
      arguments: {
        request_id: "req-create-1",
        schedule_id: "bbc-daily-0800",
        time_taipei: "08:00",
        daily_cap: 5,
      },
    });
    assert.notEqual(created.isError, true);
    const createdBody = created.structuredContent as { outcome: string; schedule: Record<string, unknown> };
    assert.equal(createdBody.outcome, "APPLIED");
    assert.equal(createdBody.schedule.scheduleId, "bbc-daily-0800");
    assert.equal(createdBody.schedule.status, "ACTIVE");
    assert.equal(createdBody.schedule.revision, 2);
    assert.equal(createdBody.schedule.startMinute, 480);
    assert.equal(createdBody.schedule.targetCount, 5);
    assert.equal(createdBody.schedule.time_taipei, "08:00");

    // Idempotent replay with same request_id returns REPLAY:APPLIED cleanly.
    const replayed = await client.callTool({
      name: "autonomous_schedule_create",
      arguments: {
        request_id: "req-create-1",
        schedule_id: "bbc-daily-0800",
        time_taipei: "08:00",
        daily_cap: 5,
      },
    });
    assert.notEqual(replayed.isError, true);
    assert.equal((replayed.structuredContent as { outcome: string }).outcome, "REPLAY:APPLIED");

    // 3. Status reports active schedule with formatted Taipei time.
    const status = await client.callTool({ name: "autonomous_schedule_status", arguments: {} });
    assert.notEqual(status.isError, true);
    const statusBody = status.structuredContent as { schedules: Array<Record<string, unknown>> };
    assert.equal(statusBody.schedules.length, 1);
    assert.equal(statusBody.schedules[0]!.time_taipei, "08:00");

    // 4. Edit schedule to 09:30 with daily_cap 3 using revision CAS (2 -> 3).
    const edited = await client.callTool({
      name: "autonomous_schedule_edit",
      arguments: {
        request_id: "req-edit-1",
        schedule_id: "bbc-daily-0800",
        expected_revision: 2,
        time_taipei: "09:30",
        daily_cap: 3,
      },
    });
    assert.notEqual(edited.isError, true);
    const editedBody = edited.structuredContent as { schedule: Record<string, unknown> };
    assert.equal(editedBody.schedule.revision, 3);
    assert.equal(editedBody.schedule.startMinute, 570);
    assert.equal(editedBody.schedule.targetCount, 3);
    assert.equal(editedBody.schedule.time_taipei, "09:30");

    // Stale revision fails with SCHEDULER_REVISION_CONFLICT.
    const staleEdit = await client.callTool({
      name: "autonomous_schedule_edit",
      arguments: {
        request_id: "req-edit-stale",
        schedule_id: "bbc-daily-0800",
        expected_revision: 2,
        time_taipei: "10:00",
        daily_cap: 2,
      },
    });
    assert.equal(staleEdit.isError, true);
    assert.equal((staleEdit.structuredContent as { code: string }).code, "SCHEDULER_REVISION_CONFLICT");

    // 5. Control transitions: PAUSE (3->4), RESUME (4->5), CANCEL (5->6).
    const paused = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { request_id: "req-pause-1", schedule_id: "bbc-daily-0800", expected_revision: 3, action: "PAUSE" },
    });
    assert.notEqual(paused.isError, true);
    assert.equal((paused.structuredContent as { schedule: Record<string, unknown> }).schedule.status, "PAUSED");
    assert.equal((paused.structuredContent as { schedule: Record<string, unknown> }).schedule.revision, 4);

    const resumed = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { request_id: "req-resume-1", schedule_id: "bbc-daily-0800", expected_revision: 4, action: "RESUME" },
    });
    assert.notEqual(resumed.isError, true);
    assert.equal((resumed.structuredContent as { schedule: Record<string, unknown> }).schedule.status, "ACTIVE");
    assert.equal((resumed.structuredContent as { schedule: Record<string, unknown> }).schedule.revision, 5);

    const cancelled = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { request_id: "req-cancel-1", schedule_id: "bbc-daily-0800", expected_revision: 5, action: "CANCEL" },
    });
    assert.notEqual(cancelled.isError, true);
    assert.equal((cancelled.structuredContent as { schedule: Record<string, unknown> }).schedule.status, "CANCELLED");
    assert.equal((cancelled.structuredContent as { schedule: Record<string, unknown> }).schedule.revision, 6);

    // 6. Enforce Frozen Core cap of 5 per day.
    const overCap = await client.callTool({
      name: "autonomous_schedule_create",
      arguments: { schedule_id: "over-cap", daily_cap: 6 },
    });
    assert.equal(overCap.isError, true);
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolveClose) => coordinator.close(() => resolveClose()));
    if (prevUrl === undefined) delete process.env.AUTONOMOUS_COORDINATOR_URL;
    else process.env.AUTONOMOUS_COORDINATOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN;
    else process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN = prevToken;
    if (prevDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = prevDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
});

test("autonomous_schedule_* supports dynamic interval, cumulative targets, Taipei stop time, and live edits on unified coordinator", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-schedule-dynamic-"));
  const adminToken = "dynamic-admin-token-0123456789abcdef";
  // Real unified coordinator without synthetic schedulerRoot.
  const coordinator = createCoordinatorServer({
    databasePath: join(scratch, "coordinator.sqlite3"),
    artifactDirectory: join(scratch, "artifacts"),
    adminToken,
    autonomousTimerIntervalMs: 0,
  });
  await new Promise<void>((resolveListen) => coordinator.listen(0, "127.0.0.1", () => resolveListen()));
  const address = coordinator.address();
  if (!address || typeof address === "string") throw new Error("COORDINATOR_PORT_MISSING");

  const prevUrl = process.env.AUTONOMOUS_COORDINATOR_URL;
  const prevToken = process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN;
  const prevDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  process.env.AUTONOMOUS_COORDINATOR_URL = `http://127.0.0.1:${address.port}`;
  process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN = adminToken;

  const mcp = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  const client = new Client({ name: "autonomous-dynamic-test", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    // 1. Every 30 minutes, 1 lesson, cumulative target 10, stop at 22:00 Taipei.
    const created30m = await client.callTool({
      name: "autonomous_schedule_create",
      arguments: {
        schedule_id: "every-30m",
        interval_minutes: 30,
        per_run_count: 1,
        total_target_count: 10,
        stop_at_taipei: "22:00",
        run_immediately: true,
      },
    });
    assert.notEqual(created30m.isError, true);
    const body30m = created30m.structuredContent as {
      autonomous_publish_enabled: boolean;
      schedule: Record<string, unknown>;
    };
    assert.equal(body30m.autonomous_publish_enabled, false);
    assert.equal(body30m.schedule.mode, "interval");
    assert.equal(body30m.schedule.intervalMinutes, 30);
    assert.equal(body30m.schedule.perRunCount, 1);
    assert.equal(body30m.schedule.dailyCap, 5);
    assert.equal(body30m.schedule.totalTargetCount, 10);
    assert.match(String(body30m.schedule.stop_at_taipei), /\+08:00$/);
    assert.match(String(body30m.schedule.next_run_at_taipei), /\+08:00$/);

    // 2. Every 2 hours, 3 lessons per run.
    const created2h = await client.callTool({
      name: "autonomous_schedule_create",
      arguments: {
        schedule_id: "every-2h-x3",
        mode: "interval",
        interval_minutes: 120,
        per_run_count: 3,
        daily_cap: 5,
      },
    });
    assert.notEqual(created2h.isError, true);
    assert.equal((created2h.structuredContent as { schedule: Record<string, unknown> }).schedule.perRunCount, 3);

    // 3. Natural-language edit omitting expected_revision (auto-resolved CAS).
    const edited = await client.callTool({
      name: "autonomous_schedule_edit",
      arguments: {
        schedule_id: "every-30m",
        interval_minutes: 60,
        per_run_count: 2,
        run_immediately: true,
      },
    });
    assert.notEqual(edited.isError, true);
    const editedSchedule = (edited.structuredContent as { schedule: Record<string, unknown> }).schedule;
    assert.equal(editedSchedule.revision, 3);
    assert.equal(editedSchedule.intervalMinutes, 60);
    assert.equal(editedSchedule.perRunCount, 2);

    // 4. Status with trigger_tick immediately materializes the due run for run_immediately=true.
    const ticked = await client.callTool({
      name: "autonomous_schedule_status",
      arguments: { schedule_id: "every-30m", trigger_tick: true },
    });
    assert.notEqual(ticked.isError, true);
    const tickedBody = ticked.structuredContent as {
      schedules: Array<Record<string, unknown>>;
      recent_runs: Array<Record<string, unknown>>;
    };
    assert.equal(tickedBody.schedules.length, 1);
    assert.equal(tickedBody.recent_runs.length, 1);
    assert.equal(tickedBody.recent_runs[0]!.status, "DUE");

    // 5. Pause -> Resume -> Stop without needing expected_revision.
    const paused = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { schedule_id: "every-30m", action: "PAUSE" },
    });
    assert.notEqual(paused.isError, true);
    assert.equal((paused.structuredContent as { schedule: Record<string, unknown> }).schedule.status, "PAUSED");

    const resumed = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { schedule_id: "every-30m", action: "RESUME" },
    });
    assert.notEqual(resumed.isError, true);
    assert.equal((resumed.structuredContent as { schedule: Record<string, unknown> }).schedule.status, "ACTIVE");

    const stopped = await client.callTool({
      name: "autonomous_schedule_control",
      arguments: { schedule_id: "every-30m", action: "STOP" },
    });
    assert.notEqual(stopped.isError, true);
    const stoppedSchedule = (stopped.structuredContent as { schedule: Record<string, unknown> }).schedule;
    assert.equal(stoppedSchedule.status, "CANCELLED");
    assert.equal(stoppedSchedule.stopReason, "STOPPED_BY_USER");
  } finally {
    await client.close();
    await mcp.close();
    await new Promise<void>((resolveClose) => coordinator.close(() => resolveClose()));
    if (prevUrl === undefined) delete process.env.AUTONOMOUS_COORDINATOR_URL;
    else process.env.AUTONOMOUS_COORDINATOR_URL = prevUrl;
    if (prevToken === undefined) delete process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN;
    else process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN = prevToken;
    if (prevDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = prevDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
});
