import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { bbcPreflight } from "./bbc-preflight.js";
const env={BBC_WORKFLOW_COORDINATOR_URL:"http://127.0.0.1:18092",BBC_WORKFLOW_WORKER_ID:"test-worker",BBC_WORKFLOW_WORKER_TOKEN:"dummy-only",BBC_WORKFLOW_ARTIFACT_DIRECTORY:realpathSync(tmpdir())};
const response=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status});
const mock=(schema=4,auth=200,protocol=schema===4?2:1):typeof fetch=>async (url,init)=>{
  const target=String(url);
  assert.equal(init?.redirect,"error");
  if(target.endsWith("/readyz"))return response({status:"ready",schema_version:schema,maintenance_protocol:protocol});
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
  assert.equal((await bbcPreflight(env,"win32",()=>true,mock(4,200,1))).status,"UPDATE_REQUIRED");
  assert.equal((await bbcPreflight(env,"win32",()=>true,mock(4,401))).status,"BLOCKED");
  assert.equal((await bbcPreflight(env,"win32",()=>true,async()=>{throw Error("network");})).status,"BLOCKED");
});
test("ready central Worker reports actual tool gaps; missing core tool prevents claim",async()=>{
  const ready=await bbcPreflight(env,"win32",()=>true,mock());
  assert.equal(ready.status,"READY");assert.equal(ready.authority,"vps-coordinator");
  assert.deepEqual((ready as unknown as {worker_access:unknown}).worker_access,{worker_id:"test-worker",capabilities:["bbc.pipeline"],tool_capabilities:[],workflow_authorized:true});
  assert.ok(ready.checks.some(c=>c.name==="elp_native_validator"&&!c.ok));
  const missing=await bbcPreflight(env,"win32",(cmd)=>cmd!=="ffmpeg",mock());
  assert.equal(missing.status,"SETUP_REQUIRED");
  assert.ok(!JSON.stringify(missing).includes(env.BBC_WORKFLOW_WORKER_TOKEN));
});
test("tool declarations never substitute for the central workflow grant",async()=>{
  const check=async(capabilities:string[],tools:string[])=>bbcPreflight(env,"win32",()=>true,async(url)=>{
    if(String(url).endsWith("/readyz"))return response({status:"ready",schema_version:4,maintenance_protocol:2});
    return response({worker_id:"test-worker",capabilities,tool_capabilities:tools});
  });
  const denied=await check([],["bbc.pipeline","youtube.download"]);
  assert.equal(denied.status,"BLOCKED");
  assert.equal((denied as unknown as {code:string}).code,"BBC_PIPELINE_GRANT_REQUIRED");
  assert.deepEqual((denied as unknown as {worker_access:unknown}).worker_access,{worker_id:"test-worker",capabilities:[],tool_capabilities:["bbc.pipeline","youtube.download"],workflow_authorized:false});
  const granted=await check(["bbc.pipeline"],["youtube.download"]);
  assert.equal(granted.status,"READY");
  assert.deepEqual((granted as unknown as {worker_access:unknown}).worker_access,{worker_id:"test-worker",capabilities:["bbc.pipeline"],tool_capabilities:["youtube.download"],workflow_authorized:true});
  for(const result of [denied,granted])assert.ok(!JSON.stringify(result).includes(env.BBC_WORKFLOW_WORKER_TOKEN));
});
