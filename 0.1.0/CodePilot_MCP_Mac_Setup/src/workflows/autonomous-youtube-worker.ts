import { createHash, randomUUID } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  downloadArtifactRemote,
  fetchYoutubeChannelMetadata,
  getRemoteJob,
  hashCanonical,
  listArtifactsRemote,
  listCategoriesRemote,
  listQualityReceiptsRemote,
  preparePublicationRemote,
  publicationStatusRemote,
  releaseRemote,
  resolveBbcArtifactRoot,
  startLeaseHeartbeat,
  submitReceiptRemote,
  uploadArtifactRemote,
  checkpointRemote,
  type RemoteConfig,
} from "../coordinator/bbc-client.js";
import { YOUTUBE_CHANNELS, type YoutubeChannel } from "../coordinator/bbc-retention.js";
import type { CandidateVideoInput, DynamicRunRow, DynamicScheduleView } from "../coordinator/dynamic-scheduler.js";
import { bbcVideoId } from "../coordinator/job-key.js";
import { MAINTENANCE_PROTOCOL } from "../coordinator/maintenance.js";
import { validateNativeArtifacts } from "./bbc-bootstrap.js";
import { bbcPreflight } from "./bbc-preflight.js";
import { canonicalBbcValidationPaths, validateBbcArtifacts } from "./bbc-quality.js";
import { runBbcQualityV3 } from "./bbc-quality-v3.js";
import {
  deterministicReasoningRequestId,
  postAutonomousReasoningRequest,
  resolveCodePilotConfigDir,
  writeAutonomousWorkerStatus,
} from "./autonomous-agent-bridge.js";

const exec = promisify(execFile);
const HASH = /^[a-f0-9]{64}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

const HYDRATED_ENV_KEYS = [
  "BBC_WORKFLOW_COORDINATOR_URL",
  "WORKFLOW_COORDINATOR_URL",
  "BBC_WORKFLOW_WORKER_ID",
  "BBC_WORKFLOW_MODE",
  "BBC_WORKFLOW_REQUIRE_COORDINATOR",
  "BBC_WORKFLOW_ARTIFACT_DIRECTORY",
  "YT_DLP_PATH",
  "FFMPEG_PATH",
  "FFPROBE_PATH",
  "PYTHON_PATH",
  "BBC_WHISPER_PATH",
  "BBC_WHISPER_MODEL",
  "BBC_WHISPER_LARGE_V3_MODEL",
  "BBC_QWEN_MODEL",
  "BBC_QWEN_PYTHON",
  "BBC_ELP_PROJECT_ROOT",
  "BBC_ELP_DART_PATH",
  "BBC_ELP_NATIVE_VALIDATOR",
  "CODEPILOT_DATA_DIR",
] as const;

export type AutonomousExecutorOutcome =
  | "ADVANCED"
  | "AWAITING_REASONING"
  | "BLOCKED"
  | "RETRYABLE"
  | "PUBLISHED"
  | "PUBLISH_HELD";

export type AutonomousExecutorResult = {
  completed?: boolean;
  stage?: string;
  outcome?: AutonomousExecutorOutcome;
  advancedToStage?: string;
  requestId?: string;
  publicationId?: string;
  publicationState?: string;
  checkpointPatch?: Record<string, unknown>;
  preparePublication?: {
    idempotency_key: string;
    manifest_hash: string;
    require_server_native?: boolean;
  };
};

export type AutonomousWorkerConfig = {
  coordinatorUrl: string;
  workerId: string;
  workerToken: string;
  agentSlot?: number;
  leaseMs?: number;
  pollIntervalMs?: number;
  recordStatus?: boolean;
  discoverCandidates?: (
    channels: readonly YoutubeChannel[],
    schedule: DynamicScheduleView,
  ) => Promise<CandidateVideoInput[]>;
  executeJob?: (
    job: Record<string, unknown>,
    publicationLimits: Record<string, unknown>,
    client: AutonomousCoordinatorClient,
  ) => Promise<AutonomousExecutorResult | void>;
};

export type AutonomousCoordinatorClient = {
  request<T>(path: string, init?: RequestInit & { idempotencyKey?: string }): Promise<T>;
};

function obj(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

function runtimeRoot(): string {
  return fileURLToPath(new URL("../../", import.meta.url));
}

function defaultLoadSecret(
  secretId: "bbc-worker",
  platform: NodeJS.Platform = process.platform,
  root: string = runtimeRoot(),
): string | null {
  if (platform === "win32") {
    const script = join(root, "scripts", "tunnel-key-windows.ps1");
    if (!existsSync(script)) return null;
    const res = spawnSync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Action", "load", "-SecretId", secretId],
      { encoding: "utf8", windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    if (res.status !== 0) return null;
    const value = (res.stdout ?? "").trim();
    return value && !/[\r\n\0]/.test(value) ? value : null;
  }
  if (platform === "darwin") {
    const script = join(root, "scripts", "tunnel-key-macos.sh");
    if (!existsSync(script)) return null;
    const res = spawnSync("/bin/bash", [script, "load", secretId], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0) return null;
    const value = (res.stdout ?? "").trim();
    return value && !/[\r\n\0]/.test(value) ? value : null;
  }
  return null;
}

export function hydrateAutonomousWorkerEnvironment(options: {
  env?: NodeJS.ProcessEnv;
  applyToProcessEnv?: boolean;
  configDir?: string;
  platform?: NodeJS.Platform;
  home?: string;
  root?: string;
  loadSecret?: (secretId: "bbc-worker") => string | null;
} = {}): NodeJS.ProcessEnv {
  const baseEnv = options.env ?? process.env;
  const resolved: NodeJS.ProcessEnv = { ...baseEnv };
  const disableFallback = resolved.AUTONOMOUS_WORKER_DISABLE_CONFIG_FALLBACK === "1";

  if (!disableFallback) {
    const platform = options.platform ?? process.platform;
    const configDir = options.configDir ?? resolveCodePilotConfigDir(resolved, platform, options.home ?? homedir());
    const configFile = join(configDir, "config.json");
    if (existsSync(configFile)) {
      try {
        const parsed = JSON.parse(readFileSync(configFile, "utf8")) as {
          dataDir?: unknown;
          env?: Record<string, unknown>;
        };
        if (parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)) {
          for (const key of HYDRATED_ENV_KEYS) {
            const candidate = parsed.env[key];
            if (!resolved[key]?.trim() && typeof candidate === "string" && candidate.trim()) {
              resolved[key] = candidate.trim();
            }
          }
        }
        if (!resolved.CODEPILOT_DATA_DIR?.trim() && typeof parsed.dataDir === "string" && parsed.dataDir.trim()) {
          resolved.CODEPILOT_DATA_DIR = parsed.dataDir.trim();
        }
      } catch {
        // Invalid config falls through to standard env check.
      }
    }

    if (!resolved.BBC_WORKFLOW_WORKER_TOKEN?.trim()) {
      const loader = options.loadSecret ?? ((id) => defaultLoadSecret(id, platform, options.root ?? runtimeRoot()));
      try {
        const secret = loader("bbc-worker")?.trim();
        if (secret) {
          resolved.BBC_WORKFLOW_WORKER_TOKEN = secret;
        }
      } catch {
        // Secret lookup failure falls through to AUTONOMOUS_WORKER_ENV_REQUIRED.
      }
    }
  }

  if (options.applyToProcessEnv !== false && options.env === undefined) {
    for (const key of HYDRATED_ENV_KEYS) {
      if (!process.env[key]?.trim() && resolved[key]?.trim()) {
        process.env[key] = resolved[key];
      }
    }
  }

  return resolved;
}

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
      headers.set("x-bbc-agent-slot", String(agentSlot));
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
    try {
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
    } catch {
      // Source failures remain isolated across channels.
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

function toRemoteConfig(config: Pick<AutonomousWorkerConfig, "coordinatorUrl" | "workerId" | "workerToken" | "agentSlot">): RemoteConfig {
  return {
    baseUrl: config.coordinatorUrl.replace(/\/$/, ""),
    workerId: config.workerId,
    token: config.workerToken,
    timeoutMs: 20_000,
    ...(config.agentSlot !== undefined ? { agentSlot: config.agentSlot } : { agentSlot: 1 }),
  };
}

async function commandExists(command: string, args: string[]): Promise<boolean> {
  try {
    await exec(command, args, { timeout: 5_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function strippedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(k)) {
      delete env[k];
    }
  }
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.LANG = "C.UTF-8";
  return env;
}

export async function resolveDownloadedM4aPath(
  dl: { path?: string; sha256?: string },
  videoId: string,
  destDir: string,
): Promise<string | undefined> {
  if (dl.path && existsSync(dl.path)) return dl.path;
  if (!dl.sha256 || !HASH.test(dl.sha256) || !existsSync(destDir)) return dl.path;
  const { createReadStream } = await import("node:fs");
  const { readdirSync } = await import("node:fs");
  const suffix = `[${videoId}].m4a`;
  const candidates = readdirSync(destDir).filter((name) => name.endsWith(suffix));
  if (candidates.length !== 1) return dl.path;
  const candidatePath = join(destDir, candidates[0]!);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(candidatePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex") === dl.sha256 ? candidatePath : dl.path;
}

async function runDownloadForVideo(
  videoId: string,
  destDir: string,
  signal: AbortSignal,
): Promise<{ status: string; path?: string; sha256?: string; full_decode?: boolean; error?: string }> {
  if (!VIDEO_ID_PATTERN.test(videoId)) throw new Error("BBC_VIDEO_ID_INVALID");
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const script = fileURLToPath(new URL("../../skills/youtube-download/workflow.py", import.meta.url));
  const python = process.env.PYTHON_PATH ?? (process.platform === "win32" ? "python" : "python3");
  const { stdout } = await exec(
    python,
    [script, "download", videoId, "--dest", destDir, "--format", "m4a", "--workers", "1", "--timeout", "180", "--full-decode"],
    {
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 4 * 1024 * 1024,
      signal,
      windowsHide: true,
    },
  );
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error("BBC_DOWNLOAD_EMPTY_OUTPUT");
  const parsed = JSON.parse(lines.at(-1)!) as {
    status: string;
    path?: string;
    sha256?: string;
    full_decode?: boolean;
    error?: string;
  };
  const resolvedPath = await resolveDownloadedM4aPath(parsed, videoId, destDir);
  return resolvedPath ? { ...parsed, path: resolvedPath } : parsed;
}

/** Prepare ELP Kit v1.2 chunks, staging extensionless cached SRT blobs with a `.srt` suffix. */
export async function runLearningKitPrepare(
  srtPath: string,
  workDir: string,
  signal: AbortSignal,
  videoId?: string,
): Promise<{ jobId: string; chunks: string[]; requests: Array<Record<string, unknown>> }> {
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const manifestFile = join(workDir, "manifest.json");
  const script = fileURLToPath(new URL("../../skills/learning-content/chatgpt-learning-kit/learning_kit.py", import.meta.url));
  const python = process.env.PYTHON_PATH ?? (process.platform === "win32" ? "python" : "python3");

  const readPreparedManifest = (): { jobId: string; chunks: string[]; requests: Array<Record<string, unknown>> } | null => {
    if (!existsSync(manifestFile)) return null;
    try {
      const manifest = obj(JSON.parse(readFileSync(manifestFile, "utf8")));
      const jobs = Array.isArray(manifest.jobs) ? manifest.jobs : [];
      if (jobs.length !== 1) return null;
      const jobMeta = obj(jobs[0]);
      const jobId = String(jobMeta.jobId ?? "");
      const chunks = Array.isArray(jobMeta.chunks) ? jobMeta.chunks.map(String) : [];
      if (!HASH.test(jobId) || !chunks.length) return null;
      const requests = chunks.map((chunkId) => {
        const reqPath = join(workDir, jobId, `${chunkId}.request.json`);
        return obj(JSON.parse(readFileSync(reqPath, "utf8")));
      });
      return { jobId, chunks, requests };
    } catch {
      return null;
    }
  };

  const existing = readPreparedManifest();
  if (existing) return existing;

  // Replace stale or empty manifests written by an earlier failed prepare attempt.
  rmSync(manifestFile, { force: true });

  let prepareSrtPath = srtPath;
  if (!srtPath.toLowerCase().endsWith(".srt")) {
    const safeStem = videoId && /^[A-Za-z0-9_-]{6,32}$/.test(videoId) ? videoId : "source";
    const inputDir = join(workDir, "_input");
    mkdirSync(inputDir, { recursive: true, mode: 0o700 });
    prepareSrtPath = join(inputDir, `${safeStem}.srt`);
    copyFileSync(srtPath, prepareSrtPath);
  }

  const { stdout } = await exec(python, [script, "prepare", "--srt", prepareSrtPath, "--work", workDir], {
    env: { ...strippedEnv(), PYTHONUTF8: "1", LANG: "C.UTF-8" },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    signal,
    windowsHide: true,
  });
  const prepared = obj(JSON.parse(stdout));
  const rows = Array.isArray(prepared.results) ? prepared.results : [];
  if (rows.length !== 1 || obj(rows[0]).status !== "prepared") {
    throw new Error("BBC_KIT_PREPARE_FAILED");
  }

  const loaded = readPreparedManifest();
  if (!loaded) throw new Error("BBC_KIT_MANIFEST_INVALID");
  return loaded;
}

function scheduleMetadata(job: Record<string, unknown>): {
  jobId: string;
  videoId: string;
  title: string;
  fence: number;
  stage: string;
  scheduleId: string;
  runId: string;
  checkpoint: Record<string, any>;
} {
  const jobId = String(job.job_id);
  const jobKey = String(job.job_key);
  const videoId = bbcVideoId(jobKey) ?? jobKey;
  const title = String(job.title ?? videoId);
  const fence = Number(job.fencing_token);
  const stage = String(job.stage);
  const checkpoint = obj(job.checkpoint);
  const scheduleId = typeof checkpoint.autonomous_schedule_id === "string" ? checkpoint.autonomous_schedule_id : "manual";
  const runId = typeof checkpoint.autonomous_run_id === "string" ? checkpoint.autonomous_run_id : "manual";
  return { jobId, videoId, title, fence, stage, scheduleId, runId, checkpoint };
}

async function pauseForReasoning(
  remote: RemoteConfig,
  job: Record<string, unknown>,
  stage: string,
  kind: string,
  summary: string,
  details: Record<string, unknown>,
  extraPatch: Record<string, unknown> = {},
): Promise<AutonomousExecutorResult> {
  const meta = scheduleMetadata(job);
  const requestId = deterministicReasoningRequestId(meta.jobId, stage, meta.fence);
  const pendingPayload = {
    schema: "autonomous-reasoning-pending-v1",
    request_id: requestId,
    schedule_id: meta.scheduleId,
    run_id: meta.runId,
    job_id: meta.jobId,
    video_id: meta.videoId,
    title: meta.title,
    stage,
    kind,
    fencing_token: meta.fence,
    requested_at: new Date().toISOString(),
    recovery_claim_required: true,
    recovery_instructions:
      "Use bbc_news_pipeline recovery-claim (expected_status=BLOCKED) and resume-context with the fresh fence. Perform the semantic work, submit a recovery_review receipt ({resolved:true, evidence:[...]}, omit receipt_sha256 for Runtime hashing), then clear autonomous_reasoning_pending on advance and verify the new Coordinator stage.",
    summary,
    details,
  };

  await checkpointRemote(remote, meta.jobId, meta.fence, {
    stage,
    status: "BLOCKED",
    patch: {
      ...extraPatch,
      autonomous_reasoning_pending: pendingPayload,
      autonomous_block_reason: `AWAITING_REASONING_${stage}`,
    },
  });

  postAutonomousReasoningRequest({
    schedule_id: meta.scheduleId,
    run_id: meta.runId,
    job_id: meta.jobId,
    video_id: meta.videoId,
    title: meta.title,
    stage,
    request_id: requestId,
    summary,
    fencing_token: meta.fence,
    details,
  });

  return {
    outcome: "AWAITING_REASONING",
    stage,
    requestId,
    checkpointPatch: { autonomous_reasoning_pending: pendingPayload },
  };
}

export function createProductionAutonomousJobExecutor(
  config: Pick<AutonomousWorkerConfig, "coordinatorUrl" | "workerId" | "workerToken" | "agentSlot">,
): NonNullable<AutonomousWorkerConfig["executeJob"]> {
  const remote = toRemoteConfig(config);

  return async (initialJob, publicationLimits) => {
    const meta = scheduleMetadata(initialJob);
    const { jobId, videoId, fence, stage } = meta;
    let cp = meta.checkpoint;

    const refresh = async () => {
      const fresh = await getRemoteJob(remote, jobId, fence);
      cp = obj(fresh.job.checkpoint);
      return fresh;
    };

    const artifactRoot = resolveBbcArtifactRoot();
    mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });

    if (stage === "DISCOVERY") {
      const hint = (await runBbcQualityV3(remote, { op: "source-probe", jobId, fence })) as Record<string, any>;
      if (hint.status === "RETRYABLE") {
        await checkpointRemote(remote, jobId, fence, {
          stage: "DISCOVERY",
          status: "RETRYABLE",
          patch: { autonomous_last_probe: hint },
        });
        return { outcome: "RETRYABLE", stage: "DISCOVERY" };
      }
      if (hint.status !== "READY") {
        await checkpointRemote(remote, jobId, fence, {
          stage: "DISCOVERY",
          status: "BLOCKED",
          patch: { autonomous_block_reason: String(hint.reason ?? "SOURCE_PROBE_BLOCKED") },
        });
        return { outcome: "BLOCKED", stage: "DISCOVERY" };
      }
      await checkpointRemote(remote, jobId, fence, { stage: "DISCOVERY", status: "PENDING" });
      return { outcome: "ADVANCED", stage: "DISCOVERY", advancedToStage: "DOWNLOAD" };
    }

    if (stage === "DOWNLOAD") {
      const hashes = obj(cp.hashes);
      let mediaSha = typeof hashes.media === "string" && HASH.test(hashes.media) ? hashes.media : undefined;
      let localMediaPath: string | undefined;

      const artifactsRes = await listArtifactsRemote(remote, jobId, fence);
      const hasMediaRef = (sha: string) =>
        artifactsRes.artifacts.some((a) => a.sha256 === sha && a.artifact_type === "media");

      if (!mediaSha || !hasMediaRef(mediaSha)) {
        const dlDest = join(artifactRoot, "autonomous-downloads", videoId);
        const dl = await runDownloadForVideo(videoId, dlDest, AbortSignal.timeout(240_000));
        if (dl.status === "DOWNLOAD_FAILED" || !dl.path || !dl.sha256 || dl.full_decode !== true) {
          await checkpointRemote(remote, jobId, fence, {
            stage: "DOWNLOAD",
            status: "RETRYABLE",
            patch: { autonomous_download_error: dl.error ?? "DOWNLOAD_FAILED" },
          });
          return { outcome: "RETRYABLE", stage: "DOWNLOAD" };
        }
        const relCheck = relative(artifactRoot, dl.path);
        if (!relCheck || relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
          throw new Error("BBC_DOWNLOAD_OUTSIDE_ARTIFACT_ROOT");
        }
        const uploaded = obj(
          await uploadArtifactRemote(remote, {
            jobId,
            fencingToken: fence,
            filePath: dl.path,
            artifactType: "media",
            schemaVersion: "bbc-source-media-v1",
            expectedSha256: dl.sha256,
          }),
        );
        mediaSha = String(uploaded.sha256);
        localMediaPath = dl.path;
        await checkpointRemote(remote, jobId, fence, {
          stage: "DOWNLOAD",
          status: "RUNNING",
          checkpoint: { hashes: { ...hashes, media: mediaSha } },
        });
        await refresh();
      }

      const receipts = (await listQualityReceiptsRemote(remote, jobId, fence)).receipts;
      const hasMediaReceipt = receipts.some(
        (r) => r.stage === "DOWNLOAD" && r.receipt_type === "media_validation" && r.dependency_hash === mediaSha,
      );
      if (obj(cp.v3_preflight).status !== "READY" || !hasMediaReceipt) {
        const preflight = obj(
          await runBbcQualityV3(remote, {
            op: "preflight",
            jobId,
            fence,
            ...(localMediaPath ? { mediaPath: localMediaPath } : {}),
          }),
        );
        if (preflight.status === "BLOCKED") {
          await checkpointRemote(remote, jobId, fence, {
            stage: "DOWNLOAD",
            status: "BLOCKED",
            patch: { autonomous_block_reason: String(preflight.reason ?? "V3_PREFLIGHT_BLOCKED") },
          });
          return { outcome: "BLOCKED", stage: "DOWNLOAD" };
        }
        if (preflight.status !== "READY") {
          await checkpointRemote(remote, jobId, fence, {
            stage: "DOWNLOAD",
            status: "RETRYABLE",
            patch: { autonomous_block_reason: String(preflight.reason ?? "V3_PREFLIGHT_RETRYABLE") },
          });
          return { outcome: "RETRYABLE", stage: "DOWNLOAD" };
        }
        await refresh();
      }

      const capState = obj(cp.v3_source_caption);
      if (!capState.status || capState.status === "RETRYABLE") {
        let cap = obj(await runBbcQualityV3(remote, { op: "captions", jobId, fence }));
        if (cap.status === "RETRYABLE") {
          cap = obj(await runBbcQualityV3(remote, { op: "captions", jobId, fence }));
        }
        await refresh();
      }

      await checkpointRemote(remote, jobId, fence, { stage: "DOWNLOAD", status: "PENDING" });
      return { outcome: "ADVANCED", stage: "DOWNLOAD", advancedToStage: "CLASSIFICATION" };
    }

    if (stage === "CLASSIFICATION") {
      if (typeof cp.category === "string" && cp.category.trim().length > 0 && cp.autonomous_reasoning_cleared === true) {
        await checkpointRemote(remote, jobId, fence, { stage: "CLASSIFICATION", status: "PENDING" });
        return { outcome: "ADVANCED", stage: "CLASSIFICATION", advancedToStage: "TRANSCRIPTION" };
      }
      const taxonomy = await listCategoriesRemote(remote);
      return pauseForReasoning(
        remote,
        initialJob,
        "CLASSIFICATION",
        "classification",
        `Choose ELP taxonomy category for "${meta.title}" (${videoId}), checkpoint category (and category_resolution if creating), then advance to TRANSCRIPTION.`,
        {
          taxonomy_hash: taxonomy.taxonomy_hash,
          categories: taxonomy.categories,
          caption_source_state: obj(cp.v3_source_caption).source_state ?? "UNKNOWN",
          recommended_mcp_tool: "bbc_news_pipeline",
        },
        { autonomous_available_categories: taxonomy.categories },
      );
    }

    if (stage === "TRANSCRIPTION") {
      const cap = obj(cp.v3_source_caption);
      const canTryPublisher =
        cp.v3_publisher_fallback !== true &&
        cp.v3_transcript_path !== "ASR" &&
        cap.source_state === "PROVIDED_EN" &&
        cap.status === "AVAILABLE";

      if (canTryPublisher) {
        const plan = obj(await runBbcQualityV3(remote, { op: "publisher-plan", jobId, fence }));
        await refresh();
        if (plan.status !== "FALLBACK" && cp.v3_publisher_fallback !== true) {
          const samples = Array.isArray(plan.samples) ? (plan.samples as Array<{ index: number; start_ms: number; end_ms: number }>) : [];
          let fellBack = false;
          const sampledShas: string[] = [];
          for (const sample of samples) {
            const sampleRes = obj(
              await runBbcQualityV3(remote, { op: "publisher-sample", jobId, fence, windowIndex: sample.index }),
            );
            await refresh();
            if (sampleRes.status === "FALLBACK" || cp.v3_publisher_fallback === true) {
              fellBack = true;
              break;
            }
            if (typeof sampleRes.artifact_sha256 === "string") {
              sampledShas.push(sampleRes.artifact_sha256);
            }
          }
          if (!fellBack && cp.v3_publisher_fallback !== true) {
            return pauseForReasoning(
              remote,
              initialJob,
              "TRANSCRIPTION",
              "publisher_transcript_review",
              `Official caption fast lane prepared for "${meta.title}" (${videoId}). Review source caption + sampled audio (${samples.length} sample(s)), call quality-v3 op=publisher-accept with decision file, then advance to SUBTITLE_GENERATION.`,
              {
                transcript_route: "PUBLISHER",
                caption_sha256: cap.sha256,
                plan_sha256: plan.artifact_sha256 ?? obj(cp.v3_publisher_plan).sha256,
                sample_count: samples.length,
                sample_shas: sampledShas,
                recommended_ops: ["artifact-download", "quality-v3(publisher-accept)", "advance"],
              },
            );
          }
        }
      }

      // ASR fallback or primary full ASR path
      if (!obj(cp.v3_full_asr).sha256) {
        const w0 = obj(await runBbcQualityV3(remote, { op: "full-window", jobId, fence, windowIndex: 0, language: "auto" }));
        const windowCount = Number(w0.window_count ?? 1);
        for (let idx = 1; idx < windowCount; idx++) {
          await runBbcQualityV3(remote, { op: "full-window", jobId, fence, windowIndex: idx, language: "auto" });
        }
        await runBbcQualityV3(remote, { op: "full-summary", jobId, fence });
        await refresh();
      }

      const fullAsr = obj(cp.v3_full_asr);
      return pauseForReasoning(
        remote,
        initialJob,
        "TRANSCRIPTION",
        "asr_transcript_review",
        `Full Whisper ASR transcript prepared for "${meta.title}" (${videoId}). Review every segment against the source evidence. Resolve discrepancies using quality-v3 correct when needed, then run revalidate with a complete hash-bound ASR review JSON before advancing to SUBTITLE_GENERATION.`,
        {
          transcript_route: "ASR",
          asr_candidate_sha256: fullAsr.sha256,
          media_sha256: obj(cp.hashes).media,
          window_count: Array.isArray(fullAsr.windows) ? fullAsr.windows.length : 1,
          recommended_ops: ["artifact-download", "quality-v3(correct if needed)", "quality-v3(revalidate)", "quality-receipt(recovery_review)", "advance"],
        },
      );
    }

    if (stage === "SUBTITLE_GENERATION") {
      return pauseForReasoning(
        remote,
        initialJob,
        "SUBTITLE_GENERATION",
        "bilingual_subtitle_generation",
        `Author bilingual English + Traditional Chinese SRT for "${meta.title}" (${videoId}), upload bilingual_srt_candidate, submit translation_review receipt, then advance to SUBTITLE_REVIEW.`,
        {
          transcript_route: cp.v3_transcript_path ?? null,
          media_sha256: obj(cp.hashes).media ?? null,
          caption_sha256: obj(cp.v3_source_caption).sha256 ?? null,
          publisher_review_sha256: obj(cp.v3_publisher_gate).review_sha256 ?? null,
          asr_candidate_sha256: obj(cp.v3_full_asr).sha256 ?? null,
          recommended_ops: ["artifact-download", "artifact-upload(bilingual_srt_candidate)", "quality-receipt(translation_review)", "advance"],
        },
      );
    }

    if (stage === "SUBTITLE_REVIEW") {
      const refs = (await listArtifactsRemote(remote, jobId, fence)).artifacts;
      const hashes = obj(cp.hashes);
      const subSha =
        (typeof hashes.subtitle === "string" && HASH.test(hashes.subtitle) ? hashes.subtitle : undefined) ??
        refs
          .filter((a) => a.artifact_type === "bilingual_srt_candidate" || a.artifact_type === "bilingual_srt")
          .sort((a, b) => Number(b.created_at_ms ?? 0) - Number(a.created_at_ms ?? 0))[0]?.sha256 as string | undefined;

      if (!subSha || !HASH.test(subSha)) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "SUBTITLE_REVIEW",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "SUBTITLE_CANDIDATE_MISSING" },
        });
        return { outcome: "BLOCKED", stage: "SUBTITLE_REVIEW" };
      }

      const downloadedSub = await downloadArtifactRemote(remote, jobId, fence, subSha);
      const existingComp = obj(cp.v3_comparison);
      let comparisonSha =
        typeof existingComp.sha256 === "string" && existingComp.subtitle_sha256 === subSha
          ? existingComp.sha256
          : undefined;
      let compareSummary: Record<string, unknown> = {};

      if (!comparisonSha) {
        const compared = obj(
          await runBbcQualityV3(remote, { op: "compare", jobId, fence, subtitlePath: downloadedSub.local_cache_path }),
        );
        comparisonSha = String(compared.artifact_sha256);
        compareSummary = {
          cues: compared.cues,
          review_candidates: compared.review_candidates,
          gaps: compared.gaps,
          source_review_candidates: compared.source_review_candidates,
        };
        await refresh();
      }

      return pauseForReasoning(
        remote,
        initialJob,
        "SUBTITLE_REVIEW",
        "subtitle_quality_v2_review",
        `Subtitle comparison ready for "${meta.title}" (${videoId}). Review cues/gaps under bbc-quality-policy-v2, validate decision JSON via bbc-quality-policy.mjs, run quality-v3 op=freeze, then advance to LEARNING_CONTENT_GENERATION.`,
        {
          subtitle_candidate_sha256: subSha,
          comparison_sha256: comparisonSha,
          transcript_route: cp.v3_transcript_path ?? null,
          publisher_review_sha256: obj(cp.v3_publisher_gate).review_sha256 ?? null,
          ...compareSummary,
          recommended_ops: ["artifact-download", "quality-v3(freeze)", "advance"],
        },
      );
    }

    if (stage === "LEARNING_CONTENT_GENERATION") {
      const subtitleSha = String(obj(cp.hashes).subtitle ?? "");
      if (!HASH.test(subtitleSha)) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "LEARNING_CONTENT_GENERATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "FROZEN_SUBTITLE_REQUIRED" },
        });
        return { outcome: "BLOCKED", stage: "LEARNING_CONTENT_GENERATION" };
      }

      const downloadedSub = await downloadArtifactRemote(remote, jobId, fence, subtitleSha);
      const workDir = join(artifactRoot, "auto-kit", `${videoId}-${subtitleSha.slice(0, 12)}`);
      const prepared = await runLearningKitPrepare(downloadedSub.local_cache_path, workDir, AbortSignal.timeout(60_000), videoId);

      return pauseForReasoning(
        remote,
        initialJob,
        "LEARNING_CONTENT_GENERATION",
        "elp_learning_kit_authoring",
        `ELP Kit v1.2 prepare complete for "${meta.title}" (${videoId}) (${prepared.chunks.length} chunk(s)). Author chunk response(s), assemble draft, upload learning_content_candidate, submit learning_review receipt, then advance to CONTENT_VALIDATION.`,
        {
          subtitle_sha256: subtitleSha,
          kit_work_dir: workDir,
          kit_job_id: prepared.jobId,
          chunk_ids: prepared.chunks,
          recommended_ops: ["learning_kit(assemble)", "artifact-upload(learning_content_candidate)", "quality-receipt(learning_review)", "advance"],
        },
      );
    }

    if (stage === "CONTENT_VALIDATION") {
      const hashes = obj(cp.hashes);
      const mediaHash = String(hashes.media ?? "");
      const subtitleHash = String(hashes.subtitle ?? "");
      const learningHash = String(hashes.learning_content ?? "");
      if (![mediaHash, subtitleHash, learningHash].every((h) => HASH.test(h))) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "CONTENT_VALIDATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "CONTENT_VALIDATION_HASHES_MISSING" },
        });
        return { outcome: "BLOCKED", stage: "CONTENT_VALIDATION" };
      }

      const [mediaDl, subDl, learnDl, refsRes] = await Promise.all([
        downloadArtifactRemote(remote, jobId, fence, mediaHash),
        downloadArtifactRemote(remote, jobId, fence, subtitleHash),
        downloadArtifactRemote(remote, jobId, fence, learningHash),
        listArtifactsRemote(remote, jobId, fence),
      ]);

      const hasLearningAtStage = refsRes.artifacts.some(
        (a) =>
          a.stage === "CONTENT_VALIDATION" &&
          a.artifact_type === "learning_content" &&
          a.sha256 === learningHash &&
          a.dependency_hash === subtitleHash,
      );
      if (!hasLearningAtStage) {
        await uploadArtifactRemote(remote, {
          jobId,
          fencingToken: fence,
          filePath: learnDl.local_cache_path,
          artifactType: "learning_content",
          schemaVersion: "elp-learning-content-v1.2",
          dependencyHash: subtitleHash,
          expectedSha256: learningHash,
        });
      }

      const nonEnglish = Array.isArray(cp.non_english_cue_indexes)
        ? (cp.non_english_cue_indexes as unknown[]).filter(Number.isSafeInteger) as number[]
        : [];
      const canonical = await canonicalBbcValidationPaths({
        video_id: videoId,
        library_root: artifactRoot,
        media_path: mediaDl.local_cache_path,
        subtitle_path: subDl.local_cache_path,
        learning_content_path: learnDl.local_cache_path,
        media_hash: mediaHash,
        subtitle_hash: subtitleHash,
        learning_content_hash: learningHash,
      });

      let validation: Awaited<ReturnType<typeof validateBbcArtifacts>>;
      try {
        validation = await validateBbcArtifacts({
          video_id: videoId,
          media_path: canonical.media_path,
          subtitle_path: canonical.subtitle_path,
          learning_content_path: canonical.learning_content_path,
          media_hash: mediaHash,
          subtitle_hash: subtitleHash,
          learning_content_hash: learningHash,
          non_english_cues: nonEnglish,
          library_root: artifactRoot,
          signal: AbortSignal.timeout(90_000),
        });
      } finally {
        if (canonical.staged) {
          try {
            rmSync(join(canonical.media_path, ".."), { recursive: true, force: true });
          } catch {
            // Non-fatal temp cleanup.
          }
        }
      }

      if (!validation.ok) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "CONTENT_VALIDATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "CONTENT_VALIDATION_FAILED", content_validation_result: validation },
        });
        return { outcome: "BLOCKED", stage: "CONTENT_VALIDATION" };
      }

      const combined = hashCanonical({ media: mediaHash, subtitle: subtitleHash, learning_content: learningHash });
      const payload = { ...validation, validator_version: "bbc-quality-v1", validated_at: new Date().toISOString() };
      await submitReceiptRemote(remote, jobId, fence, {
        receiptType: "content_validation",
        receiptSha256: hashCanonical(payload),
        dependencyHash: combined,
        validatorVersion: "bbc-quality-v1",
        payload,
      });

      await checkpointRemote(remote, jobId, fence, {
        stage: "CONTENT_VALIDATION",
        status: "PENDING",
        checkpoint: { content_validation_ok: true },
      });
      return { outcome: "ADVANCED", stage: "CONTENT_VALIDATION", advancedToStage: "NATIVE_VALIDATION" };
    }

    if (stage === "NATIVE_VALIDATION") {
      const hashes = obj(cp.hashes);
      const mediaHash = String(hashes.media ?? "");
      const subtitleHash = String(hashes.subtitle ?? "");
      const learningHash = String(hashes.learning_content ?? "");
      if (![mediaHash, subtitleHash, learningHash].every((h) => HASH.test(h))) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "NATIVE_VALIDATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "NATIVE_VALIDATION_HASHES_MISSING" },
        });
        return { outcome: "BLOCKED", stage: "NATIVE_VALIDATION" };
      }

      const [subDl, learnDl] = await Promise.all([
        downloadArtifactRemote(remote, jobId, fence, subtitleHash),
        downloadArtifactRemote(remote, jobId, fence, learningHash),
      ]);
      const native = validateNativeArtifacts(process.env, subDl.local_cache_path, learnDl.local_cache_path);
      if (native.status !== "PASSED" || native.subtitle_sha256 !== subtitleHash || native.learning_content_sha256 !== learningHash) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "NATIVE_VALIDATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "NATIVE_VALIDATION_FAILED" },
        });
        return { outcome: "BLOCKED", stage: "NATIVE_VALIDATION" };
      }

      const combined = hashCanonical({ media: mediaHash, subtitle: subtitleHash, learning_content: learningHash });
      const payload = {
        status: "PASSED",
        engine: native.engine,
        media_sha256: mediaHash,
        subtitle_sha256: subtitleHash,
        learning_content_sha256: learningHash,
        report_digest: hashCanonical(native.report),
      };
      await submitReceiptRemote(remote, jobId, fence, {
        receiptType: "native_validation",
        receiptSha256: hashCanonical(payload),
        dependencyHash: combined,
        validatorVersion: "elp-dart-vm-v1",
        payload,
      });
      await checkpointRemote(remote, jobId, fence, { stage: "NATIVE_VALIDATION", status: "PENDING" });
      return { outcome: "ADVANCED", stage: "NATIVE_VALIDATION", advancedToStage: "LOCAL_PUBLICATION" };
    }

    if (stage === "LOCAL_PUBLICATION") {
      const hashes = obj(cp.hashes);
      const mediaHash = String(hashes.media ?? "");
      const subtitleHash = String(hashes.subtitle ?? "");
      const learningHash = String(hashes.learning_content ?? "");
      if (![mediaHash, subtitleHash, learningHash].every((h) => HASH.test(h))) {
        await checkpointRemote(remote, jobId, fence, {
          stage: "LOCAL_PUBLICATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "LOCAL_PUBLICATION_HASHES_MISSING" },
        });
        return { outcome: "BLOCKED", stage: "LOCAL_PUBLICATION" };
      }

      const [subDl, learnDl] = await Promise.all([
        downloadArtifactRemote(remote, jobId, fence, subtitleHash),
        downloadArtifactRemote(remote, jobId, fence, learningHash),
      ]);
      const finalPre = obj(
        await runBbcQualityV3(remote, {
          op: "final-preflight",
          jobId,
          fence,
          subtitlePath: subDl.local_cache_path,
          learningPath: learnDl.local_cache_path,
        }),
      );
      if (finalPre.status !== "READY") {
        await checkpointRemote(remote, jobId, fence, {
          stage: "LOCAL_PUBLICATION",
          status: "BLOCKED",
          patch: { autonomous_block_reason: "FINAL_PREFLIGHT_BLOCKED", final_preflight: finalPre },
        });
        return { outcome: "BLOCKED", stage: "LOCAL_PUBLICATION" };
      }

      const combined = hashCanonical({ media: mediaHash, subtitle: subtitleHash, learning_content: learningHash });
      const payload = {
        status: "READY",
        media_sha256: mediaHash,
        subtitle_sha256: subtitleHash,
        learning_content_sha256: learningHash,
        final_preflight_sha256: finalPre.artifact_sha256,
      };
      await submitReceiptRemote(remote, jobId, fence, {
        receiptType: "local_publication",
        receiptSha256: hashCanonical(payload),
        dependencyHash: combined,
        validatorVersion: "bbc-v3-local-pub-v1",
        payload,
      });
      await checkpointRemote(remote, jobId, fence, { stage: "LOCAL_PUBLICATION", status: "PENDING" });
      return { outcome: "ADVANCED", stage: "LOCAL_PUBLICATION", advancedToStage: "FIREBASE_SYNCHRONIZATION" };
    }

    if (stage === "FIREBASE_SYNCHRONIZATION") {
      const hashes = obj(cp.hashes);
      const subtitleHash = String(hashes.subtitle ?? "");
      const learningHash = String(hashes.learning_content ?? "");
      if (HASH.test(subtitleHash) && HASH.test(learningHash)) {
        const [subDl, learnDl] = await Promise.all([
          downloadArtifactRemote(remote, jobId, fence, subtitleHash),
          downloadArtifactRemote(remote, jobId, fence, learningHash),
        ]);
        const pre = obj(
          await runBbcQualityV3(remote, {
            op: "final-preflight",
            jobId,
            fence,
            subtitlePath: subDl.local_cache_path,
            learningPath: learnDl.local_cache_path,
          }),
        );
        if (pre.status !== "READY") {
          await checkpointRemote(remote, jobId, fence, {
            stage: "FIREBASE_SYNCHRONIZATION",
            status: "BLOCKED",
            patch: { autonomous_block_reason: "FINAL_PREFLIGHT_BLOCKED" },
          });
          return { outcome: "BLOCKED", stage: "FIREBASE_SYNCHRONIZATION" };
        }
      }

      const listed = await listArtifactsRemote(remote, jobId, fence);
      const manifestHash = String(listed.manifest_hash ?? "");
      if (!HASH.test(manifestHash)) {
        throw new Error("BBC_PUBLICATION_MANIFEST_HASH_REQUIRED");
      }

      const idempotencyKey = `auto-pub-${createHash("sha256")
        .update(JSON.stringify([meta.scheduleId, jobId, manifestHash]))
        .digest("hex")
        .slice(0, 32)}`;

      const wantsAutoPublish = cp.auto_publish_requested === true || cp.admitted_by !== "dynamic_scheduler";
      const authorized =
        cp.admitted_by !== "dynamic_scheduler" || Boolean(publicationLimits.autonomous_publish_authorized);

      if (!wantsAutoPublish || !authorized) {
        return {
          stage: "FIREBASE_SYNCHRONIZATION",
          preparePublication: { idempotency_key: idempotencyKey, manifest_hash: manifestHash },
        };
      }

      const prep = obj(await preparePublicationRemote(remote, jobId, fence, idempotencyKey, manifestHash));
      const publicationId = String(prep.publication_id ?? "");
      let publicationState = String(prep.state ?? "REQUESTED");
      const deadline = Date.now() + 90_000;

      while (publicationId && !["COMPLETED", "PERMANENT_FAILURE"].includes(publicationState) && Date.now() < deadline) {
        await delay(3_000);
        try {
          const st = obj(await publicationStatusRemote(remote, jobId, publicationId));
          publicationState = String(st.state ?? publicationState);
          if (publicationState === "COMPLETED" || publicationState === "PERMANENT_FAILURE") break;
        } catch {
          // Bounded poll retry.
        }
      }

      return {
        outcome: publicationState === "PERMANENT_FAILURE" ? "BLOCKED" : "PUBLISHED",
        stage: "FIREBASE_SYNCHRONIZATION",
        publicationId,
        publicationState,
      };
    }

    // FINAL_VERIFICATION or unknown stage
    return {
      outcome: "BLOCKED",
      stage,
      checkpointPatch: { autonomous_block_reason: `UNSUPPORTED_AUTONOMOUS_STAGE_${stage}` },
    };
  };
}

export async function runAutonomousWorkerCycle(config: AutonomousWorkerConfig) {
  const client = createAutonomousCoordinatorClient(config);
  const remote = toRemoteConfig(config);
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
    const out = {
      status: "MAINTENANCE_PAUSED" as const,
      admitted_count: 0,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
    if (config.recordStatus === true) {
      writeAutonomousWorkerStatus({ worker_id: config.workerId, pid: process.pid, last_cycle: out });
    }
    return out;
  }

  let admittedCount = 0;
  let admittedRunId: string | null = null;
  let skippedDuplicates: string[] = [];
  let preferredJobKey: string | undefined;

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
    preferredJobKey = admitted.admitted_jobs[0]?.job_key;
  }

  if (!config.executeJob) {
    const out = {
      status: admittedRunId ? ("ADMITTED_AND_QUEUED" as const) : ("IDLE" as const),
      admitted_run_id: admittedRunId,
      admitted_count: admittedCount,
      skipped_duplicates: skippedDuplicates,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
    if (config.recordStatus === true) {
      writeAutonomousWorkerStatus({ worker_id: config.workerId, pid: process.pid, last_cycle: out });
    }
    return out;
  }

  let claimed = await client.request<{ job: Record<string, unknown> | null }>(
    "/api/v1/workflows/bbc-pipeline-v1/jobs/claim",
    {
      method: "POST",
      idempotencyKey: `claim-${randomUUID()}`,
      body: JSON.stringify({
        lease_ms: config.leaseMs ?? 300_000,
        agent_slot: config.agentSlot ?? 1,
        source_admission_protocol: 1,
        autonomous_only: true,
        ...(preferredJobKey ? { job_key: preferredJobKey } : {}),
      }),
    },
  );

  // If preferredJobKey wasn't immediately claimable, fall back to any claimable autonomous job.
  if (!claimed.job && preferredJobKey) {
    claimed = await client.request<{ job: Record<string, unknown> | null }>(
      "/api/v1/workflows/bbc-pipeline-v1/jobs/claim",
      {
        method: "POST",
        idempotencyKey: `claim-any-${randomUUID()}`,
        body: JSON.stringify({
          lease_ms: config.leaseMs ?? 300_000,
          agent_slot: config.agentSlot ?? 1,
          source_admission_protocol: 1,
          autonomous_only: true,
        }),
      },
    );
  }

  if (!claimed.job) {
    const out = {
      status: admittedRunId ? ("RUN_PROCESSED_NO_CLAIMABLE_JOB" as const) : ("IDLE" as const),
      admitted_run_id: admittedRunId,
      admitted_count: admittedCount,
      skipped_duplicates: skippedDuplicates,
      claimed_job_id: null,
      autonomous_publish_authorized: claimDue.autonomous_publish_authorized,
    };
    if (config.recordStatus === true) {
      writeAutonomousWorkerStatus({ worker_id: config.workerId, pid: process.pid, last_cycle: out });
    }
    return out;
  }

  const jobId = String(claimed.job.job_id);
  const jobKey = String(claimed.job.job_key);
  let publishPrepared = false;
  let publishHeld = false;
  let published = false;
  let publicationId: string | undefined;
  let publicationState: string | undefined;
  let finalOutcome: AutonomousExecutorOutcome | undefined;
  let finalStage = String(claimed.job.stage);
  let requestId: string | undefined;
  let lastAutonomousPublishAuthorized = false;

  const MAX_STAGE_STEPS_PER_CYCLE = 12;
  let currentClaimedJob: Record<string, unknown> | null = claimed.job;

  for (let step = 0; step < MAX_STAGE_STEPS_PER_CYCLE && currentClaimedJob; step++) {
    const fencingToken = Number(currentClaimedJob.fencing_token);
    const detail = await client.request<{
      job: Record<string, unknown>;
      publication_limits: Record<string, unknown>;
    }>(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: "GET",
      headers: { "x-fencing-token": String(fencingToken) },
    });
    lastAutonomousPublishAuthorized = Boolean(detail.publication_limits.autonomous_publish_authorized);
    finalStage = String(detail.job.stage);

    const heartbeat = startLeaseHeartbeat(remote, jobId, fencingToken);
    let execResult: AutonomousExecutorResult | void;
    try {
      await heartbeat.check();
      execResult = await config.executeJob(detail.job, detail.publication_limits, client);
    } catch (error) {
      await heartbeat.stop().catch(() => {});
      const code = error instanceof Error ? error.message.slice(0, 300) : "AUTONOMOUS_EXECUTION_ERROR";
      try {
        await checkpointRemote(remote, jobId, fencingToken, {
          stage: String(detail.job.stage),
          status: "RETRYABLE",
          patch: { autonomous_last_error: code },
        });
      } catch {
        await releaseRemote(remote, jobId, fencingToken).catch(() => {});
      }
      throw error;
    } finally {
      await heartbeat.stop().catch(() => {});
    }

    if (execResult?.preparePublication) {
      const checkpoint = obj(detail.job.checkpoint);
      const wantsAutoPublish = checkpoint.auto_publish_requested === true || checkpoint.admitted_by !== "dynamic_scheduler";
      const authorized =
        checkpoint.admitted_by !== "dynamic_scheduler" || Boolean(detail.publication_limits.autonomous_publish_authorized);
      if (wantsAutoPublish && authorized) {
        const prep = await client.request<{ publication_id?: string; state?: string }>(
          `/api/v1/jobs/${encodeURIComponent(jobId)}/publications/prepare`,
          {
            method: "POST",
            body: JSON.stringify({
              fencing_token: fencingToken,
              ...execResult.preparePublication,
            }),
          },
        );
        publishPrepared = true;
        publicationId = prep.publication_id;
        publicationState = prep.state;
        finalOutcome = "PUBLISHED";
      } else if (wantsAutoPublish && !authorized) {
        publishHeld = true;
        finalOutcome = "PUBLISH_HELD";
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
      break;
    }

    if (execResult?.outcome === "ADVANCED") {
      finalStage = execResult.advancedToStage ?? finalStage;
      const nextClaim = await client.request<{ job: Record<string, unknown> | null }>(
        "/api/v1/workflows/bbc-pipeline-v1/jobs/claim",
        {
          method: "POST",
          idempotencyKey: `claim-next-${jobId}-${step}-${randomUUID()}`,
          body: JSON.stringify({
            lease_ms: config.leaseMs ?? 300_000,
            agent_slot: config.agentSlot ?? 1,
            source_admission_protocol: 1,
            autonomous_only: true,
            job_key: jobKey,
          }),
        },
      );
      currentClaimedJob = nextClaim.job;
      if (!currentClaimedJob) {
        finalOutcome = "ADVANCED";
        break;
      }
      continue;
    }

    if (execResult?.outcome === "PUBLISHED") {
      publishPrepared = true;
      publicationId = execResult.publicationId;
      publicationState = execResult.publicationState;
      published = publicationState === "COMPLETED";
      finalOutcome = "PUBLISHED";
      break;
    }

    if (execResult?.outcome === "AWAITING_REASONING") {
      finalOutcome = "AWAITING_REASONING";
      requestId = execResult.requestId;
      break;
    }

    if (execResult?.outcome === "BLOCKED" || execResult?.outcome === "RETRYABLE") {
      finalOutcome = execResult.outcome;
      break;
    }

    if (execResult?.completed || execResult?.checkpointPatch) {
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
    break;
  }

  const out = {
    status: "JOB_PROCESSED" as const,
    admitted_run_id: admittedRunId,
    admitted_count: admittedCount,
    skipped_duplicates: skippedDuplicates,
    claimed_job_id: jobId,
    job_key: jobKey,
    stage: finalStage,
    ...(finalOutcome ? { outcome: finalOutcome } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    publish_prepared: publishPrepared,
    publish_held: publishHeld,
    published,
    ...(publicationId ? { publication_id: publicationId } : {}),
    ...(publicationState ? { publication_state: publicationState } : {}),
    autonomous_publish_authorized: lastAutonomousPublishAuthorized,
  };
  if (config.recordStatus === true) {
    writeAutonomousWorkerStatus({ worker_id: config.workerId, pid: process.pid, last_cycle: out });
  }
  return out;
}

export async function autonomousWorkerPreflight(
  config: Pick<AutonomousWorkerConfig, "coordinatorUrl" | "workerId" | "workerToken">,
) {
  hydrateAutonomousWorkerEnvironment();
  const preflightEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BBC_WORKFLOW_COORDINATOR_URL: config.coordinatorUrl,
    BBC_WORKFLOW_WORKER_ID: config.workerId,
    BBC_WORKFLOW_WORKER_TOKEN: config.workerToken,
  };
  const client = createAutonomousCoordinatorClient(config);
  const worker = await client.request<Record<string, unknown>>(
    `/api/v1/workers/${encodeURIComponent(config.workerId)}`,
    { method: "GET" },
  );
  const bbc = await bbcPreflight(preflightEnv);
  const ytDlp = await commandExists(preflightEnv.YT_DLP_PATH ?? "yt-dlp", ["--version"]);
  const ffmpeg = await commandExists(preflightEnv.FFMPEG_PATH ?? "ffmpeg", ["-version"]);
  let jobsSnap: { jobs: Array<Record<string, unknown>>; autonomous_publish_authorized: boolean } | null = null;
  try {
    jobsSnap = await client.request<{
      jobs: Array<Record<string, unknown>>;
      autonomous_publish_authorized: boolean;
    }>("/api/v1/workflows/bbc-pipeline-v1/autonomous-jobs?limit=20", { method: "GET" });
  } catch (error) {
    if (!(error instanceof Error && error.message === "COORDINATOR_ROUTE_NOT_FOUND")) {
      throw error;
    }
  }

  return {
    ok: bbc.status === "READY" && ytDlp && ffmpeg,
    preflight_status: bbc.status,
    worker,
    autonomous_jobs_endpoint_available: jobsSnap !== null,
    autonomous_publish_authorized: jobsSnap?.autonomous_publish_authorized ?? null,
    autonomous_jobs_count: jobsSnap?.jobs.length ?? null,
    tools: {
      yt_dlp: ytDlp,
      ffmpeg,
      ffprobe: bbc.checks?.find((c) => c.name === "ffprobe")?.ok ?? false,
      python: bbc.checks?.find((c) => c.name === "python")?.ok ?? false,
      elp_kit: bbc.checks?.find((c) => c.name === "elp_kit")?.ok ?? false,
      whisper: bbc.checks?.find((c) => c.name === "whisper")?.ok ?? false,
      whisper_model: bbc.checks?.find((c) => c.name === "whisper_model")?.ok ?? false,
      elp_native_validator: bbc.checks?.find((c) => c.name === "elp_native_validator")?.ok ?? false,
    },
    stage_tool_gaps: "stage_tool_gaps" in bbc ? bbc.stage_tool_gaps : [],
    next_actions: bbc.next_actions ?? [],
  };
}

export function loadAutonomousWorkerConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    applyToProcessEnv?: boolean;
    configDir?: string;
    platform?: NodeJS.Platform;
    home?: string;
    root?: string;
    loadSecret?: (secretId: "bbc-worker") => string | null;
  } = {},
): AutonomousWorkerConfig {
  const hydrated = hydrateAutonomousWorkerEnvironment({
    ...(env !== process.env ? { env } : {}),
    applyToProcessEnv: options.applyToProcessEnv ?? env === process.env,
    ...(options.configDir ? { configDir: options.configDir } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.root ? { root: options.root } : {}),
    ...(options.loadSecret ? { loadSecret: options.loadSecret } : {}),
  });

  const coordinatorUrl =
    hydrated.BBC_WORKFLOW_COORDINATOR_URL?.trim() || hydrated.WORKFLOW_COORDINATOR_URL?.trim();
  const workerId = hydrated.BBC_WORKFLOW_WORKER_ID?.trim();
  const workerToken = hydrated.BBC_WORKFLOW_WORKER_TOKEN?.trim();
  if (!coordinatorUrl || !workerId || !workerToken) {
    throw new Error("AUTONOMOUS_WORKER_ENV_REQUIRED");
  }
  const rawPoll = Number(hydrated.AUTONOMOUS_WORKER_POLL_MS ?? 15_000);
  const pollIntervalMs = Number.isInteger(rawPoll) && rawPoll >= 1_000 ? rawPoll : 15_000;
  return {
    coordinatorUrl,
    workerId,
    workerToken,
    pollIntervalMs,
  };
}
