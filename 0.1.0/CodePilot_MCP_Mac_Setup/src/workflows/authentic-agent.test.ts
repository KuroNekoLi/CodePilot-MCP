import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinatorServer } from "../coordinator/server.js";
import { DEFAULT_AUTHENTIC_SOURCES, authenticRegistry, authenticAgentUsable } from "../coordinator/content-source.js";
import { listAuthenticSources, runAuthenticStage, claimAuthentic, readAuthenticSegments } from "./authentic-agent.js";
import { uploadArtifactRemote, checkpointRemote } from "../coordinator/bbc-client.js";

const fixtureSource = {
  sourceId: "fixture-rss", name: "Fixture RSS", adapter: "rss", enabled: true,
  targetLevels: ["A2", "B1"], discovery: "evergreen", retentionDays: 30, dailyQuota: 5,
  rightsPolicy: "review_required", topics: ["science"],
  feedUrl: "https://news.example.org/feed",
  allowedHosts: ["news.example.org", "media.example.org"],
  attribution: "Source: Fixture News.", termsUrl: "https://news.example.org/terms",
  rightsStatus: "review_required",
};
const unconfirmedSource = { ...fixtureSource, sourceId: "unconfirmed-rss", rightsStatus: "unconfirmed" };
const candidate = {
  externalId: "episode-1", title: "Fixture science episode",
  mediaUrl: "https://media.example.org/episode.mp3",
  sourceUrl: "https://news.example.org/story",
  publishedAt: "2026-03-31T01:00:00Z", mimeType: "audio/mpeg", declaredBytes: 123,
};

test("default authentic sources include diverse rights-verified sources and catalog-only entries", () => {
  const registry = authenticRegistry(DEFAULT_AUTHENTIC_SOURCES);
  const usable = [...registry.values()].filter(authenticAgentUsable);
  assert.ok(usable.length >= 4, "at least 4 agent-usable sources");
  const topics = new Set(usable.flatMap(s => s.topics ?? []));
  for (const topic of ["science", "news", "vocabulary", "environment"]) assert.ok(topics.has(topic), topic);
  const catalog = [...registry.values()].filter(s => !authenticAgentUsable(s));
  assert.ok(catalog.length >= 3);
  assert.ok(catalog.every(s => s.disabledReason), "catalog entries explain why");
});

test("agent flow: source list filter, rights rejection, request, discovery and source review stages, publish gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "authentic-agent-"));
  const admin = "a".repeat(48);
  const server = createCoordinatorServer({
    databasePath: join(dir, "db.sqlite"), artifactDirectory: join(dir, "artifacts"),
    adminToken: admin, authenticSources: [fixtureSource, unconfirmedSource],
    publisherTarget: { project: "demo-authentic", bucket: "demo-authentic.appspot.com", uid: "fixture-owner" },
    publisherToken: "p".repeat(48), publisherBaseUrl: "http://127.0.0.1:1",
    contentPublicationEnabled: true,
    museNativeValidator: { python: "fixture", wrapper: "fixture", bundle: "fixture", dart: "fixture", manifestSha256: "a".repeat(64) },
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address(); assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port + "/api/v1";
  const ah = { "x-coordinator-admin-token": admin };
  const post = async (path: string, body: unknown, headers: Record<string, string>) => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const previousRoot = process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
  process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY = join(dir, "worker-cache");
  try {
    const provision = await post("/admin/workers", {
      worker_id: "agent-worker", device_id: "d", runtime_id: "codepilot", session_id: "s",
      instance_id: "i", platform: "win32", capabilities: ["bbc.pipeline", "artifact.read", "artifact.write"],
    }, { ...ah, "idempotency-key": "provision" });
    assert.equal(provision.status, 201, JSON.stringify(provision.body));
    const remote = { baseUrl: base.slice(0, -7), workerId: "agent-worker", token: provision.body.token, timeoutMs: 30000 };
    const headers = { authorization: "Bearer " + provision.body.token, "x-maintenance-protocol": "2" };

    const science = await listAuthenticSources(remote, "science", "A2");
    assert.deepEqual(science.sources.map(s => s.source_id).sort(), ["fixture-rss", "unconfirmed-rss"]);
    assert.equal(science.sources.find(s => s.source_id === "fixture-rss")!.agent_usable, true);
    assert.equal(science.sources.find(s => s.source_id === "unconfirmed-rss")!.agent_usable, false);
    assert.equal(science.content_publication_enabled, true);

    const rejected = await post("/workflows/authentic-content-v1/requests",
      { request_id: "req-unconfirmed", source_id: "unconfirmed-rss", level: "A2", candidate }, headers);
    assert.notEqual(rejected.status, 201);
    assert.match(JSON.stringify(rejected.body), /CONTENT_SOURCE_RIGHTS_UNCONFIRMED/);

    const created = await post("/workflows/authentic-content-v1/requests",
      { request_id: "req-1", source_id: "fixture-rss", level: "A2", candidate }, headers);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(created.body.material_id, /^content_[a-f0-9]{64}$/);
    const jobKey = created.body.job.job_key;
    assert.equal(created.body.job.stage, "DISCOVERY");
    assert.equal(created.body.job.checkpoint.content_identity.access.ownerId, "fixture-owner");

    const replay = await post("/workflows/authentic-content-v1/requests",
      { request_id: "req-1", source_id: "fixture-rss", level: "A2", candidate }, headers);
    assert.equal(replay.body.job.job_id, created.body.job.job_id);

    // Publish gate: cannot prepare before PUBLICATION stage / full chain.
    const early = await post(`/jobs/${created.body.job.job_id}/authentic-publication/prepare`,
      { fencing_token: created.body.job.fencing_token, category: "科學", review_evidence: "reviewed fixture episode fully" }, headers);
    assert.notEqual(early.status, 202);
    assert.match(JSON.stringify(early.body), /CONTENT_PUBLICATION_STAGE_INVALID/);

    const discovery = await runAuthenticStage(remote, { request_id: "stage-1", job_key: jobKey, expected_stage: "DISCOVERY", job_id: created.body.job.job_id, fencing_token: created.body.job.fencing_token });
    assert.equal(discovery.stage, "DISCOVERY");
    await assert.rejects(
      runAuthenticStage(remote, { request_id: "stage-2", job_key: jobKey, expected_stage: "SOURCE_VALIDATION" }),
      /CONTENT_REVIEW_REQUIRED/);
    const reviewed = await runAuthenticStage(remote, {
      request_id: "stage-3", job_key: jobKey, expected_stage: "SOURCE_VALIDATION",
      review: { approved: true, reviewer: "agent", notes: "VOA-produced episode; no AP/Reuters/music segments; attribution recorded." },
    });
    assert.equal(reviewed.stage, "SOURCE_VALIDATION");

    // Segment visibility: register a transcript artifact with a seam overlap
    // and read it back through authentic_segments under a fresh lease.
    const claimed = await claimAuthentic(remote, { request_id: "claim-segments", job_key: jobKey, expected_stage: "MEDIA_ACQUISITION" }) as any;
    const fence = claimed.job.fencing_token;
    const transcriptBody = Buffer.from(JSON.stringify({
      schema: "bbc-full-asr-summary-v3", media_sha256: "a".repeat(64), duration_ms: 300000,
      decoded_coverage: "full", windows: [{ sha256: "c".repeat(64) }],
      segments: [
        { start_ms: 115000, end_ms: 119500, text: "The ocean is warming faster than before" },
        { start_ms: 118000, end_ms: 121000, text: "ocean is warming faster than before" },
      ],
    }));
    const transcriptSha = createHash("sha256").update(transcriptBody).digest("hex");
    mkdirSync(join(dir, "worker-cache"), { recursive: true });
    const transcriptPath = join(dir, "worker-cache", "transcript.json");
    writeFileSync(transcriptPath, transcriptBody);
    await uploadArtifactRemote(remote, { jobId: created.body.job.job_id, fencingToken: fence, filePath: transcriptPath, artifactType: "transcript", expectedSha256: transcriptSha });
    await checkpointRemote(remote, created.body.job.job_id, fence,
      { stage: "MEDIA_ACQUISITION", status: "RUNNING", patch: { transcript_sha256: transcriptSha } });
    const visible = await readAuthenticSegments(remote, { job_id: created.body.job.job_id, fencing_token: fence });
    assert.equal(visible.kind, "transcript");
    assert.equal(visible.total, 2);
    assert.equal(visible.segments[1]!.overlaps_previous, true);
    assert.match(String(visible.segments[0]!.text), /ocean is warming/);
  } finally {
    if (previousRoot === undefined) delete process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;
    else process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY = previousRoot;
    await new Promise<void>(r => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
