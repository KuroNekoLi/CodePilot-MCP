import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { coordinatorRequest, remoteConfig, type RemoteConfig } from "../coordinator/bbc-client.js";
import { ORIGINAL_PRODUCTION_CAPABILITIES } from "../coordinator/store.js";

const execute = promisify(execFile);

/** Read-only checks for an independently enrolled Linux worker. No enrollment,
 * provider calls, credential changes or job claims occur during preflight. */
export async function originalLinuxPreflight(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  request: typeof coordinatorRequest = coordinatorRequest,
) {
  const checks: Record<string, boolean> = { linux: platform === "linux" };
  if (!checks.linux) return { ready: false, checks, config: null };
  let config: RemoteConfig | null = null;
  try { config = remoteConfig(env); } catch { /* report configuration failure */ }
  checks.coordinator_configuration = Boolean(config);
  if (config) {
    try {
      const response = await request<{ worker_id: string; capabilities: string[] }>(
        config, "/workers/" + encodeURIComponent(config.workerId));
      checks.worker_identity = response.worker_id === config.workerId;
      checks.worker_capabilities = Array.isArray(response.capabilities) &&
        ORIGINAL_PRODUCTION_CAPABILITIES.every(c => response.capabilities.includes(c));
    } catch { checks.worker_identity = false; checks.worker_capabilities = false; }
  }
  const cleanEnv = { ...env };
  for (const key of Object.keys(cleanEnv))
    if (/token|secret|password|api.?key|authorization/i.test(key)) delete cleanEnv[key];
  for (const [name, command] of [
    ["python", env.PYTHON_PATH ?? "python3"],
    ["ffmpeg", env.FFMPEG_PATH ?? "ffmpeg"],
    ["ffprobe", env.FFPROBE_PATH ?? "ffprobe"],
    ["whisper", env.BBC_WHISPER_PATH ?? "whisper-cli"],
  ] as const) {
    try {
      await execute(command, [name === "whisper" ? "--help" : name === "python" ? "--version" : "-version"],
        { env: cleanEnv, timeout: 10000, maxBuffer: 1024 * 1024 });
      checks[name] = true;
    } catch { checks[name] = false; }
  }
  try {
    const model = env.BBC_WHISPER_MODEL;
    checks.whisper_model = Boolean(model && isAbsolute(model) && (await stat(model)).isFile());
  } catch { checks.whisper_model = false; }
  try {
    const python = env.PYTHON_PATH ?? "python3";
    await execute(python, ["-c", "import google.auth; google.auth.default()"],
      { env: cleanEnv, timeout: 12000, maxBuffer: 16384 });
    checks.google_adc_discoverable = true;
    await access(resolve("skills/original-content/vertex_text.py"),constants.R_OK);
    checks.gemini_text_runner = true;
  } catch { checks.google_adc_discoverable = false; checks.gemini_text_runner = false; }
  try {
    const root = env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
    if (!root || !isAbsolute(root)) throw Error();
    await access(resolve(root), constants.W_OK);
    checks.artifact_directory = (await stat(root)).isDirectory();
  } catch { checks.artifact_directory = false; }
  checks.project = /^[a-z][a-z0-9-]{4,62}$/.test(env.ORIGINAL_VERTEX_PROJECT ?? "");
  const ready = Object.values(checks).every(Boolean);
  return { ready, checks, config: ready ? config : null };
}
