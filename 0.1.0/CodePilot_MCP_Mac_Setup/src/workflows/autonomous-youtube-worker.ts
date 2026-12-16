import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { MAINTENANCE_PROTOCOL } from "../coordinator/maintenance.js";
import { YOUTUBE_CHANNELS, type YoutubeChannel } from "../coordinator/bbc-retention.js";
import { fetchYoutubeChannelMetadata } from "../coordinator/bbc-client.js";
import type { CandidateVideoInput, DynamicRunRow, DynamicScheduleView } from "../coordinator/dynamic-scheduler.js";

export type AutonomousWorkerConfig = {
  coordinatorUrl: string;
  workerId: string;
  workerToken: string;
  agentSlot?: number;
  leaseMs?: number;
  pollIntervalMs?: number;
  discoverCandidates?: (
    channels: readonly YoutubeChannel[],
    schedule: DynamicScheduleView,
  ) => Promise<CandidateVideoInput[]>;
  executeJob?: (
    job: Record<string, unknown>,
    publicationLimits: Record<string, unknown>,
    client: AutonomousCoordinatorClient,
  ) => Promise<{
    completed?: boolean;
    stage?: string;
    checkpointPatch?: Record<string, unknown>;
    preparePublication?: {
      idempotency_key: string;
      manifest_hash: string;
      require_server_native?: boolean;
    };
  } | void>;
};

export type AutonomousCoordinatorClient = {
  request<T>(path: string, init?: RequestInit & { idempotencyKey?: string }): Promise<T>;
};

export function createAutonomousCoordinatorClient(config: {
  coordinatorUrl: string;
  workerToken: string;
  agentSlot?: number;
}): AutonomousCoordinatorClient {
  const baseUrl = config.coordinatorUrl.replace(/\/$/, "");
  const agentSlot = config.agentSlot ?? 1;
  return {
    async request<T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<T> {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${config.workerToken}`);
      headers.set("x-coordinator-agent-slot", String(agentSlot));
      const method = (init.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        headers.set("x-maintenance-protocol", String(MAINTENANCE_PROTOCOL));
      }
      if (init.idempotencyKey) {
        headers.set("idempotency-key", init.idempotencyKey);
      }
      if (init.body !== undefined && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      const response = await fetch(new URL(path, `${baseUrl}/`), {
        ...init,
        headers,
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!response.ok) {
        const err = parsed.error as { code?: string } | undefined;
        throw new Error(err?.code ?? `COORDINATOR_HTTP_${response.status}`);
      }
      return parsed as T;
    },
  };
}

export async function discoverChannelCandidates(
  channels: readonly YoutubeChannel[],
  limitPerChannel = 15,
): Promise<CandidateVideoInput[]> {
  const candidates: CandidateVideoInput[] = [];
  for (const channel of channels) {
    if (!channel.enabled) continue;
    const page = await fetchYoutubeChannelMetadata(channel, limitPerChannel, 1);
    for (const entry of page.entries) {
      if (!entry.published_at) continue;
      candidates.push({
        video_id: entry.id,
        title: entry.title,
        source_channel_id: entry.source_channel_id,
        source_channel_name: channel.name,
        source_url: entry.source_url,
        published_at: entry.published_at,
        ...(entry.live_status ? { live_status: entry.live_status } : {}),
      });
    }
  }
  return candidates;
}

function resolveAllowedChannels(schedule: DynamicScheduleView): YoutubeChannel[] {
  const allowed = new Set(schedule.allowedChannelIds);
  const matched = YOUTUBE_CHANNELS.filter((channel) => channel.enabled && allowed.has(channel.id));
  if (matched.length > 0) return matched;
  return schedule.allowedChannelIds.map((id) => ({
    id,
    handle: id,
    name: id,
    enabled: true,
  }));
}

export async function runAutonomousWorkerCycle(config: AutonomousWorkerConfig) {
  const client = createAutonomousCoordinatorClient(config);
  const claimDue = await client.request<{
    run: DynamicRunRow | null;
    schedule: DynamicScheduleView | null;
    admit_budget: number;
    maintenance_blocked: boolean;
    autonomous_publish_authorized: boolean;
  }>("/api/v1/workflows/bbc-pipeline-v1/autonomous-runs/claim-due", {
    method: "POST",
    body: JSON.stringify({ lease_ms: Math.min(config.leaseMs ?? 120_000, 600_000) }),
  });

  if (claimDue.maintenance_blocked) {
    return {
      status: "MAINTENANCE_PAUSED" as const,
      admitted_count: 0,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
  }

  let admittedCount = 0;
  let admittedRunId: string | null = null;
  let skippedDuplicates: string[] = [];

  if (claimDue.run && claimDue.schedule && claimDue.admit_budget > 0) {
    admittedRunId = claimDue.run.run_id;
    const channels = resolveAllowedChannels(claimDue.schedule);
    const candidates = config.discoverCandidates
      ? await config.discoverCandidates(channels, claimDue.schedule)
      : await discoverChannelCandidates(channels);
    const admitted = await client.request<{
      admitted_jobs: Array<{ job_id: string; job_key: string }>;
      skipped_duplicates: string[];
    }>(`/api/v1/workflows/bbc-pipeline-v1/autonomous-runs/${encodeURIComponent(claimDue.run.run_id)}/admit`, {
      method: "POST",
      idempotencyKey: `admit-${claimDue.run.run_id}`,
      body: JSON.stringify({ candidates }),
    });
    admittedCount = admitted.admitted_jobs.length;
    skippedDuplicates = admitted.skipped_duplicates;
  }

  if (!config.executeJob) {
    return {
      status: admittedRunId ? ("ADMITTED_AND_QUEUED" as const) : ("IDLE" as const),
      admitted_run_id: admittedRunId,
      admitted_count: admittedCount,
      skipped_duplicates: skippedDuplicates,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
  }

  const claimed = await client.request<{ job: Record<string, unknown> | null }>(
    "/api/v1/workflows/bbc-pipeline-v1/jobs/claim",
    {
      method: "POST",
      idempotencyKey: `claim-${randomUUID()}`,
      body: JSON.stringify({
        lease_ms: config.leaseMs ?? 300_000,
        agent_slot: config.agentSlot ?? 1,
      }),
    },
  );

  if (!claimed.job) {
    return {
      status: admittedRunId ? ("RUN_PROCESSED_NO_CLAIMABLE_JOB" as const) : ("IDLE" as const),
      admitted_run_id: admittedRunId,
      admitted_count: admittedCount,
      skipped_duplicates: skippedDuplicates,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
  }

  const jobId = String(claimed.job.job_id);
  const fencingToken = Number(claimed.job.fencing_token);
  const detail = await client.request<{
    job: Record<string, unknown>;
    publication_limits: Record<string, unknown>;
  }>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
    headers: { "x-fencing-token": String(fencingToken) },
  });

  const execResult = await config.executeJob(detail.job, detail.publication_limits, client);
  let publishPrepared = false;
  let publishHeld = false;

  if (execResult?.preparePublication) {
    const checkpoint = (detail.job.checkpoint ?? {}) as Record<string, unknown>;
    const wantsAutoPublish = checkpoint.auto_publish_requested === true || checkpoint.admitted_by !== "dynamic_scheduler";
    const authorized =
      checkpoint.admitted_by !== "dynamic_scheduler" ||
      Boolean(detail.publication_limits.autonomous_publish_authorized);
    if (wantsAutoPublish && authorized) {
      await client.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/publications/prepare`, {
        method: "POST",
        body: JSON.stringify({
          fencing_token: fencingToken,
          ...execResult.preparePublication,
        }),
      });
      publishPrepared = true;
    } else if (wantsAutoPublish && !authorized) {
      publishHeld = true;
      await client.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/checkpoint`, {
        method: "PUT",
        body: JSON.stringify({
          fencing_token: fencingToken,
          stage: execResult.stage ?? String(detail.job.stage),
          status: "REVIEW_REQUIRED",
          patch: {
            ...(execResult.checkpointPatch ?? {}),
            autonomous_publish_held: true,
            autonomous_publish_hold_reason: "COORDINATOR_AUTONOMOUS_PUBLISH_HOLD",
          },
        }),
      });
    }
  } else if (execResult?.completed || execResult?.checkpointPatch) {
    await client.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/checkpoint`, {
      method: "PUT",
      body: JSON.stringify({
        fencing_token: fencingToken,
        stage: execResult.stage ?? String(detail.job.stage),
        status: execResult.completed ? "COMPLETED" : "RETRYABLE",
        ...(execResult.checkpointPatch ? { patch: execResult.checkpointPatch } : {}),
      }),
    });
  }

  return {
    status: "JOB_PROCESSED" as const,
    admitted_run_id: admittedRunId,
    admitted_count: admittedCount,
    skipped_duplicates: skippedDuplicates,
    claimed_job_id: jobId,
    publish_prepared: publishPrepared,
    publish_held: publishHeld,
    autonomous_publish_authorized: Boolean(detail.publication_limits.autonomous_publish_authorized),
  };
}

async function commandExists(command: string, args: string[]): Promise<boolean> {
  try {
    await promisify(execFile)(command, args, { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export async function autonomousWorkerPreflight(config: Pick<AutonomousWorkerConfig, "coordinatorUrl" | "workerId" | "workerToken">) {
  const client = createAutonomousCoordinatorClient(config);
  const worker = await client.request<Record<string, unknown>>(
    `/api/v1/workers/${encodeURIComponent(config.workerId)}`,
    { method: "GET" },
  );
  const ytDlp = await commandExists(process.env.YT_DLP_PATH ?? "yt-dlp", ["--version"]);
  const ffmpeg = await commandExists(process.env.FFMPEG_PATH ?? "ffmpeg", ["-version"]);
  return {
    ok: true,
    worker,
    tools: {
      yt_dlp: ytDlp,
      ffmpeg,
    },
  };
}

export function loadAutonomousWorkerConfigFromEnv(): AutonomousWorkerConfig {
  const coordinatorUrl = process.env.BBC_WORKFLOW_COORDINATOR_URL?.trim() || process.env.WORKFLOW_COORDINATOR_URL?.trim();
  const workerId = process.env.BBC_WORKFLOW_WORKER_ID?.trim();
  const workerToken = process.env.BBC_WORKFLOW_WORKER_TOKEN?.trim();
  if (!coordinatorUrl || !workerId || !workerToken) {
    throw new Error("AUTONOMOUS_WORKER_ENV_REQUIRED");
  }
  const rawPoll = Number(process.env.AUTONOMOUS_WORKER_POLL_MS ?? 15_000);
  const pollIntervalMs = Number.isInteger(rawPoll) && rawPoll >= 1_000 ? rawPoll : 15_000;
  return {
    coordinatorUrl,
    workerId,
    workerToken,
    pollIntervalMs,
  };
}
