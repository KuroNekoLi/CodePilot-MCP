#!/usr/bin/env node
import {
  autonomousWorkerPreflight,
  createProductionAutonomousJobExecutor,
  loadAutonomousWorkerConfigFromEnv,
  runAutonomousWorkerCycle,
} from "../dist/workflows/autonomous-youtube-worker.js";

const mode = process.argv.includes("--check")
  ? "check"
  : process.argv.includes("--serve") || process.argv.includes("--supervised")
    ? "serve"
    : "once";
const supervised = process.argv.includes("--supervised");

const baseConfig = loadAutonomousWorkerConfigFromEnv();
const config = {
  ...baseConfig,
  recordStatus: true,
  executeJob: createProductionAutonomousJobExecutor(baseConfig),
};

if (mode === "check") {
  const result = await autonomousWorkerPreflight(config);
  console.log(JSON.stringify({ event: "autonomous_worker_preflight", ...result }, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (mode === "once") {
  const result = await runAutonomousWorkerCycle(config);
  console.log(JSON.stringify({ event: "autonomous_worker_cycle", ...result }, null, 2));
  process.exit(0);
}

let stopping = false;
let timer = null;
let activeCycle = Promise.resolve();

async function gracefulShutdown(reason, notifyDrained = false) {
  stopping = true;
  if (timer) clearTimeout(timer);
  try {
    await activeCycle;
  } catch {
    // Error already logged inside cycle loop.
  }
  if (notifyDrained) {
    try {
      process.send?.({ type: "drained" });
    } catch {
      // IPC channel may already be closed.
    }
  }
  console.log(JSON.stringify({ event: "autonomous_worker_stopping", reason }));
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void gracefulShutdown(signal, false);
  });
}

if (supervised) {
  process.on("message", (msg) => {
    if (msg?.type === "prepare-restart") {
      void gracefulShutdown("prepare-restart", true);
    }
  });
  process.on("disconnect", () => {
    void gracefulShutdown("ipc-disconnect", false);
  });
}

async function runOneCycle() {
  try {
    const result = await runAutonomousWorkerCycle(config);
    console.log(JSON.stringify({ event: "autonomous_worker_cycle", ...result }));
    return result;
  } catch (error) {
    const code = error instanceof Error ? error.message : "AUTONOMOUS_WORKER_CYCLE_FAILED";
    console.error(JSON.stringify({ event: "autonomous_worker_error", code }));
    return null;
  }
}

async function loop() {
  if (stopping) return;
  let last = null;
  activeCycle = runOneCycle().then((res) => {
    last = res;
  });
  await activeCycle;
  if (!stopping) {
    const fastContinue =
      last?.status === "JOB_PROCESSED" &&
      (last.outcome === "ADVANCED" || last.outcome === "PUBLISHED");
    const delayMs = fastContinue ? 1_000 : (config.pollIntervalMs ?? 15_000);
    timer = setTimeout(() => {
      void loop();
    }, delayMs);
  }
}

console.log(
  JSON.stringify({
    event: "autonomous_worker_started",
    worker_id: config.workerId,
    poll_interval_ms: config.pollIntervalMs ?? 15_000,
    supervised,
  }),
);
if (supervised) {
  try {
    process.send?.({ type: "ready" });
  } catch {
    // Non-fatal if parent exited concurrently.
  }
}
void loop();
