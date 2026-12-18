import { createHash, randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { parseStopAtTaipei } from "../coordinator/dynamic-scheduler.js";
import { classifyErrorSource } from "../error-attribution.js";
import { bindScheduleToAgentTask, getScheduleAgentTaskBinding, readAutonomousWorkerStatus } from "./autonomous-agent-bridge.js";
import { ownerScheduleEnabled, ownerScheduleRequest } from "./schedule-owner-admin.js";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const CHANNEL_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;
const TAIPEI_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TASK_ID_PATTERN = /^t_[a-f0-9]{32}$/;

type ScheduleRecordView = Record<string, unknown> & {
  scheduleId: string;
  revision: number;
  status: string;
};

type ScheduleStatusPayload = {
  scope?: unknown;
  autonomous_publish_enabled?: boolean;
  maintenance?: unknown;
  schedules: ScheduleRecordView[];
  timers: Array<Record<string, unknown>>;
  recent_runs: Array<Record<string, unknown>>;
  autonomous_jobs?: Array<Record<string, unknown>>;
};

function coordinatorBaseUrl(): string {
  const raw = process.env.AUTONOMOUS_COORDINATOR_URL?.trim() || process.env.BBC_WORKFLOW_COORDINATOR_URL?.trim();
  if (!raw) throw new Error("AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");
  return raw.replace(/\/$/, "");
}

function adminToken(): string {
  const raw = process.env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN?.trim();
  if (!raw) throw new Error("AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");
  return raw;
}

function parseTaipeiMinute(timeTaipei: string): number {
  const match = TAIPEI_TIME_PATTERN.exec(timeTaipei.trim());
  if (!match) throw new Error("AUTONOMOUS_SCHEDULE_TIME_INVALID");
  return Number(match[1]) * 60 + Number(match[2]);
}

function idempotencyKey(prefix: string, explicitRequestId: string | undefined, seed: unknown): string {
  if (explicitRequestId !== undefined) return explicitRequestId;
  const digest = createHash("sha256").update(JSON.stringify(seed)).digest("hex").slice(0, 24);
  return `${prefix}-${digest}`;
}

async function adminRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (ownerScheduleEnabled()) {
    const method = init.method ?? "GET";
    if (method !== "GET" && method !== "POST" && method !== "PUT") throw Error("AUTONOMOUS_SCHEDULE_REQUEST_INVALID");
    const key = new Headers(init.headers).get("idempotency-key");
    if (init.body !== undefined && typeof init.body !== "string") throw Error("AUTONOMOUS_SCHEDULE_REQUEST_INVALID");
    return (await ownerScheduleRequest({ method, path, ...(key ? { key } : {}), ...(typeof init.body === "string" ? { body: JSON.parse(init.body) } : {}) })) as T;
  }
  const url = new URL(path, `${coordinatorBaseUrl()}/`);
  const headers = new Headers(init.headers);
  headers.set("x-coordinator-admin-token", adminToken());
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(url, {
    ...init,
    headers,
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  if (!response.ok) {
    const errObj = parsed.error as { code?: string } | undefined;
    const code = errObj?.code ?? `COORDINATOR_HTTP_${response.status}`;
    throw new Error(code);
  }
  return parsed as T;
}

function okResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function failResult(error: unknown) {
  const raw = error instanceof Error ? error.message : "AUTONOMOUS_SCHEDULE_UNAVAILABLE";
  const code = /^(AUTONOMOUS|COORDINATOR|SCHEDULER|MAINTENANCE|TRUST|OWNER)_[A-Z0-9_]{1,120}$/.test(raw)
    ? raw
    : "AUTONOMOUS_SCHEDULE_UNAVAILABLE";
  const payload = { ok: false, code, error: { code, ...classifyErrorSource(code, { domain: "owner_ops" }) }, message: raw };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

async function resolveRevision(scheduleId: string, expectedRevision: number | undefined): Promise<number> {
  if (expectedRevision !== undefined) return expectedRevision;
  const status = await adminRequest<ScheduleStatusPayload>("/api/v1/admin/schedules");
  const target = status.schedules.find((entry) => entry.scheduleId === scheduleId);
  if (!target) throw new Error("SCHEDULER_NOT_FOUND");
  return Number(target.revision);
}

export function registerAutonomousSchedule(server: McpServer): void {
  server.registerTool(
    "autonomous_schedule_status",
    {
      title: "Query Autonomous Schedule Status",
      description:
        "Inspect autonomous YouTube lesson schedules, next trigger times (Asia/Taipei), progress counts (today admitted, in-progress, completed, published, remaining target), active timers, and recent trigger runs. Automatically reuses unified Single-Owner Global Full Trust + persisted SSH authority and autonomously provisions/verifies the VPS schedule-admin helper when needed.",
      inputSchema: {
        schedule_id: z.string().regex(ID_PATTERN).optional().describe("Optional schedule ID filter."),
        trigger_tick: z.boolean().optional().describe("When true, evaluate due schedules immediately before returning status."),
        project_id: z.string().min(1).max(100).optional().describe("Optional CodePilot project ID to bind or inspect with schedule_id."),
        task_id: z.string().regex(TASK_ID_PATTERN).optional().describe("Optional Chat-Native Agent task ID (t_...) to bind to schedule_id for reasoning notifications."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        if (args.schedule_id && args.project_id && args.task_id) {
          bindScheduleToAgentTask(args.schedule_id, args.project_id, args.task_id);
        }
        const path = args.trigger_tick ? "/api/v1/admin/schedules/tick" : "/api/v1/admin/schedules";
        const data = await adminRequest<ScheduleStatusPayload & { tick?: unknown }>(path, {
          method: args.trigger_tick ? "POST" : "GET",
          ...(args.trigger_tick ? { body: "{}" } : {}),
        });
        const schedules = args.schedule_id
          ? data.schedules.filter((item) => item.scheduleId === args.schedule_id)
          : data.schedules;
        const timers = args.schedule_id
          ? data.timers.filter((item) => item.schedule_id === args.schedule_id)
          : data.timers;
        const recentRuns = args.schedule_id
          ? data.recent_runs.filter((item) => item.schedule_id === args.schedule_id)
          : data.recent_runs;
        const autonomousJobs = (data.autonomous_jobs ?? []).filter((item) =>
          args.schedule_id ? item.schedule_id === args.schedule_id : true,
        );
        const taskBinding = args.schedule_id ? getScheduleAgentTaskBinding(args.schedule_id) : null;
        return okResult({
          ok: true,
          scope: data.scope,
          autonomous_publish_enabled: data.autonomous_publish_enabled ?? false,
          maintenance: data.maintenance,
          ...(data.tick ? { tick: data.tick } : {}),
          schedules,
          timers,
          recent_runs: recentRuns,
          autonomous_jobs: autonomousJobs,
          worker_status: readAutonomousWorkerStatus(),
          ...(taskBinding ? { task_binding: taskBinding } : {}),
          ...(args.schedule_id ? { reasoning_handoff: {
            visible_pending_jobs: autonomousJobs.filter((job) => job.awaiting_reasoning === true).length,
            task_binding: taskBinding ? "BOUND" : "UNBOUND",
            starts_model_turn: false,
            instruction: taskBinding
              ? "In an active model turn, call agent_continue resume to recover undelivered Coordinator requests."
              : "In an active model turn, use the Coordinator reasoning_pending entries in autonomous_jobs. A task binding is required to deliver them through agent_continue.",
          } } : {}),
        });
      } catch (error) {
        return failResult(error);
      }
    },
  );

  server.registerTool(
    "autonomous_schedule_create",
    {
      title: "Create Autonomous Schedule",
      description:
        "Create a dynamic autonomous YouTube lesson schedule supporting either fixed intervals (e.g. every 30 min, 1 hour, or 2 hours x 3 lessons) or daily Asia/Taipei schedule, with optional cumulative target limit (total_target_count), cutoff time (stop_at_taipei), daily cap (max 5/day), and auto_publish gate. Reuses unified Single-Owner authority and autonomously provisions the VPS schedule-admin helper if missing.",
      inputSchema: {
        schedule_id: z.string().regex(ID_PATTERN).optional().describe("Schedule ID (default: bbc-autonomous-default)."),
        request_id: z.string().regex(ID_PATTERN).optional().describe("Idempotency request key."),
        mode: z.enum(["interval", "daily"]).optional().describe("Schedule mode: 'interval' for repeating minutes, 'daily' for fixed Asia/Taipei time."),
        interval_minutes: z.number().int().min(1).max(1440).optional().describe("Interval in minutes (1..1440), e.g. 30, 60, or 120."),
        time_taipei: z.string().regex(TAIPEI_TIME_PATTERN).optional().describe("Daily trigger time in Asia/Taipei (HH:MM), e.g. 08:00."),
        per_run_count: z.number().int().min(1).max(10).optional().describe("Lessons to admit per scheduled trigger (default: 1 for interval, daily_cap for daily; max 5)."),
        daily_cap: z.number().int().min(1).max(20).optional().describe("Maximum lessons admitted per Asia/Taipei day (current policy max: 5)."),
        total_target_count: z.number().int().min(1).max(1000).optional().describe("Optional cumulative completed-lesson target before auto-stopping, e.g. 10."),
        stop_at_taipei: z.string().min(4).max(64).optional().describe("Optional stop time in Asia/Taipei (HH:MM, YYYY-MM-DD HH:MM, or ISO-8601), e.g. 22:00."),
        allowed_channel_ids: z.array(z.string().regex(CHANNEL_PATTERN)).min(1).max(100).optional().describe("Optional YouTube channel allowlist; defaults to enabled production channels."),
        auto_publish: z.boolean().optional().describe("Request auto-publication to Firebase/ELP after quality gate (requires Coordinator approval flag)."),
        activate: z.boolean().optional().describe("Activate schedule immediately (default: true)."),
        run_immediately: z.boolean().optional().describe("Trigger the first run immediately upon activation instead of waiting one interval."),
        project_id: z.string().min(1).max(100).optional().describe("Optional CodePilot project ID to bind with this schedule for Chat-Native reasoning."),
        task_id: z.string().regex(TASK_ID_PATTERN).optional().describe("Optional Chat-Native Agent task ID (t_...) to bind for reasoning requests."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const scheduleId = args.schedule_id ?? "bbc-autonomous-default";
        const key = idempotencyKey("create", args.request_id, { scheduleId, ...args });
        const mode = args.mode ?? (args.interval_minutes !== undefined ? "interval" : "daily");
        const startMinute = mode === "daily" ? parseTaipeiMinute(args.time_taipei ?? "08:00") : undefined;
        const stopAtMs = args.stop_at_taipei !== undefined ? parseStopAtTaipei(args.stop_at_taipei) : undefined;
        const dailyCap = args.daily_cap ?? (mode === "daily" ? 5 : undefined);

        const body: Record<string, unknown> = {
          schedule_id: scheduleId,
          mode,
          ...(args.interval_minutes !== undefined ? { interval_minutes: args.interval_minutes } : {}),
          ...(startMinute !== undefined ? { start_minute: startMinute } : {}),
          ...(args.per_run_count !== undefined ? { per_run_count: args.per_run_count } : {}),
          ...(dailyCap !== undefined ? { daily_cap: dailyCap } : {}),
          ...(args.total_target_count !== undefined ? { total_target_count: args.total_target_count } : {}),
          ...(stopAtMs !== undefined ? { stop_at_ms: stopAtMs } : {}),
          ...(args.allowed_channel_ids !== undefined ? { allowed_channel_ids: args.allowed_channel_ids } : {}),
          ...(args.auto_publish !== undefined ? { auto_publish: args.auto_publish } : {}),
          ...(args.activate !== undefined ? { activate: args.activate } : {}),
          ...(args.run_immediately !== undefined ? { run_immediately: args.run_immediately } : {}),
        };

        const data = await adminRequest<{ outcome: string; schedule: ScheduleRecordView; autonomous_publish_enabled?: boolean }>(
          "/api/v1/admin/schedules",
          {
            method: "POST",
            headers: { "idempotency-key": key },
            body: JSON.stringify(body),
          },
        );
        const taskBinding =
          args.project_id && args.task_id
            ? bindScheduleToAgentTask(scheduleId, args.project_id, args.task_id)
            : null;
        return okResult({ ok: true, ...data, ...(taskBinding ? { task_binding: taskBinding } : {}) });
      } catch (error) {
        return failResult(error);
      }
    },
  );

  server.registerTool(
    "autonomous_schedule_edit",
    {
      title: "Edit Autonomous Schedule",
      description:
        "Dynamically update schedule frequency (interval_minutes or time_taipei), per_run_count, daily_cap, cumulative total_target_count, stop_at_taipei cutoff, channels, or auto_publish while preserving CAS concurrency safety. Reuses unified Single-Owner authority and autonomous VPS helper provisioning.",
      inputSchema: {
        schedule_id: z.string().regex(ID_PATTERN).describe("Target schedule ID."),
        request_id: z.string().regex(ID_PATTERN).optional().describe("Idempotency request key."),
        expected_revision: z.number().int().positive().optional().describe("Current schedule revision for CAS; auto-fetched if omitted."),
        mode: z.enum(["interval", "daily"]).optional().describe("Switch schedule mode between 'interval' and 'daily'."),
        interval_minutes: z.number().int().min(1).max(1440).optional().describe("Updated interval in minutes."),
        time_taipei: z.string().regex(TAIPEI_TIME_PATTERN).optional().describe("Updated daily trigger time in Asia/Taipei (HH:MM)."),
        per_run_count: z.number().int().min(1).max(10).optional().describe("Updated lessons admitted per trigger."),
        daily_cap: z.number().int().min(1).max(20).optional().describe("Updated daily admission cap (policy max: 5)."),
        total_target_count: z.number().int().min(1).max(1000).optional().describe("Updated cumulative lesson target."),
        clear_total_target: z.boolean().optional().describe("Clear cumulative lesson target limit."),
        stop_at_taipei: z.string().min(4).max(64).optional().describe("Updated stop time in Asia/Taipei."),
        clear_stop_at: z.boolean().optional().describe("Clear stop time cutoff."),
        allowed_channel_ids: z.array(z.string().regex(CHANNEL_PATTERN)).min(1).max(100).optional().describe("Updated channel allowlist."),
        auto_publish: z.boolean().optional().describe("Updated auto_publish request flag."),
        run_immediately: z.boolean().optional().describe("Schedule next run immediately after applying edit."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const expectedRevision = await resolveRevision(args.schedule_id, args.expected_revision);
        const key = idempotencyKey("edit", args.request_id, { ...args, expectedRevision, nonce: args.request_id ? undefined : randomUUID() });
        const startMinute = args.time_taipei !== undefined ? parseTaipeiMinute(args.time_taipei) : undefined;
        const stopAtMs = args.stop_at_taipei !== undefined ? parseStopAtTaipei(args.stop_at_taipei) : undefined;

        const body: Record<string, unknown> = {
          expected_revision: expectedRevision,
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
          ...(args.interval_minutes !== undefined ? { interval_minutes: args.interval_minutes } : {}),
          ...(startMinute !== undefined ? { start_minute: startMinute } : {}),
          ...(args.per_run_count !== undefined ? { per_run_count: args.per_run_count } : {}),
          ...(args.daily_cap !== undefined ? { daily_cap: args.daily_cap } : {}),
          ...(args.total_target_count !== undefined ? { total_target_count: args.total_target_count } : {}),
          ...(args.clear_total_target !== undefined ? { clear_total_target: args.clear_total_target } : {}),
          ...(stopAtMs !== undefined ? { stop_at_ms: stopAtMs } : {}),
          ...(args.clear_stop_at !== undefined ? { clear_stop_at: args.clear_stop_at } : {}),
          ...(args.allowed_channel_ids !== undefined ? { allowed_channel_ids: args.allowed_channel_ids } : {}),
          ...(args.auto_publish !== undefined ? { auto_publish: args.auto_publish } : {}),
          ...(args.run_immediately !== undefined ? { run_immediately: args.run_immediately } : {}),
        };

        const data = await adminRequest<{ outcome: string; schedule: ScheduleRecordView; autonomous_publish_enabled?: boolean }>(
          `/api/v1/admin/schedules/${encodeURIComponent(args.schedule_id)}`,
          {
            method: "PUT",
            headers: { "idempotency-key": key },
            body: JSON.stringify(body),
          },
        );
        return okResult({ ok: true, ...data });
      } catch (error) {
        return failResult(error);
      }
    },
  );

  server.registerTool(
    "autonomous_schedule_control",
    {
      title: "Control Autonomous Schedule",
      description: "Start/activate, pause, resume, or stop/cancel an autonomous YouTube schedule. Reuses unified Single-Owner authority and autonomous VPS helper provisioning.",
      inputSchema: {
        schedule_id: z.string().regex(ID_PATTERN).describe("Target schedule ID."),
        action: z.enum(["ACTIVATE", "START", "PAUSE", "RESUME", "CANCEL", "STOP"]).describe("Lifecycle transition action."),
        request_id: z.string().regex(ID_PATTERN).optional().describe("Idempotency request key."),
        expected_revision: z.number().int().positive().optional().describe("Current schedule revision for CAS; auto-fetched if omitted."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const expectedRevision = await resolveRevision(args.schedule_id, args.expected_revision);
        const key = idempotencyKey("ctl", args.request_id, {
          schedule_id: args.schedule_id,
          action: args.action,
          expectedRevision,
          nonce: args.request_id ? undefined : randomUUID(),
        });
        const data = await adminRequest<{ outcome: string; schedule: ScheduleRecordView }>(
          `/api/v1/admin/schedules/${encodeURIComponent(args.schedule_id)}/control`,
          {
            method: "POST",
            headers: { "idempotency-key": key },
            body: JSON.stringify({ expected_revision: expectedRevision, action: args.action }),
          },
        );
        return okResult({ ok: true, ...data });
      } catch (error) {
        return failResult(error);
      }
    },
  );
}
