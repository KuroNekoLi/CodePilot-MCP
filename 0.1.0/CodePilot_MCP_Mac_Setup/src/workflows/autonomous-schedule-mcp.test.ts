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
