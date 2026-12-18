import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { hashCanonical as coordinatorDigest } from "../coordinator/store.js";
import { registerBbcPipeline } from "./bbc-pipeline.js";
import { after, before, test } from "node:test";
import { coordinatorJobMatchesVideo, remoteConfig, videoJobKeyCandidates } from "../coordinator/bbc-client.js";
import { claimBbcJob, checkpointBbcJob, coordinatorValidationHashes, heartbeatBbcJob, listBbcJobs, recoverExpiredBbcJobs, releaseBbcLease, recoverBbcFirebaseStage, recordFirebaseSync, upsertDiscoveredJob, bbcDrainStatus, setBbcMaintenance, reserveBbcDeployment, releaseBbcDeployment } from "./bbc-pipeline.js";

const scratch = await mkdtemp(join(tmpdir(), "bbc-pipeline-test-"));
const priorDataDir = process.env.CODEPILOT_DATA_DIR;
function claimNext(videoId: string, workerId: string) {
  const stage = listBbcJobs().find(job => job.video_id === videoId)?.current_stage;
  return claimBbcJob(videoId, workerId);
}
before(() => { process.env.CODEPILOT_DATA_DIR = join(scratch, "data"); });
after(async () => { if (priorDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = priorDataDir; await rm(scratch, { recursive: true, force: true }); });

test("remote claims and validation match both current and prefixed historical Video IDs", () => {
  assert.deepEqual(videoJobKeyCandidates("UtaAuPVTN90"), ["UtaAuPVTN90", "bbc-UtaAuPVTN90"]);
  assert.equal(coordinatorJobMatchesVideo("bbc-UtaAuPVTN90", "UtaAuPVTN90"), true);
  assert.equal(coordinatorJobMatchesVideo("other-video", "UtaAuPVTN90"), false);
});

test("Coordinator validation uses checkpoint hashes and rejects caller hash substitution",()=>{
  const saved={media:"a".repeat(64),subtitle:"b".repeat(64),learning_content:"c".repeat(64)};
  assert.deepEqual(coordinatorValidationHashes({hashes:saved}),saved);
  assert.throws(()=>coordinatorValidationHashes({hashes:saved},{media:"d".repeat(64)}),/BBC_COORDINATOR_CHECKPOINT_HASH_MISMATCH/);
  assert.throws(()=>coordinatorValidationHashes({hashes:{media:saved.media}}),/BBC_COORDINATOR_CHECKPOINT_HASHES_REQUIRED/);
});

test("production coordinator requirement fails closed when VPS URL is missing", () => {
  assert.throws(() => remoteConfig({}), /BBC_COORDINATOR_CONFIGURATION_REQUIRED/);
  assert.equal(remoteConfig({BBC_WORKFLOW_MODE:"legacy"}), null);
  assert.throws(() => remoteConfig({BBC_WORKFLOW_MODE:"legacy",BBC_WORKFLOW_REQUIRE_COORDINATOR:"1"}), /BBC_COORDINATOR_CONFIGURATION_REQUIRED/);
  assert.throws(() => remoteConfig({ BBC_WORKFLOW_REQUIRE_COORDINATOR: "1" }), /BBC_COORDINATOR_CONFIGURATION_REQUIRED/);
  assert.throws(() => remoteConfig({ BBC_WORKFLOW_COORDINATOR_URL: "http://127.0.0.1:18092", BBC_WORKFLOW_REQUIRE_COORDINATOR: "1" }), /BBC_COORDINATOR_WORKER_CREDENTIALS_REQUIRED/);
});

test("quality-receipt computes the canonical payload digest and preserves an explicit digest", async (t) => {
  const project = await approveProjectRegistration((await requestProjectRegistration(scratch)).request_id);
  const server = new McpServer({ name: "receipt-fixture", version: "1.0.0" });
  registerBbcPipeline(server);
  const client = new Client({ name: "receipt-client", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const env = {
    BBC_WORKFLOW_COORDINATOR_URL: "http://127.0.0.1:1",
    BBC_WORKFLOW_WORKER_ID: "receipt-worker",
    BBC_WORKFLOW_WORKER_TOKEN: "fixture-token",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const payload = { resolved: true, evidence: [{ source: "測試", artifact: "categorization", details: { z: 3, a: 1 } }] };
  const expected = coordinatorDigest(payload);
  const submittedDigests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:1/api/v1/jobs/classification-fixture/quality-receipts");
    assert.equal(init.method, "POST");
    const body = JSON.parse(String(init.body));
    assert.equal(body.fencing_token, 8);
    assert.deepEqual(body.payload, payload);
    submittedDigests.push(body.receipt_sha256);
    if (coordinatorDigest(body.payload) !== body.receipt_sha256) {
      return Response.json({ error: { code: "COORDINATOR_QUALITY_RECEIPT_HASH_MISMATCH" } }, { status: 409 });
    }
    return Response.json({ receipt_id: "verified-fixture" }, { status: 201 });
  });
  const args = {
    project_id: project.project_id, action: "quality-receipt", coordinator_job_id: "classification-fixture",
    fencing_token: 8, receipt_type: "recovery_review", dependency_hash: "a".repeat(64),
    validator_version: "fixture", receipt_payload: payload,
  };
  try {
    assert.deepEqual((await client.callTool({name: "bbc_news_pipeline", arguments: args})).structuredContent, { receipt_id: "verified-fixture" });
    assert.deepEqual((await client.callTool({name: "bbc_news_pipeline", arguments: {...args, receipt_sha256: expected}})).structuredContent, { receipt_id: "verified-fixture" });
    const different = "b".repeat(64);
    const rejected = await client.callTool({name: "bbc_news_pipeline", arguments: {...args, receipt_sha256: different}});
    assert.equal(rejected.isError, true);
    assert.deepEqual(submittedDigests, [expected, expected, different]);
  } finally {
    await client.close();
    await server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("BBC jobs are idempotent by Video ID and atomically leased", () => {
  const first = upsertDiscoveredJob({ video_id: "AbcDef12345", title: "BBC sample" });
  const again = upsertDiscoveredJob({ video_id: "AbcDef12345", title: "BBC updated title" });
  assert.equal(first.video_id, again.video_id);
  assert.equal(again.title, "BBC updated title");
  const claimed = claimBbcJob("AbcDef12345", "worker-a");
  assert.equal(claimed.stage_status, "RUNNING");
  assert.equal(claimed.worker_id, "worker-a");
  assert.throws(() => claimBbcJob("AbcDef12345", "worker-b"), /ALREADY_CLAIMED/);
});

test("stage checkpoints advance in order and require final quality gate", () => {
  upsertDiscoveredJob({ video_id: "ZyxWvu98765", title: "Checkpoint case" });
  claimBbcJob("ZyxWvu98765", "worker-checkpoint");
  assert.throws(() => checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DOWNLOAD", status: "PENDING" }), /OUT_OF_ORDER/);
  const next = checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DISCOVERY", status: "PENDING", checkpoint: { seen: true } });
  assert.equal(next.current_stage, "DOWNLOAD");
  assert.equal(next.stage_status, "PENDING");
  const downloadClaim = claimBbcJob("ZyxWvu98765", "worker-checkpoint");
  assert.equal(downloadClaim.current_stage, "DOWNLOAD");
  assert.equal(downloadClaim.stage_status, "RUNNING");
  assert.throws(() => checkpointBbcJob({ video_id: "ZyxWvu98765", worker_id: "worker-checkpoint", stage: "DOWNLOAD", status: "COMPLETED" }), /ONLY_FINAL_STAGE/);
  const jobs = listBbcJobs();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => JSON.parse(job.checkpoint_json)));
});

test("worker heartbeat extends only its own live lease and expired work is recoverable", () => {
  upsertDiscoveredJob({ video_id: "LeaseJob1234", title: "Lease recovery case" });
  claimBbcJob("LeaseJob1234", "worker-lease", 30);
  const beat = heartbeatBbcJob("LeaseJob1234", "worker-lease", 60);
  assert.equal(beat.stage_status, "RUNNING");
  assert.throws(() => heartbeatBbcJob("LeaseJob1234", "worker-other"), /LEASE_LOST/);
  const db = new Database(join(scratch, "data", "bbc-pipeline.sqlite3"));
  db.prepare("UPDATE bbc_pipeline_jobs SET lease_until=? WHERE video_id=?").run("2000-01-01T00:00:00.000Z", "LeaseJob1234");
  db.close();
  assert.equal(recoverExpiredBbcJobs(), 1);
  const recovered = listBbcJobs().find(job => job.video_id === "LeaseJob1234");
  assert.equal(recovered?.stage_status, "RETRYABLE");
  assert.equal(recovered?.current_stage, "DISCOVERY");
  assert.equal(recovered?.retry_count, 1);
});

test("concurrent workers cannot both claim one Video ID", async () => {
  upsertDiscoveredJob({ video_id: "RaceCheck123", title: "Concurrent claim case" });
  const claims = await Promise.allSettled([
    Promise.resolve().then(() => claimBbcJob("RaceCheck123", "worker-race-a")),
    Promise.resolve().then(() => claimBbcJob("RaceCheck123", "worker-race-b")),
  ]);
  assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(claims.filter(result => result.status === "rejected").length, 1);
});

test("artifact hash fields reject malformed values", () => {
  upsertDiscoveredJob({ video_id: "HashCheck123", title: "Hash case" });
  claimBbcJob("HashCheck123", "worker-hash");
  assert.throws(() => checkpointBbcJob({ video_id: "HashCheck123", worker_id: "worker-hash", stage: "DISCOVERY", status: "PENDING", patch: { media_hash: "not-a-hash" } }), /ARTIFACT_HASH_INVALID/);
});

test("Firebase transition is guarded and actual sync result records completion", () => {
  const id = "FinalGate123", worker = "worker-gate";
  const hashes = {media:"a".repeat(64),subtitle:"b".repeat(64),learning_content:"c".repeat(64)};
  const gate = {media_decoded:true,subtitle_reviewed:true,learning_reviewed:true,content_validation:true,local_publication:true,receipt_sha256:"d".repeat(64)};
  upsertDiscoveredJob({video_id:id,title:"Gate case",current_stage:"LOCAL_PUBLICATION"});
  claimBbcJob(id,worker);
  checkpointBbcJob({video_id:id,worker_id:worker,stage:"LOCAL_PUBLICATION",status:"PENDING",patch:{quality_review_status:"PASSED",media_path:"/test/a",subtitle_path:"/test/b",learning_content_path:"/test/c",media_hash:hashes.media,subtitle_hash:hashes.subtitle,learning_content_hash:hashes.learning_content},checkpoint:{quality_gate:gate}});
  claimBbcJob(id,worker);
  assert.throws(() => checkpointBbcJob({video_id:id,worker_id:worker,stage:"FIREBASE_SYNCHRONIZATION",status:"PENDING"}),/READBACK_REQUIRED/);
  const readback = {...hashes,...Object.fromEntries(["asset_index","material_index","subtitle_en","subtitle_zh","learning_index","materialTitle"].map(k=>[k,"e".repeat(64)]))};
  const result = {video_id:id,owner_uid:"fixture",material_id:"bbc_"+id,uploaded:[],skipped:[],readback,firebase_sync_status:"VERIFIED" as const};
  assert.throws(()=>recordFirebaseSync(id,worker,{...result,readback:hashes}),/READBACK_REQUIRED/);
  const maintenance=setBbcMaintenance(true);
  assert.equal(recordFirebaseSync(id,worker,result).stage_status,"COMPLETED");
  assert.equal(listBbcJobs().find(j=>j.video_id===id)?.worker_id,null);
  setBbcMaintenance(false,maintenance.generation);
});

test("changed subtitle hash invalidates downstream learning content", () => {
  upsertDiscoveredJob({ video_id: "Invalidate123", title: "Subtitle dependency case" });
  claimBbcJob("Invalidate123", "worker-invalidate");
  for (const stage of ["DISCOVERY", "DOWNLOAD", "CLASSIFICATION", "TRANSCRIPTION", "SUBTITLE_GENERATION"] as const) {
    checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage, status: "PENDING" });
    claimNext("Invalidate123", "worker-invalidate");
  }
  checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "SUBTITLE_REVIEW", status: "PENDING", patch: { subtitle_hash: "a".repeat(64) } });
  claimNext("Invalidate123", "worker-invalidate");
  checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "LEARNING_CONTENT_GENERATION", status: "PENDING", patch: { learning_content_hash: "b".repeat(64) } });
  claimNext("Invalidate123", "worker-invalidate");
  const invalidated = checkpointBbcJob({ video_id: "Invalidate123", worker_id: "worker-invalidate", stage: "CONTENT_VALIDATION", status: "PENDING", patch: {
    subtitle_hash: "c".repeat(64), learning_content_path: "/stale/source.learning.json", firebase_sync_status: "VERIFIED",
  } });
  assert.equal(invalidated.current_stage, "SUBTITLE_REVIEW");
  assert.equal(invalidated.stage_status, "STALE");
  assert.equal(invalidated.learning_content_hash, null);
  assert.equal(invalidated.learning_content_path, null);
  assert.equal(invalidated.firebase_sync_status, null);
  assert.equal(invalidated.quality_review_status, null);
  assert.equal("quality_gate" in JSON.parse(invalidated.checkpoint_json), false);
});

test("release preserves stage and checkpoint and rejects wrong worker", () => {
  const id = "ReleaseCase123";
  upsertDiscoveredJob({video_id:id,title:"release",current_stage:"FIREBASE_SYNCHRONIZATION",checkpoint:{prior:true}});
  claimBbcJob(id,"owner");
  assert.throws(()=>releaseBbcLease(id,"other"),/LEASE_LOST/);
  const r=releaseBbcLease(id,"owner");
  assert.equal(r.current_stage,"FIREBASE_SYNCHRONIZATION");
  assert.equal(r.worker_id,null);
  assert.equal(r.stage_status,"RETRYABLE");
  assert.equal(JSON.parse(r.checkpoint_json).prior,true);
  claimBbcJob(id,"next-owner");
});

test("stage recovery rejects active lease and missing quality receipt", async () => {
  const id="RecoveryCase123";
  upsertDiscoveredJob({video_id:id,title:"recovery",current_stage:"FINAL_VERIFICATION",stage_status:"REVIEW_REQUIRED"});
  claimBbcJob(id,"owner");
  await assert.rejects(recoverBbcFirebaseStage(id),/NOT_ELIGIBLE/);
  releaseBbcLease(id,"owner");
  await assert.rejects(recoverBbcFirebaseStage(id),/GATE_REQUIRED/);
});

test("recovery preserves verified artifacts and refuses stale evidence", async () => {
  const id="RecoveryValid123", worker="owner";
  const hashes={media:"a".repeat(64),subtitle:"b".repeat(64),learning_content:"c".repeat(64)};
  const bytes=JSON.stringify({video_id:id,hashes}), path=join(scratch,"receipt.json");
  await writeFile(path,bytes);
  const sha=createHash("sha256").update(bytes).digest("hex");
  const gate={media_decoded:true,subtitle_reviewed:true,learning_reviewed:true,content_validation:true,local_publication:true,receipt_sha256:sha};
  upsertDiscoveredJob({video_id:id,title:"recovery",current_stage:"FINAL_VERIFICATION"});
  claimBbcJob(id,worker);
  checkpointBbcJob({video_id:id,worker_id:worker,stage:"FINAL_VERIFICATION",status:"REVIEW_REQUIRED",patch:{quality_review_status:"PASSED",media_hash:hashes.media,subtitle_hash:hashes.subtitle,learning_content_hash:hashes.learning_content},checkpoint:{quality_gate:gate,content_validation_receipt:path,content_validation_receipt_sha256:sha}});
  const mock=(stale:boolean) => async()=>({ok:true,stale,hashes});
  await writeFile(path,"corrupt");
  await assert.rejects(recoverBbcFirebaseStage(id,mock(false)),/RECEIPT_MISMATCH/);
  await writeFile(path,bytes);
  await assert.rejects(recoverBbcFirebaseStage(id,mock(true)),/ARTIFACTS_STALE/);
  const r=await recoverBbcFirebaseStage(id,mock(false));
  assert.equal(r.current_stage,"FIREBASE_SYNCHRONIZATION");
  assert.equal(r.media_hash,hashes.media);
  assert.equal(JSON.parse(r.checkpoint_json).quality_gate.receipt_sha256,sha);
  await assert.rejects(recoverBbcFirebaseStage(id,mock(false)),/NOT_ELIGIBLE/);
});

test("maintenance blocks new claims and drains at checkpoint boundaries", () => {
  const original=process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR=join(scratch,"drain-data");
  try {
    upsertDiscoveredJob({video_id:"DrainActive1",title:"active"});
    upsertDiscoveredJob({video_id:"DrainNewJob1",title:"new"});
    claimBbcJob("DrainActive1","worker");
    upsertDiscoveredJob({video_id:"DrainRelease1",title:"release"});
    claimBbcJob("DrainRelease1","worker-release");
    const mode=setBbcMaintenance(true);
    assert.equal(mode.active_count,2);
    assert.equal(mode.drained,false);
    assert.equal(setBbcMaintenance(true).generation,mode.generation);
    assert.throws(()=>claimBbcJob("DrainNewJob1","other"),/MAINTENANCE_DRAINING/);
    assert.throws(()=>reserveBbcDeployment(mode.generation),/NOT_DRAINED/);
    heartbeatBbcJob("DrainActive1","worker");
    checkpointBbcJob({video_id:"DrainActive1",worker_id:"worker",stage:"DISCOVERY",status:"PENDING",checkpoint:{saved:true}});
    assert.equal(bbcDrainStatus().drained,false);
    assert.equal(releaseBbcLease("DrainRelease1","worker-release").current_stage,"DISCOVERY");
    assert.equal(bbcDrainStatus().drained,true);
    assert.throws(()=>claimBbcJob("DrainActive1","worker"),/MAINTENANCE_DRAINING/);
    assert.throws(()=>setBbcMaintenance(false,"stale"),/GENERATION_MISMATCH/);
    const reservation=reserveBbcDeployment(mode.generation);
    assert.throws(()=>setBbcMaintenance(false,mode.generation),/DEPLOYMENT_RESERVED/);
    assert.throws(()=>reserveBbcDeployment(mode.generation),/NOT_DRAINED_OR_RESERVED/);
    assert.throws(()=>releaseBbcDeployment(mode.generation,"wrong"),/RESERVATION_MISMATCH/);
    releaseBbcDeployment(mode.generation,reservation.deployment_id!);
    setBbcMaintenance(false,mode.generation);
    assert.equal(JSON.parse(claimBbcJob("DrainActive1","worker").checkpoint_json).saved,true);
  } finally {process.env.CODEPILOT_DATA_DIR=original;}
});

test("expired lease is not proof of drain; automatic recovery is paused", () => {
  const original=process.env.CODEPILOT_DATA_DIR;
  const dir=join(scratch,"drain-expired");
  process.env.CODEPILOT_DATA_DIR=dir;
  try {
    upsertDiscoveredJob({video_id:"DrainExpired1",title:"expired"});
    claimBbcJob("DrainExpired1","worker");
    const mode=setBbcMaintenance(true);
    const db=new Database(join(dir,"bbc-pipeline.sqlite3"));
    db.prepare("UPDATE bbc_pipeline_jobs SET lease_until=? WHERE video_id=?").run("2000-01-01T00:00:00.000Z","DrainExpired1");db.close();
    assert.equal(bbcDrainStatus().active_count,0);
    assert.equal(bbcDrainStatus().expired_count,1);
    assert.equal(bbcDrainStatus().drained,false);
    assert.equal(recoverExpiredBbcJobs(),0);
    assert.throws(()=>reserveBbcDeployment(mode.generation),/NOT_DRAINED/);
    setBbcMaintenance(false,mode.generation);
    assert.equal(recoverExpiredBbcJobs(),1);
  } finally {process.env.CODEPILOT_DATA_DIR=original;}
});

test("maintenance and deployment reservation survive new process",()=>{
  const original=process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR=join(scratch,"drain-restart");
  try {
    const mode=setBbcMaintenance(true);
    const reserved=reserveBbcDeployment(mode.generation);
    const url=JSON.stringify(new URL("./bbc-pipeline.js",import.meta.url).href);
    const out=execFileSync(process.execPath,["--input-type=module","-e",`import * as m from ${url}; console.log(JSON.stringify(m.bbcDrainStatus()));`],{encoding:"utf8"});
    const after=JSON.parse(out);
    assert.equal(after.generation,mode.generation);
    assert.equal(after.deployment_id,reserved.deployment_id);
    assert.equal(after.drained,true);
    upsertDiscoveredJob({video_id:"DrainRestart1",title:"restart"});
    const child=execFileSync(process.execPath,["--input-type=module","-e",`import * as m from ${url}; try {m.claimBbcJob("DrainRestart1","other");process.exitCode=2;} catch(e){console.log(e.message);}`],{encoding:"utf8"});
    assert.equal(child.trim(),"BBC_MAINTENANCE_DRAINING");
    releaseBbcDeployment(mode.generation,reserved.deployment_id!);
    setBbcMaintenance(false,mode.generation);
    assert.equal(claimBbcJob("DrainRestart1","owner").stage_status,"RUNNING");
  }finally{process.env.CODEPILOT_DATA_DIR=original;}
});
