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
    FFPROBE_PATH: "/missing/ffprobe", ORIGINAL_MFA_PATH: "/missing/mfa",
  }, "linux");
  assert.equal(result.ready, false);
  assert.equal(result.config, null);
  assert.equal(result.checks.coordinator_configuration, false);
  assert.equal(result.checks.google_adc_discoverable, false);
  assert.equal(result.checks.forced_alignment, false);
});

import {parseMfaAlignment} from "./original-forced-alignment.js";
test("forced alignment keeps exact reviewed turns and rejects missing or implausible words",()=>{
 const turns=[{text:"Hello, world!"},{text:"We learn."}];
 const evidence={media_sha256:"a".repeat(64),script_sha256:"b".repeat(64),acousticModelSha256:"c".repeat(64),dictionarySha256:"d".repeat(64)};
 const entries=[[0,0.3,"hello"],[0.3,0.7,"world"],[1,1.2,"we"],[1.2,1.6,"learn"]];
 const raw={tiers:{words:{entries}}};
 const result=parseMfaAlignment(raw,turns,1700,evidence);
 assert.deepEqual(result.segments,[{start_ms:0,end_ms:700,text:"Hello, world!"},{start_ms:1000,end_ms:1600,text:"We learn."}]);
 assert.equal(result.words.length,4);
 assert.throws(()=>parseMfaAlignment({tiers:{words:{entries:entries.slice(0,3)}}},turns,1700,evidence),/WORD_COUNT/);
 assert.throws(()=>parseMfaAlignment({tiers:{words:{entries:[[0,0.3,"hello"],[0.3,0.7,"wrong"],...entries.slice(2)]}}},turns,1700,evidence),/WORD_REVIEW_REQUIRED/);
 assert.throws(()=>parseMfaAlignment({tiers:{words:{entries:[[0,0.3,"hello"],[0.2,0.7,"world"],...entries.slice(2)]}}},turns,1700,evidence),/TIMING_REVIEW_REQUIRED/);
});
