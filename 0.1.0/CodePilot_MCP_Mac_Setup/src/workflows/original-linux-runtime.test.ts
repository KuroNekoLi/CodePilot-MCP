import test from "node:test";
import assert from "node:assert/strict";
import { originalLinuxPreflight } from "./original-linux-runtime.js";
import type { coordinatorRequest } from "../coordinator/bbc-client.js";

test("Linux preflight refuses other platforms without contacting Coordinator", async () => {
  let contacted = false;
  const request = (async () => { contacted = true; }) as unknown as typeof coordinatorRequest;
  const result = await originalLinuxPreflight({}, "win32", request);
  assert.equal(result.ready, false);
  assert.equal(result.config, null);
  assert.equal(contacted, false);
});

test("missing enrollment and tools fail closed", async () => {
  const result = await originalLinuxPreflight({
    PYTHON_PATH: "/missing/python", FFMPEG_PATH: "/missing/ffmpeg",
    FFPROBE_PATH: "/missing/ffprobe", BBC_WHISPER_PATH: "/missing/whisper",
  }, "linux");
  assert.equal(result.ready, false);
  assert.equal(result.config, null);
  assert.equal(result.checks.coordinator_configuration, false);
  assert.equal(result.checks.google_adc_discoverable, false);
});
