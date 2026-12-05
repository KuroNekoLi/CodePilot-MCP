import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { claimRemote, checkpointRemote, downloadArtifactRemote, getRemoteJob, hashCanonical, listArtifactsRemote, releaseRemote, remoteConfig, renewRemote, uploadArtifactRemote } from "../dist/coordinator/bbc-client.js";

const base = process.env.BBC_WORKFLOW_COORDINATOR_URL?.replace(/\/$/, "");
const workerId = process.env.BBC_WORKFLOW_WORKER_ID;
const workerToken = process.env.BBC_WORKFLOW_WORKER_TOKEN;
const adminToken = process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;
const sshKey = process.env.COORDINATOR_SSH_KEY;
const target = process.env.COORDINATOR_SSH_TARGET ?? "ubuntu@15.235.244.186";
const port = Number(process.env.COORDINATOR_SSH_PORT ?? 22);
if (!base || !workerId || !workerToken || !adminToken || !sshKey) throw new Error("STAGING_ACCEPTANCE_CONFIGURATION_REQUIRED");
if (new URL(base).hostname !== "127.0.0.1" && new URL(base).hostname !== "localhost") throw new Error("STAGING_ACCEPTANCE_REQUIRES_PRIVATE_SSH_TUNNEL");

const workerAuth = { authorization: `Bearer ${workerToken}` };
const workflowId = "coordinator-staging-smoke-v1";
const runId = randomUUID().replaceAll("-", "").slice(0, 12);
const keyFor = suffix => `stage${runId}${suffix}`;
const passed = [];
function pass(name) { passed.push(name); process.stdout.write(`PASS ${name}\n`); }
async function request(path, { admin = false, token = workerToken, ...init } = {}) {
  const headers = { ...(admin ? { "x-coordinator-admin-token": adminToken } : { authorization: `Bearer ${token}` }), accept: "application/json", ...(init.body && !(init.body instanceof Uint8Array) ? { "content-type": "application/json" } : {}), ...init.headers };
  const response = await fetch(`${base}${path}`, { ...init, headers, ...(typeof init.body === "object" && init.body !== null && !(init.body instanceof Uint8Array) ? { body: JSON.stringify(init.body) } : {}) });
  const raw = await response.text();
  let data = raw;
  try { data = JSON.parse(raw); } catch {}
  return { response, data, raw };
}
function expect(result, status, code) {
  assert.equal(result.response.status, status, `expected HTTP ${status}, received ${result.response.status}: ${JSON.stringify(result.data)}`);
  if (code) assert.equal(result.data?.error?.code, code);
  return result.data;
}
async function registerWorker(id, capabilities = ["bbc.pipeline"]) {
  const identity = { worker_id: id, device_id: "staging-smoke", runtime_id: "codepilot-macos", session_id: `session-${runId}`, instance_id: id, platform: "darwin", capabilities };
  const result = await request("/api/v1/admin/workers", { admin: true, method: "POST", headers: { "idempotency-key": id }, body: identity });
  expect(result, 201);
  return result.data.token;
}
async function claim(token, suffix, jobKey, leaseMs = 120_000) {
  const result = await request(`/api/v1/workflows/${workflowId}/jobs/claim`, { token, method: "POST", headers: { "idempotency-key": `${runId}-${suffix}` }, body: { lease_ms: leaseMs, job_key: jobKey } });
  expect(result, 200);
  return result.data.job;
}
async function renew(token, job, leaseMs = 120_000) {
  const result = await request(`/api/v1/jobs/${job.job_id}/lease/renew`, { token, method: "POST", body: { fencing_token: job.fencing_token, lease_ms: leaseMs } });
  return expect(result, 200);
}
function contentHash(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

const health = await request("/healthz", { token: "", headers: {} });
expect(health, 200); assert.equal(health.data.status, "ok");
const ready = await request("/readyz", { token: "", headers: {} });
expect(ready, 200); assert.equal(ready.data.status, "ready"); pass("health-and-readiness");

const worker = expect(await request(`/api/v1/workers/${encodeURIComponent(workerId)}`, { headers: workerAuth }), 200);
assert.ok(worker.capabilities.includes("bbc.pipeline")); pass("mac-worker-registration-and-capabilities");

const workflow = { workflow_id: workflowId, version: "1.0.0", stages: [
  { id: "DISCOVERY", required_capabilities: ["bbc.pipeline"] },
  { id: "FIREBASE_SYNCHRONIZATION", required_capabilities: ["bbc.pipeline"], completion_receipts: ["firebase_readback"] },
  { id: "FINAL_VERIFICATION", required_capabilities: ["bbc.pipeline"], completion_receipts: ["final_verification"] },
] };
expect(await request("/api/v1/admin/workflows", { admin: true, method: "POST", body: workflow }), 201);
const secondToken = await registerWorker(`staging-${runId}-b`);
const revokedToken = await registerWorker(`staging-${runId}-revoke`, []);
const jobs = ["race-a", "race-b", "expire"].map(suffix => ({ job_key: keyFor(suffix), title: `Coordinator staging ${suffix}` }));
expect(await request(`/api/v1/workflows/${workflowId}/jobs`, { method: "POST", headers: { "idempotency-key": `seed-${runId}` }, body: { jobs } }), 200);
pass("isolated-synthetic-jobs-created");

const macJobKey = `mac${runId}`;
expect(await request("/api/v1/workflows/bbc-pipeline-v1/jobs", { method: "POST", headers: { "idempotency-key": `mac-seed-${runId}` }, body: { jobs: [{ job_key: macJobKey, title: "Mac coordinator staging probe" }] } }), 200);
const macConfig = remoteConfig(), macJob = (await claimRemote(macConfig, macJobKey)).job;
assert.ok(macJob); assert.equal(macJob.job_key, macJobKey); assert.equal(macJob.stage, "DISCOVERY");
const macCheckpoint = { stage: "DISCOVERY", status: "RUNNING", checkpoint: { staging_run: runId, mac_worker: true } };
await checkpointRemote(macConfig, macJob.job_id, macJob.fencing_token, macCheckpoint);
const macReadback = await getRemoteJob(macConfig, macJob.job_id, macJob.fencing_token);
assert.equal(macReadback.job.checkpoint.mac_worker, true);
await renewRemote(macConfig, macJob.job_id, macJob.fencing_token);
const artifactDirectory = process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
if (!artifactDirectory) throw new Error("STAGING_ARTIFACT_DIRECTORY_REQUIRED");
mkdirSync(artifactDirectory, { recursive: true, mode: 0o700 });
const localMacArtifact = join(artifactDirectory, `mac-worker-${runId}.txt`), macBytes = Buffer.from(`mac-worker-${runId}`);
writeFileSync(localMacArtifact, macBytes, { mode: 0o600 });
const macArtifact = await uploadArtifactRemote(macConfig, { jobId: macJob.job_id, fencingToken: macJob.fencing_token, filePath: localMacArtifact, artifactType: "test_artifact" });
const macArtifacts = await listArtifactsRemote(macConfig, macJob.job_id, macJob.fencing_token);
assert.ok(macArtifacts.artifacts.some(artifact => artifact.sha256 === macArtifact.sha256));
const macDownloaded = await downloadArtifactRemote(macConfig, macJob.job_id, macJob.fencing_token, macArtifact.sha256);
assert.deepEqual(readFileSync(macDownloaded.local_cache_path), macBytes);
rmSync(localMacArtifact, { force: true }); rmSync(macDownloaded.local_cache_path, { force: true });
await releaseRemote(macConfig, macJob.job_id, macJob.fencing_token);
pass("macos-worker-client-claim-checkpoint-lease-and-artifact-transfer");

const [jobA, jobB] = await Promise.all([
  claim(workerToken, `parallel-a-${runId}`, keyFor("race-a")),
  claim(secondToken, `parallel-b-${runId}`, keyFor("race-b")),
]);
assert.ok(jobA && jobB); assert.notEqual(jobA.job_id, jobB.job_id); pass("two-workers-atomic-claims");

const renewed = await renew(workerToken, jobA);
assert.ok(renewed.lease_until_ms > jobA.lease_until_ms); pass("lease-renewal");

const checkpointPayload = { staging_run: runId, marker: "persistent-checkpoint" };
const checkpoint = expect(await request(`/api/v1/jobs/${jobA.job_id}/checkpoint`, { method: "PUT", body: { fencing_token: jobA.fencing_token, stage: "DISCOVERY", status: "RUNNING", checkpoint: checkpointPayload } }), 200);
assert.equal(checkpoint.job.checkpoint.marker, checkpointPayload.marker);
const checkpointRead = expect(await request(`/api/v1/jobs/${jobA.job_id}`, { headers: { "x-fencing-token": String(jobA.fencing_token) } }), 200);
assert.equal(checkpointRead.job.checkpoint.staging_run, runId); pass("checkpoint-upload-download");

const bytes = Buffer.from(`staging-artifact-${runId}`), sha = contentHash(bytes);
const put = await request(`/api/v1/jobs/${jobA.job_id}/artifacts/${sha}/content`, { method: "PUT", headers: { "x-fencing-token": String(jobA.fencing_token), "content-type": "application/octet-stream" }, body: bytes });
expect(put, 201);
const mismatch = await request(`/api/v1/jobs/${jobA.job_id}/artifacts/${sha}/content`, { method: "PUT", headers: { "x-fencing-token": String(jobA.fencing_token), "content-type": "application/octet-stream" }, body: Buffer.from("tampered") });
expect(mismatch, 400, "COORDINATOR_ARTIFACT_HASH_MISMATCH");
const registered = expect(await request(`/api/v1/jobs/${jobA.job_id}/artifacts`, { method: "POST", body: { fencing_token: jobA.fencing_token, sha256: sha, size_bytes: bytes.length, artifact_type: "test_artifact" } }), 201);
assert.equal(registered.sha256, sha);
const download = await request(`/api/v1/jobs/${jobA.job_id}/artifacts/${sha}/content`, { headers: { "x-fencing-token": String(jobA.fencing_token) } });
expect(download, 200); assert.equal(contentHash(Buffer.from(download.raw, "binary")), sha);
pass("artifact-sha-validation-and-transfer");

const putDuplicate = await request(`/api/v1/jobs/${jobB.job_id}/artifacts/${sha}/content`, { method: "PUT", headers: { "x-fencing-token": String(jobB.fencing_token), "content-type": "application/octet-stream" }, body: bytes });
expect(putDuplicate, 409, "COORDINATOR_LEASE_LOST");
const deduplicatedPut = await request(`/api/v1/jobs/${jobB.job_id}/artifacts/${sha}/content`, { token: secondToken, method: "PUT", headers: { "x-fencing-token": String(jobB.fencing_token), "content-type": "application/octet-stream" }, body: bytes });
expect(deduplicatedPut, 201); assert.equal(deduplicatedPut.data.created, false);
expect(await request(`/api/v1/jobs/${jobB.job_id}/artifacts`, { token: secondToken, method: "POST", body: { fencing_token: jobB.fencing_token, sha256: sha, size_bytes: bytes.length, artifact_type: "test_artifact" } }), 201);
pass("cross-worker-write-isolation-and-artifact-deduplication");

const payload = { reviewed: true, staging_run: runId }, receiptHash = hashCanonical(payload);
expect(await request(`/api/v1/jobs/${jobA.job_id}/quality-receipts`, { method: "POST", body: { fencing_token: jobA.fencing_token, receipt_type: "staging_review", receipt_sha256: receiptHash, dependency_hash: sha, validator_version: "staging-test-v1", payload } }), 201);
expect(await request(`/api/v1/jobs/${jobA.job_id}/quality-receipts`, { method: "POST", body: { fencing_token: jobA.fencing_token, receipt_type: "staging_review", receipt_sha256: "0".repeat(64), dependency_hash: sha, validator_version: "staging-test-v1", payload } }), 400, "COORDINATOR_QUALITY_RECEIPT_HASH_MISMATCH");
pass("quality-receipt-validation");

expect(await request(`/api/v1/jobs/${jobA.job_id}/checkpoint`, { method: "PUT", body: { fencing_token: jobA.fencing_token, stage: "DISCOVERY", status: "PENDING", checkpoint: { transition_marker: runId } } }), 200);
const pubJob = await claim(workerToken, `publication-${runId}`, keyFor("race-a"));
assert.equal(pubJob.stage, "FIREBASE_SYNCHRONIZATION");
const manifest = hashCanonical({ artifact: sha, run: runId }), idempotency = `pub-${runId}`;
const pub1 = expect(await request(`/api/v1/jobs/${pubJob.job_id}/publications/prepare`, { method: "POST", body: { fencing_token: pubJob.fencing_token, idempotency_key: idempotency, manifest_hash: manifest } }), 200);
const pub2 = expect(await request(`/api/v1/jobs/${pubJob.job_id}/publications/prepare`, { method: "POST", body: { fencing_token: pubJob.fencing_token, idempotency_key: idempotency, manifest_hash: manifest } }), 200);
assert.equal(pub1.publication_id, pub2.publication_id);
expect(await request(`/api/v1/jobs/${pubJob.job_id}/publications/prepare`, { method: "POST", body: { fencing_token: pubJob.fencing_token, idempotency_key: idempotency, manifest_hash: "1".repeat(64) } }), 409, "COORDINATOR_PUBLICATION_IDEMPOTENCY_CONFLICT");
const readback = { remote_objects_readback: true, remote_index_readback: true, manifest_hash: manifest, staging_run: runId }, readbackHash = hashCanonical(readback);
expect(await request(`/api/v1/jobs/${pubJob.job_id}/publications/readback`, { method: "POST", body: { fencing_token: pubJob.fencing_token, idempotency_key: idempotency, manifest_hash: manifest, receipt: readback, receipt_sha256: readbackHash } }), 200);
pass("publication-state-machine-and-idempotency");

const denied = await request(`/api/v1/workflows/${workflowId}/jobs`, { token: "", headers: {} });
expect(denied, 401, "COORDINATOR_AUTH_REQUIRED"); pass("unauthorized-request-rejected");

const maxBytes = Buffer.alloc(20 * 1024 * 1024 + 1);
const sizeResult = await new Promise((resolve, reject) => {
  const url = new URL(`${base}/api/v1/jobs/${jobA.job_id}/artifacts/${"f".repeat(64)}/content`);
  const req = http.request(url, { method: "PUT", headers: { authorization: `Bearer ${workerToken}`, "x-fencing-token": String(pubJob.fencing_token), "content-length": String(maxBytes.length) } }, res => {
    let raw = ""; res.setEncoding("utf8"); res.on("data", chunk => raw += chunk); res.on("end", () => resolve({ status: res.statusCode, raw }));
  });
  req.on("error", reject); req.end();
});
assert.equal(sizeResult.status, 413); pass("artifact-size-limit");

execFileSync("ssh", ["-i", sshKey, "-p", String(port), "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", target, "sudo -n docker restart migration-workflow-coordinator"], { stdio: "pipe", timeout: 30_000 });
let readyAfterRestart = false;
for (let attempt = 0; attempt < 20; attempt++) {
  await delay(1_000);
  const check = await fetch(`${base}/readyz`).catch(() => null);
  if (check?.ok) { readyAfterRestart = true; break; }
}
assert.equal(readyAfterRestart, true); pass("container-restart-health");

const persisted = expect(await request(`/api/v1/jobs/${pubJob.job_id}`, { headers: { "x-fencing-token": String(pubJob.fencing_token) } }), 200);
assert.equal(persisted.job.checkpoint.staging_run, runId);
const persistedArtifact = await request(`/api/v1/jobs/${jobA.job_id}/artifacts/${sha}/content`, { headers: { "x-fencing-token": String(pubJob.fencing_token) } });
expect(persistedArtifact, 200); assert.equal(contentHash(Buffer.from(persistedArtifact.raw, "binary")), sha);
const resumedPublication = expect(await request(`/api/v1/jobs/${pubJob.job_id}/publications/prepare`, { method: "POST", body: { fencing_token: pubJob.fencing_token, idempotency_key: idempotency, manifest_hash: manifest } }), 200);
assert.equal(resumedPublication.publication_id, pub1.publication_id); assert.equal(resumedPublication.state, "VERIFIED");
pass("sqlite-and-artifact-volumes-persist-after-restart");

const expiringJob = await claim(workerToken, `lease-expiry-${runId}`, keyFor("expire"), 30_000);
const renewedExpiry = await renew(workerToken, expiringJob, 30_000); assert.ok(renewedExpiry.lease_until_ms > expiringJob.lease_until_ms);
await delay(31_000);
let newLease = null;
for (let attempt = 0; attempt < 8 && !newLease; attempt++) {
  newLease = await claim(secondToken, `reclaim-${runId}-${attempt}`, keyFor("expire"));
  if (!newLease) await delay(1_000);
}
assert.ok(newLease.fencing_token > expiringJob.fencing_token);
const staleCheckpoint = await request(`/api/v1/jobs/${expiringJob.job_id}/checkpoint`, { method: "PUT", body: { fencing_token: expiringJob.fencing_token, stage: "DISCOVERY", status: "RUNNING", checkpoint: { stale: true } } });
expect(staleCheckpoint, 409, "COORDINATOR_LEASE_LOST");
const staleRenew = await request(`/api/v1/jobs/${expiringJob.job_id}/lease/renew`, { method: "POST", body: { fencing_token: expiringJob.fencing_token } });
expect(staleRenew, 409, "COORDINATOR_LEASE_LOST");
const stalePublication = await request(`/api/v1/jobs/${expiringJob.job_id}/publications/prepare`, { method: "POST", body: { fencing_token: expiringJob.fencing_token, idempotency_key: `stale-${runId}`, manifest_hash: "2".repeat(64) } });
expect(stalePublication, 409, "COORDINATOR_LEASE_LOST"); pass("lease-expiry-fencing-and-stale-worker-rejection");

expect(await request(`/api/v1/admin/workers/${encodeURIComponent(`staging-${runId}-revoke`)}`, { admin: true, method: "DELETE" }), 200);
expect(await request(`/api/v1/workers/${encodeURIComponent(`staging-${runId}-revoke`)}`, { token: revokedToken }), 401);
pass("worker-credential-revocation");

const exportCsv = await request(`/api/v1/admin/jobs/export.csv?workflow_id=${workflowId}`, { admin: true });
assert.equal(exportCsv.response.status, 200); assert.match(exportCsv.raw, new RegExp(keyFor("race-a"))); pass("csv-export");

const summary = await request("/api/v1/admin/stats", { admin: true });
expect(summary, 200);
process.stdout.write(`STAGING_ACCEPTANCE_SUMMARY ${JSON.stringify({ run_id: runId, checks: passed.length, worker_id: workerId, synthetic_jobs: jobs.map(item => item.job_key), artifact_sha256: sha, staging_only: true, firebase_written: false })}\n`);
