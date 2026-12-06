import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { bbcPreflight } from "./bbc-preflight.js";
const env={BBC_WORKFLOW_COORDINATOR_URL:"http://127.0.0.1:18092",BBC_WORKFLOW_WORKER_ID:"test-worker",BBC_WORKFLOW_WORKER_TOKEN:"dummy-only",BBC_WORKFLOW_ARTIFACT_DIRECTORY:realpathSync(tmpdir())};
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status});
const mock=(schema=3,auth=200):typeof fetch=>async (url,init)=>{
  const target=String(url);
  assert.equal(init?.redirect,"error");
  if(target.endsWith("/readyz"))return response({status:"ready",schema_version:schema});
  assert.ok(target.endsWith("/api/v1/workers/test-worker"));
  return response({worker_id:"test-worker",capabilities:["bbc.pipeline"],tool_capabilities:[]},auth);
};
test("first use never reaches remote or Legacy without explicit opt-in; local gaps are reported",async()=>{
  const result=await bbcPreflight({},"win32",()=>false,async()=>assert.fail("no request"));
  assert.equal(result.status,"SETUP_REQUIRED");assert.equal(result.guide,"docs/WINDOWS_BBC_SYNC_GUIDE.md");assert.ok(result.checks.some(c=>c.name==="ffmpeg"&&!c.ok));
  assert.equal((await bbcPreflight({BBC_WORKFLOW_MODE:"legacy"},"win32",()=>false)).authority,"legacy-explicit");
  assert.equal((await bbcPreflight({BBC_WORKFLOW_MODE:"legacy",BBC_WORKFLOW_REQUIRE_COORDINATOR:"1"},"win32",()=>false)).status,"SETUP_REQUIRED");
});
test("version mismatch, revoked Worker and inaccessible tunnel fail closed",async()=>{
  assert.equal((await bbcPreflight(env,"win32",()=>true,mock(2))).status,"UPDATE_REQUIRED");
  assert.equal((await bbcPreflight(env,"win32",()=>true,mock(3,401))).status,"BLOCKED");
  assert.equal((await bbcPreflight(env,"win32",()=>true,async()=>{throw Error("network");})).status,"BLOCKED");
});
test("ready central Worker reports actual tool gaps; missing core tool prevents claim",async()=>{
  const ready=await bbcPreflight(env,"win32",()=>true,mock());
  assert.equal(ready.status,"READY");assert.equal(ready.authority,"vps-coordinator");
  assert.ok(ready.checks.some(c=>c.name==="elp_native_validator"&&!c.ok));
  const missing=await bbcPreflight(env,"win32",(cmd)=>cmd!=="ffmpeg",mock());
  assert.equal(missing.status,"SETUP_REQUIRED");
  assert.ok(!JSON.stringify(missing).includes(env.BBC_WORKFLOW_WORKER_TOKEN));
});
