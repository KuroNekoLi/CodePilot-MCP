import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";

const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,158}$/);
const TAIPEI_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const taipeiTimeSchema = z.string().regex(TAIPEI_TIME_PATTERN);

function scheduleAdminConfig(env: NodeJS.ProcessEnv = process.env) {
  const baseUrl = (env.AUTONOMOUS_COORDINATOR_URL ?? env.BBC_WORKFLOW_COORDINATOR_URL ?? "").trim().replace(/\/+$/, "");
  const adminToken = (env.AUTONOMOUS_COORDINATOR_ADMIN_TOKEN ?? "").trim();
  if (!baseUrl || adminToken.length < 32 || !/^https?:\/\/.+/.test(baseUrl)) {
    throw Error("AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED");
  }
  return { baseUrl, adminToken };
}

function parseTaipeiTime(value: string): number {
  const match = TAIPEI_TIME_PATTERN.exec(value);
  if (!match) throw Error("AUTONOMOUS_SCHEDULE_TIME_INVALID");
  return Number(match[1]) * 60 + Number(match[2]);
}

function formatTaipeiTime(minute: number): string {
  const safe = Math.max(0, Math.min(1439, Math.trunc(minute)));
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`;
}

function enrichSchedule(schedule: unknown): unknown {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return schedule;
  const record = schedule as Record<string, unknown>;
  return typeof record.startMinute === "number"
    ? { ...record, time_taipei: formatTaipeiTime(record.startMinute) }
    : record;
}

async function adminRequest<T>(path: string, init: RequestInit = {}, idempotencyKey?: string): Promise<T> {
  const config = scheduleAdminConfig();
  const response = await fetch(new URL(path, config.baseUrl), {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      "x-coordinator-admin-token": config.adminToken,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
  });
  const body = await response.json().catch(() => null) as Record<string, any> | null;
  if (!response.ok) {
    const code = typeof body?.error?.code === "string" ? body.error.code : `COORDINATOR_HTTP_${response.status}`;
    throw Error(code);
  }
  return body as T;
}

const result = (data: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  structuredContent: data,
});

function errorResult(error: unknown, requestId?: string) {
  const raw = error instanceof Error ? error.message : "AUTONOMOUS_SCHEDULE_UNAVAILABLE";
  const code = /^(AUTONOMOUS|COORDINATOR|SCHEDULER)_[A-Z0-9_]{1,120}$/.test(raw) ? raw : "AUTONOMOUS_SCHEDULE_UNAVAILABLE";
  return { ...result({ code, ...(requestId ? { request_id: requestId } : {}) }), isError: true };
}

export function registerAutonomousSchedule(server: McpServer) {
  server.registerTool("autonomous_schedule_status", {
    title: "Read autonomous schedule status",
    description: "Read autonomous daily schedules, Asia/Taipei trigger times, active timers, and recent scheduler runs from the Coordinator.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    try {
      const data = await adminRequest<{
        scope: unknown;
        schedules: unknown[];
        timers: unknown[];
        recent_runs: unknown[];
      }>("/api/v1/admin/schedules");
      return result({
        ...data,
        schedules: data.schedules.map(enrichSchedule),
      });
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool("autonomous_schedule_create", {
    title: "Create autonomous daily schedule",
    description: "Create and optionally activate an Asia/Taipei daily autonomous English lesson schedule on the Coordinator (max 5 materials per day). Reuse request_id on retries.",
    inputSchema: z.strictObject({
      request_id: idSchema.optional(),
      schedule_id: idSchema.default("bbc-daily-0800"),
      time_taipei: taipeiTimeSchema.default("08:00"),
      daily_cap: z.number().int().min(1).max(5).default(5),
      allowed_channel_ids: z.array(idSchema).min(1).max(100).default(["UC16niRr50-MSBwiO3YDb3RA"]),
      activate: z.boolean().default(true),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const id = input.request_id ?? randomUUID();
    try {
      const startMinute = parseTaipeiTime(input.time_taipei);
      const data = await adminRequest<{ outcome: string; schedule: unknown }>("/api/v1/admin/schedules", {
        method: "POST",
        body: JSON.stringify({
          schedule_id: input.schedule_id,
          start_minute: startMinute,
          target_count: input.daily_cap,
          allowed_channel_ids: input.allowed_channel_ids,
          activate: input.activate,
        }),
      }, id);
      return result({ request_id: id, outcome: data.outcome, schedule: enrichSchedule(data.schedule) });
    } catch (error) {
      return errorResult(error, id);
    }
  });

  server.registerTool("autonomous_schedule_edit", {
    title: "Edit autonomous daily schedule",
    description: "Update the Asia/Taipei trigger time or daily cap (1-5) of an existing autonomous schedule using optimistic revision CAS.",
    inputSchema: z.strictObject({
      request_id: idSchema.optional(),
      schedule_id: idSchema,
      expected_revision: z.number().int().positive(),
      time_taipei: taipeiTimeSchema,
      daily_cap: z.number().int().min(1).max(5),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    const id = input.request_id ?? randomUUID();
    try {
      const startMinute = parseTaipeiTime(input.time_taipei);
      const data = await adminRequest<{ outcome: string; schedule: unknown }>(
        `/api/v1/admin/schedules/${encodeURIComponent(input.schedule_id)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            expected_revision: input.expected_revision,
            start_minute: startMinute,
            target_count: input.daily_cap,
          }),
        },
        id,
      );
      return result({ request_id: id, outcome: data.outcome, schedule: enrichSchedule(data.schedule) });
    } catch (error) {
      return errorResult(error, id);
    }
  });

  server.registerTool("autonomous_schedule_control", {
    title: "Control autonomous daily schedule",
    description: "Activate, pause, resume, or cancel an autonomous schedule on the Coordinator using optimistic revision CAS.",
    inputSchema: z.strictObject({
      request_id: idSchema.optional(),
      schedule_id: idSchema,
      expected_revision: z.number().int().positive(),
      action: z.enum(["ACTIVATE", "PAUSE", "RESUME", "CANCEL"]),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    const id = input.request_id ?? randomUUID();
    try {
      const data = await adminRequest<{ outcome: string; schedule: unknown }>(
        `/api/v1/admin/schedules/${encodeURIComponent(input.schedule_id)}/control`,
        {
          method: "POST",
          body: JSON.stringify({
            expected_revision: input.expected_revision,
            action: input.action,
          }),
        },
        id,
      );
      return result({ request_id: id, outcome: data.outcome, schedule: enrichSchedule(data.schedule) });
    } catch (error) {
      return errorResult(error, id);
    }
  });
}
