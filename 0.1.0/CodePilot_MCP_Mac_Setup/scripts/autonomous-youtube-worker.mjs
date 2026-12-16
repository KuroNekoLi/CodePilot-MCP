#!/usr/bin/env node
import {
  autonomousWorkerPreflight,
  loadAutonomousWorkerConfigFromEnv,
  runAutonomousWorkerCycle,
} from "../dist/workflows/autonomous-youtube-worker.js";

const mode = process.argv.includes("--check")
  ? "check"
  : process.argv.includes("--serve")
    ? "serve"
    : "once";

const config = loadAutonomousWorkerConfigFromEnv();

if (mode === "check") {
  const result = await autonomousWorkerPreflight(config);
  console.log(JSON.stringify({ event: "autonomous_worker_preflight", ...result }, null, 2));
  process.exit(0);
}

if (mode === "once") {
  const result = await runAutonomousWorkerCycle(config);
  console.log(JSON.stringify({ event: "autonomous_worker_cycle", ...result }, null, 2));
  process.exit(0);
}

let stopping = false;
let timer = null;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    console.log(JSON.stringify({ event: "autonomous_worker_stopping", signal }));
    process.exit(0);
  });
}

async function loop() {
  if (stopping) return;
  try {
    const result = await runAutonomousWorkerCycle(config);
    console.log(JSON.stringify({ event: "autonomous_worker_cycle", ...result }));
  } catch (error) {
    const code = error instanceof Error ? error.message : "AUTONOMOUS_WORKER_CYCLE_FAILED";
    console.error(JSON.stringify({ event: "autonomous_worker_error", code }));
  }
  if (!stopping) {
    timer = setTimeout(loop, config.pollIntervalMs ?? 15_000);
  }
}

console.log(JSON.stringify({ event: "autonomous_worker_started", worker_id: config.workerId, poll_interval_ms: config.pollIntervalMs ?? 15_000 }));
void loop();
