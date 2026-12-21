import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoordinatorServer } from "../coordinator/server.js";
import {
  admitAutonomousRun,
  claimDueAutonomousRun,
  claimNextJob,
  createDynamicSchedule,
  createJobs,
  issueWorker,
  listAutonomousJobs,
  listDynamicSchedules,
  openCoordinatorDatabase,
  registerWorkflow,
  reconcileScheduleStopConditions,
  tickDynamicSchedules,
} from "../coordinator/store.js";
import { ADMIN } from "../coordinator/maintenance.js";
import { maintenanceRoute } from "../coordinator/maintenance-api.js";
import { BBC_CHANNEL_ID } from "../coordinator/bbc-retention.js";
import { BBC_COORDINATOR_WORKFLOW } from "../coordinator/bbc-client.js";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { agentCommand } from "../memory/agent.js";
import { createTaskPlan } from "../memory/task-plans.js";
import {
  bindScheduleToAgentTask,
  deterministicReasoningRequestId,
  postAutonomousReasoningRequest,
} from "./autonomous-agent-bridge.js";
import {
  hydrateAutonomousWorkerEnvironment,
  loadAutonomousWorkerConfigFromEnv,
  resolveAllowedChannels,
  resolveDownloadedM4aPath,
  runAutonomousWorkerCycle,
  runLearningKitPrepare,
} from "./autonomous-youtube-worker.js";

test("dynamic scheduler enforces today-only, dedup, manual priority, maintenance yield, crash recovery, target limit, and stop_at", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-worker-unit-"));
  const db = openCoordinatorDatabase(join(scratch, "coord.sqlite3"));
  try {
    const worker = issueWorker(db, {
      worker_id: "auto-worker-1",
      device_id: "win-dev-1",
      runtime_id: "node-1",
      session_id: "sess-1",
      instance_id: "inst-1",
      platform: "win32",
      capabilities: ["workflow.bbc-pipeline-v1", "bbc.pipeline"],
    });
    const now = Date.now();
    registerWorkflow(db, BBC_COORDINATOR_WORKFLOW, now);
    const todayIso = new Date(now - 60_000).toISOString();
    const yesterdayIso = new Date(now - 36 * 3_600_000).toISOString();

    // Pre-existing manual duplicate video ID.
    createJobs(
      db,
      "bbc-pipeline-v1",
      [
        {
          job_key: "ExistingV01",
          title: "Manual duplicate video",
          checkpoint: {
            source_channel_id: BBC_CHANNEL_ID,
            published_at: todayIso,
            source_url: "https://www.youtube.com/watch?v=ExistingV01",
          },
        },
        {
          job_key: "ManualFirst",
          title: "Manual priority job",
          priority: 0,
          checkpoint: {
            source_channel_id: BBC_CHANNEL_ID,
            published_at: todayIso,
            source_url: "https://www.youtube.com/watch?v=ManualFirst",
          },
        },
      ],
      now,
    );

    // 1. Create interval schedule: every 30 min, 1 per run, stop after 2 completed lessons total.
    const { schedule } = createDynamicSchedule(
      db,
      "create-30m-target2",
      {
        schedule_id: "sched-30m-target2",
        mode: "interval",
        interval_minutes: 30,
        per_run_count: 1,
        daily_cap: 5,
        total_target_count: 2,
        allowed_channel_ids: [BBC_CHANNEL_ID],
        run_immediately: true,
      },
      now,
    );
    assert.equal(schedule.revision, 2);

    // 2. Maintenance V2 active blocks due run claiming cleanly.
    const maintStart = maintenanceRoute(
      db,
      ADMIN,
      "POST",
      "/api/v2/maintenance/sessions",
      { scope: { type: "GLOBAL", id: "GLOBAL" }, operation_kind: "MANUAL", reason_code: "UPGRADE_TEST" },
      "maint-key-1",
    );
    assert.equal(maintStart.status, 201);
    const blocked = claimDueAutonomousRun(db, worker.worker_id, 60_000, now);
    assert.equal(blocked.maintenance_blocked, true);
    assert.equal(blocked.run, null);

    // End maintenance so scheduler can proceed.
    const maintBody = maintStart.body as { session_id: string; generation: string };
    maintenanceRoute(
      db,
      ADMIN,
      "POST",
      `/api/v2/maintenance/sessions/${maintBody.session_id}/transition`,
      { generation: maintBody.generation, expected_state_version: 1, action: "cancel", evidence: { kind: "NO_SIDE_EFFECTS" } },
      "maint-cancel-1",
    );

    // 3. Crash recovery on autonomous run claim lease expiration.
    const firstClaim = claimDueAutonomousRun(db, worker.worker_id, 30_000, now);
    assert.ok(firstClaim.run);
    const recoveredClaim = claimDueAutonomousRun(db, worker.worker_id, 30_000, now + 31_000);
    assert.ok(recoveredClaim.run);
    assert.equal(recoveredClaim.run!.run_id, firstClaim.run!.run_id);

    // 4. Admit filters out yesterday, live stream, unapproved channel, and existing duplicate.
    const admitted1 = admitAutonomousRun(
      db,
      recoveredClaim.run!.run_id,
      worker.worker_id,
      [
        { video_id: "YesterdayV1", title: "Old video", source_channel_id: BBC_CHANNEL_ID, published_at: yesterdayIso },
        { video_id: "LiveVideo01", title: "Live news", source_channel_id: BBC_CHANNEL_ID, published_at: todayIso, live_status: "is_live" },
        { video_id: "OtherChan01", title: "Other channel", source_channel_id: "UCK7tptUDHh-RYDsdxO1-5QQ", published_at: todayIso },
        { video_id: "ExistingV01", title: "Dup video", source_channel_id: BBC_CHANNEL_ID, published_at: todayIso },
        { video_id: "TodayValid1", title: "Today valid 1", source_channel_id: BBC_CHANNEL_ID, published_at: todayIso },
        { video_id: "TodayValid2", title: "Today valid 2", source_channel_id: BBC_CHANNEL_ID, published_at: todayIso },
      ],
      now + 31_000,
    );
    // per_run_count = 1 admits exactly 1 valid video.
    assert.equal(admitted1.admitted_jobs.length, 1);
    assert.equal(admitted1.admitted_jobs[0]!.job_key, "TodayValid1");
    assert.ok(admitted1.skipped_duplicates.includes("ExistingV01"));
    assert.equal(admitted1.skipped_ineligible.length, 3);

    // 5. Manual job claims BEFORE autonomous job (`priority: 0` > `priority: -10`).
    const claimedManualFirst = claimNextJob(db, worker.worker_id, "bbc-pipeline-v1", 60_000, now + 31_000);
    assert.ok(claimedManualFirst);
    assert.notEqual(claimedManualFirst!.job_key, "TodayValid1");

    // 6. When 2 autonomous jobs reach COMPLETED, cumulative target auto-stops schedule cleanly.
    const job2 = createJobs(
      db,
      "bbc-pipeline-v1",
      [{ job_key: "TodayValid3", title: "Second lesson", priority: -10, checkpoint: { source_channel_id: BBC_CHANNEL_ID, published_at: todayIso } }],
      now + 32_000,
    ).jobs[0]!;
    db.prepare("INSERT INTO coordinator_autonomous_jobs VALUES(?,?,?,?,?)").run(
      job2.job_id,
      "sched-30m-target2",
      recoveredClaim.run!.run_id,
      admitted1.schedule.progress.business_date_taipei,
      now + 32_000,
    );
    db.prepare("UPDATE coordinator_jobs SET status = 'COMPLETED' WHERE job_key IN ('TodayValid1','TodayValid3')").run();
    tickDynamicSchedules(db, now + 33_000);
    const listed = listDynamicSchedules(db, now + 33_000);
    const completedSched = listed.schedules.find((s) => s.scheduleId === "sched-30m-target2")!;
    assert.equal(completedSched.status, "COMPLETED");
    assert.equal(completedSched.stopReason, "TOTAL_TARGET_REACHED");
    assert.equal(completedSched.progress.completed_count, 2);
    assert.equal(completedSched.nextRunAtMs, null);

    // 7. stop_at_ms cutoff transitions schedule to COMPLETED at stop_at_ms.
    createDynamicSchedule(
      db,
      "create-stop-at",
      {
        schedule_id: "sched-stop-at",
        mode: "interval",
        interval_minutes: 30,
        per_run_count: 1,
        stop_at_ms: now + 120_000,
        allowed_channel_ids: [BBC_CHANNEL_ID],
      },
      now,
    );
    tickDynamicSchedules(db, now + 120_000);
    const afterCutoff = listDynamicSchedules(db, now + 120_000).schedules.find((s) => s.scheduleId === "sched-stop-at")!;
    assert.equal(afterCutoff.status, "COMPLETED");
    assert.equal(afterCutoff.stopReason, "STOP_AT_REACHED");
    assert.equal(afterCutoff.nextRunAtMs, null);
  } finally {
    db.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("autonomous worker runs headless on Coordinator timer and honors COORDINATOR_AUTONOMOUS_PUBLISH_ENABLED fail-closed gate", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-worker-http-"));
  const adminToken = "http-admin-token-0123456789abcdef";
  const coordinator = createCoordinatorServer({
    databasePath: join(scratch, "coordinator.sqlite3"),
    artifactDirectory: join(scratch, "artifacts"),
    adminToken,
    autonomousTimerIntervalMs: 50,
    autonomousAutoPublishEnabled: false,
    publisherTarget: { project: "demo-project", bucket: "demo-bucket", uid: "owner-1" },
    publisherToken: "pub-token",
    publisherBaseUrl: "http://127.0.0.1:9999",
  });
  await new Promise<void>((resolveListen) => coordinator.listen(0, "127.0.0.1", () => resolveListen()));
  const address = coordinator.address();
  if (!address || typeof address === "string") throw new Error("COORDINATOR_PORT_MISSING");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Register BBC pipeline workflow via admin API.
    const wfRes = await fetch(`${baseUrl}/api/v1/admin/workflows`, {
      method: "POST",
      headers: {
        "x-coordinator-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(BBC_COORDINATOR_WORKFLOW),
    });
    assert.equal(wfRes.status, 201);

    // Issue a worker via admin API.
    const issueRes = await fetch(`${baseUrl}/api/v1/admin/workers`, {
      method: "POST",
      headers: {
        "x-coordinator-admin-token": adminToken,
        "idempotency-key": "issue-auto-worker",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        worker_id: "worker-headless-1",
        device_id: "dev-1",
        runtime_id: "rt-1",
        session_id: "sess-1",
        instance_id: "inst-1",
        platform: "win32",
        capabilities: ["workflow.bbc-pipeline-v1", "bbc.pipeline"],
      }),
    });
    assert.equal(issueRes.status, 201);
    const issued = (await issueRes.json()) as { token: string };

    // Create immediate interval schedule with auto_publish requested while server gate is OFF.
    const createRes = await fetch(`${baseUrl}/api/v1/admin/schedules`, {
      method: "POST",
      headers: {
        "x-coordinator-admin-token": adminToken,
        "idempotency-key": "sched-headless-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        schedule_id: "headless-30m",
        mode: "interval",
        interval_minutes: 30,
        per_run_count: 1,
        auto_publish: true,
        run_immediately: true,
      }),
    });
    assert.equal(createRes.status, 200);

    // Wait briefly for Coordinator background timer (no MCP session needed!) to materialize DUE run.
    await new Promise((r) => setTimeout(r, 120));

    const fakeManifest = "a".repeat(64);
    let observedHold = false;
    const cycleResult = await runAutonomousWorkerCycle({
      coordinatorUrl: baseUrl,
      workerId: "worker-headless-1",
      workerToken: issued.token,
      discoverCandidates: async () => [
        {
          video_id: "Headless001",
          title: "Headless today lesson",
          source_channel_id: BBC_CHANNEL_ID,
          published_at: new Date(Date.now() - 30_000).toISOString(),
        },
      ],
      executeJob: async (job, publicationLimits, client) => {
        assert.equal(publicationLimits.autonomous_publish_authorized, false);
        const fence = Number(job.fencing_token);
        const jobId = String(job.job_id);
        // Coordinator directly rejects unauthorized autonomous publications/prepare with 403 COORDINATOR_AUTONOMOUS_PUBLISH_HOLD.
        await assert.rejects(
          () =>
            client.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/publications/prepare`, {
              method: "POST",
              body: JSON.stringify({
                fencing_token: fence,
                idempotency_key: `pub-${jobId}`,
                manifest_hash: fakeManifest,
              }),
            }),
          /COORDINATOR_AUTONOMOUS_PUBLISH_HOLD/,
        );
        observedHold = true;
        return {
          stage: "DISCOVERY",
          preparePublication: {
            idempotency_key: `pub-${jobId}`,
            manifest_hash: fakeManifest,
          },
        };
      },
    });

    assert.equal(observedHold, true);
    assert.equal(cycleResult.admitted_count, 1);
    assert.equal(cycleResult.status, "JOB_PROCESSED");
    assert.equal(cycleResult.publish_prepared, false);
    assert.equal(cycleResult.publish_held, true);
    assert.equal(cycleResult.autonomous_publish_authorized, false);
  } finally {
    await new Promise<void>((resolveClose) => coordinator.close(() => resolveClose()));
    await rm(scratch, { recursive: true, force: true });
  }
});

test("loadAutonomousWorkerConfigFromEnv hydrates persisted config and OS secret without overwriting explicit env", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-worker-config-"));
  try {
    const cfgDir = join(scratch, "CodePilotMCP");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(
      join(cfgDir, "config.json"),
      JSON.stringify({
        version: 1,
        dataDir: join(scratch, "data"),
        env: {
          BBC_WORKFLOW_COORDINATOR_URL: "http://127.0.0.1:18092/",
          BBC_WORKFLOW_WORKER_ID: "persisted-worker",
          YT_DLP_PATH: "C:\\tools\\yt-dlp.exe",
        },
      }),
      "utf8",
    );

    const hydrated = hydrateAutonomousWorkerEnvironment({
      env: { YT_DLP_PATH: "C:\\override\\yt-dlp.exe" },
      applyToProcessEnv: false,
      configDir: cfgDir,
      loadSecret: () => "dpapi-secret-token",
    });
    assert.equal(hydrated.BBC_WORKFLOW_COORDINATOR_URL, "http://127.0.0.1:18092/");
    assert.equal(hydrated.BBC_WORKFLOW_WORKER_ID, "persisted-worker");
    assert.equal(hydrated.BBC_WORKFLOW_WORKER_TOKEN, "dpapi-secret-token");
    assert.equal(hydrated.YT_DLP_PATH, "C:\\override\\yt-dlp.exe");
    assert.equal(hydrated.CODEPILOT_DATA_DIR, join(scratch, "data"));

    const loaded = loadAutonomousWorkerConfigFromEnv(
      {},
      {
        applyToProcessEnv: false,
        configDir: cfgDir,
        loadSecret: () => "dpapi-secret-token",
      },
    );
    assert.equal(loaded.coordinatorUrl, "http://127.0.0.1:18092/");
    assert.equal(loaded.workerId, "persisted-worker");
    assert.equal(loaded.workerToken, "dpapi-secret-token");

    assert.throws(
      () =>
        loadAutonomousWorkerConfigFromEnv({
          AUTONOMOUS_WORKER_DISABLE_CONFIG_FALLBACK: "1",
        }),
      /AUTONOMOUS_WORKER_ENV_REQUIRED/,
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("autonomous_only claim skips manual priority backlog, exposes autonomous-jobs, and enforces auto_publish stop gate", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-worker-scope-"));
  const adminToken = "scope-admin-token-0123456789abcdef";
  const coordinator = createCoordinatorServer({
    databasePath: join(scratch, "coordinator.sqlite3"),
    artifactDirectory: join(scratch, "artifacts"),
    adminToken,
    autonomousTimerIntervalMs: 0,
    autonomousAutoPublishEnabled: true,
    publisherTarget: { project: "demo-project", bucket: "demo-bucket", uid: "owner-1" },
    publisherToken: "pub-token",
    publisherBaseUrl: "http://127.0.0.1:9999",
  });
  await new Promise<void>((resolveListen) => coordinator.listen(0, "127.0.0.1", () => resolveListen()));
  const address = coordinator.address();
  if (!address || typeof address === "string") throw new Error("COORDINATOR_PORT_MISSING");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const wfRes = await fetch(`${baseUrl}/api/v1/admin/workflows`, {
      method: "POST",
      headers: { "x-coordinator-admin-token": adminToken, "content-type": "application/json" },
      body: JSON.stringify(BBC_COORDINATOR_WORKFLOW),
    });
    assert.equal(wfRes.status, 201);

    const issueRes = await fetch(`${baseUrl}/api/v1/admin/workers`, {
      method: "POST",
      headers: {
        "x-coordinator-admin-token": adminToken,
        "idempotency-key": "issue-scope-worker",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        worker_id: "worker-scope-1",
        device_id: "dev-1",
        runtime_id: "rt-1",
        session_id: "sess-1",
        instance_id: "inst-1",
        platform: "win32",
        capabilities: ["workflow.bbc-pipeline-v1", "bbc.pipeline"],
      }),
    });
    assert.equal(issueRes.status, 201);
    const { token } = (await issueRes.json()) as { token: string };

    // Create high-priority manual backlog job (`priority: 10`).
    const now = Date.now();
    const manualRes = await fetch(`${baseUrl}/api/v1/workflows/bbc-pipeline-v1/jobs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-maintenance-protocol": "2",
        "idempotency-key": "manual-hi-prio",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jobs: [
          {
            job_key: "ManualHiP01",
            title: "Manual high priority job",
            priority: 10,
            checkpoint: { source_channel_id: BBC_CHANNEL_ID, published_at: new Date(now - 60_000).toISOString() },
          },
        ],
      }),
    });
    assert.equal(manualRes.status, 200);

    // Create auto_publish schedule with total_target_count = 1.
    const schedRes = await fetch(`${baseUrl}/api/v1/admin/schedules`, {
      method: "POST",
      headers: {
        "x-coordinator-admin-token": adminToken,
        "idempotency-key": "sched-autopub-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        schedule_id: "sched-autopub-1",
        mode: "interval",
        interval_minutes: 15,
        per_run_count: 1,
        daily_cap: 2,
        total_target_count: 1,
        auto_publish: true,
        run_immediately: true,
      }),
    });
    assert.equal(schedRes.status, 200);
    await fetch(`${baseUrl}/api/v1/admin/schedules/tick`, {
      method: "POST",
      headers: { "x-coordinator-admin-token": adminToken, "content-type": "application/json" },
      body: "{}",
    });

    const claimedKeys: string[] = [];
    const cycle1 = await runAutonomousWorkerCycle({
      coordinatorUrl: baseUrl,
      workerId: "worker-scope-1",
      workerToken: token,
      discoverCandidates: async () => [
        {
          video_id: "AutoVid0001",
          title: "Autonomous target video",
          source_channel_id: BBC_CHANNEL_ID,
          published_at: new Date(now - 30_000).toISOString(),
        },
      ],
      executeJob: async (job) => {
        claimedKeys.push(String(job.job_key));
        return {
          outcome: "BLOCKED",
          stage: String(job.stage),
        };
      },
    });
    assert.equal(cycle1.status, "JOB_PROCESSED");
    // Must claim AutoVid0001 (`priority: -10`), NEVER ManualHiP01 (`priority: 10`)!
    assert.deepEqual(claimedKeys, ["AutoVid0001"]);

    // Verify autonomous-jobs endpoint returns linkage metadata.
    const jobsRes = await fetch(`${baseUrl}/api/v1/workflows/bbc-pipeline-v1/autonomous-jobs?schedule_id=sched-autopub-1`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(jobsRes.status, 200);
    const jobsBody = (await jobsRes.json()) as {
      autonomous_publish_authorized: boolean;
      jobs: Array<{ schedule_id: string; run_id: string; job_key: string; video_id: string }>;
    };
    assert.equal(jobsBody.autonomous_publish_authorized, true);
    assert.equal(jobsBody.jobs.length, 1);
    assert.equal(jobsBody.jobs[0]!.schedule_id, "sched-autopub-1");
    assert.equal(jobsBody.jobs[0]!.job_key, "AutoVid0001");
    assert.equal(jobsBody.jobs[0]!.video_id, "AutoVid0001");

    // Verify auto_publish schedule does NOT stop on completed_count alone without published publication.
    const db = openCoordinatorDatabase(join(scratch, "coordinator.sqlite3"));
    try {
      db.prepare("UPDATE coordinator_jobs SET status = 'COMPLETED' WHERE job_key = 'AutoVid0001'").run();
      assert.equal(reconcileScheduleStopConditions(db, Date.now()), 0);
      const beforePub = listDynamicSchedules(db).schedules.find((s) => s.scheduleId === "sched-autopub-1")!;
      assert.equal(beforePub.status, "ACTIVE");
      assert.equal(beforePub.progress.published_count, 0);

      const jobRow = db.prepare("SELECT job_id FROM coordinator_jobs WHERE job_key = 'AutoVid0001'").get() as { job_id: string };
      const validHash = "a".repeat(64);
      db.prepare(
        `INSERT INTO coordinator_publications(publication_id, job_id, idempotency_key, request_worker_id, authorized_fencing_token, target_key, target_json, request_hash, manifest_hash, quality_receipt_id, publication_generation, execution_attempt, state, created_at_ms, updated_at_ms)
         VALUES('pub-1', ?, 'ik-1', 'worker-scope-1', 1, ?, '{}', ?, ?, NULL, 1, 1, 'COMPLETED', ?, ?)`,
      ).run(jobRow.job_id, validHash, validHash, validHash, now, now);

      assert.equal(reconcileScheduleStopConditions(db, Date.now()), 1);
      const afterPub = listDynamicSchedules(db).schedules.find((s) => s.scheduleId === "sched-autopub-1")!;
      assert.equal(afterPub.status, "COMPLETED");
      assert.equal(afterPub.stopReason, "TOTAL_TARGET_REACHED");
      assert.equal(afterPub.progress.published_count, 1);
      const linked = listAutonomousJobs(db, { scheduleId: "sched-autopub-1" });
      assert.equal(linked[0]!.publication_id, "pub-1");
      assert.equal(linked[0]!.publication_state, "COMPLETED");
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((resolveClose) => coordinator.close(() => resolveClose()));
    await rm(scratch, { recursive: true, force: true });
  }
});

test("autonomous-agent-bridge delivers requests idempotently and replays a second blocked job on resume", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-agent-bridge-"));
  const repoDir = join(scratch, "repo");
  const prevDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");

  try {
    await mkdir(repoDir, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, windowsHide: true, stdio: "ignore" });
    git("init", "-b", "main");
    git("remote", "add", "origin", "https://github.com/example/repo.git");
    await writeFile(join(repoDir, "a.txt"), "test");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    const approved = await approveProjectRegistration((await requestProjectRegistration(repoDir)).request_id);
    const plan = await createTaskPlan({
      projectId: approved.project_id,
      goal: "Test autonomous reasoning bridge",
      mode: "inspect",
      constraints: ["test only"],
      packets: [
        {
          key: "monitor",
          title: "Monitor schedule",
          acceptance: ["published == 2"],
          write_paths: ["a.txt"],
        },
      ],
    });
    const started = await agentCommand({ project_id: approved.project_id, task_id: plan.task_id, action: "start" });
    assert.equal(started.revision, 1);

    bindScheduleToAgentTask("sched-bridge-1", approved.project_id, plan.task_id);
    const reqId = deterministicReasoningRequestId("job-123", "CLASSIFICATION", 4);
    const first = postAutonomousReasoningRequest({
      schedule_id: "sched-bridge-1",
      run_id: "run-1",
      job_id: "job-123",
      video_id: "Vid12345678",
      title: "Sample title",
      stage: "CLASSIFICATION",
      request_id: reqId,
      summary: "Classify this video.",
      fencing_token: 4,
    });
    assert.equal(first.posted, true);

    const status1 = await agentCommand({ project_id: approved.project_id, task_id: plan.task_id, action: "status" });
    assert.equal(status1.revision, 2);
    assert.equal(status1.next, "reason_and_submit");
    assert.equal(status1.reasoning_request?.request_id, reqId);
    assert.ok(status1.reasoning_request?.question.includes("CLASSIFICATION"));

    // Idempotent replay does not double-bump revision.
    const second = postAutonomousReasoningRequest({
      schedule_id: "sched-bridge-1",
      run_id: "run-1",
      job_id: "job-123",
      video_id: "Vid12345678",
      title: "Sample title",
      stage: "CLASSIFICATION",
      request_id: reqId,
      summary: "Classify this video.",
      fencing_token: 4,
    });
    assert.equal(second.posted, true);
    assert.equal(second.reason, "ALREADY_POSTED");
    const status2 = await agentCommand({ project_id: approved.project_id, task_id: plan.task_id, action: "status" });
    assert.equal(status2.revision, 2);
    assert.match(status2.instruction, /perform the listed semantic stage.*before agent_continue submit/);

    const unreplayed = {
      schema: "autonomous-reasoning-pending-v1",
      schedule_id: "sched-bridge-1", run_id: "run-2", job_id: "job-456", video_id: "Vid12345679",
      title: "A separate video", stage: "TRANSCRIPTION",
      request_id: deterministicReasoningRequestId("job-456", "TRANSCRIPTION", 5),
      summary: "Review the registered ASR candidate.",
      details: { asr_candidate_sha256: "a".repeat(64) },
    };
    const source = (request: typeof unreplayed, stage = request.stage, status = "BLOCKED") => ({
      job_id: request.job_id, schedule_id: request.schedule_id, stage, status, awaiting_reasoning: true, reasoning_pending: request,
    });
    const original = {
      ...unreplayed, job_id: "job-123", run_id: "run-1", stage: "CLASSIFICATION", request_id: reqId,
    };
    const advanced = source({
      ...unreplayed, job_id: "job-789",
      request_id: deterministicReasoningRequestId("job-789", "TRANSCRIPTION", 5),
    }, "SUBTITLE_GENERATION", "RUNNING");
    let jobs = [advanced, source(unreplayed), source(original)];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.pathname, "/api/v1/workflows/bbc-pipeline-v1/autonomous-jobs");
      assert.equal(endpoint.searchParams.get("schedule_id"), "sched-bridge-1");
      return Response.json({ jobs: endpoint.searchParams.get("status") === "BLOCKED"
        ? jobs.filter(job => job.status === "BLOCKED") : jobs });
    });
    const env = {
      BBC_WORKFLOW_COORDINATOR_URL: "http://127.0.0.1:1",
      BBC_WORKFLOW_WORKER_ID: "handoff-worker",
      BBC_WORKFLOW_WORKER_TOKEN: "fixture-token",
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const planArgs = { project_id: approved.project_id, task_id: plan.task_id };
      const resume = () => agentCommand({ ...planArgs, action: "resume" });
      const initial = await resume();
      assert.equal(initial.reasoning_request?.request_id, reqId);
      assert.equal(initial.reasoning_handoff?.coordinator_pending_jobs, 2);

      await assert.rejects(agentCommand({ ...planArgs, action: "submit", revision: initial.revision,
        request_id: reqId, text: "Fixture decision without Coordinator advancement." }),
        /AGENT_AUTONOMOUS_STAGE_EVIDENCE_REQUIRED/);
      jobs = [advanced, source(unreplayed), source(original, "TRANSCRIPTION", "RUNNING")];
      await agentCommand({ ...planArgs, action: "submit", revision: initial.revision,
        request_id: reqId, text: "Classification moved to TRANSCRIPTION, with receipt verified." });
      const resumed = await resume();
      assert.equal(resumed.reasoning_request?.request_id, unreplayed.request_id);
      assert.equal(resumed.reasoning_handoff?.state, "READY_FOR_MODEL");
      assert.equal((await resume()).revision, resumed.revision);

      await assert.rejects(agentCommand({ ...planArgs, action: "submit", revision: resumed.revision,
        request_id: unreplayed.request_id, text: "Fixture decision without Coordinator advancement." }),
        /AGENT_AUTONOMOUS_STAGE_EVIDENCE_REQUIRED/);
      const stillBlocked = await resume();
      assert.equal(stillBlocked.revision, resumed.revision);
      assert.equal(stillBlocked.reasoning_request?.request_id, unreplayed.request_id);
      assert.equal(stillBlocked.reasoning_handoff?.coordinator_pending_jobs, 1);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    if (prevDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = prevDataDir;
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("resolveDownloadedM4aPath recovers non-ASCII Windows fullwidth filename by videoId suffix and sha256", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-worker-utf8-"));
  try {
    const videoId = "mDmetGGlRQg";
    const bytes = Buffer.from("m4a-utf8-fixture-bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const realName = `Microsoft warning \uff5c BBC News [${videoId}].m4a`;
    const realPath = join(scratch, realName);
    await writeFile(realPath, bytes);

    const corruptedPath = join(scratch, `Microsoft warning \ufffd BBC News [${videoId}].m4a`);
    const resolved = await resolveDownloadedM4aPath({ path: corruptedPath, sha256 }, videoId, scratch);
    assert.equal(resolved, realPath);

    const direct = await resolveDownloadedM4aPath({ path: realPath, sha256 }, videoId, scratch);
    assert.equal(direct, realPath);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("runLearningKitPrepare stages extensionless cached SRT blobs and recovers from empty manifest.json", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "autonomous-kit-prepare-"));
  try {
    const blobSha = "b823e37b556346e67472db5bf519fd81f3134dc4407d72194b28f8108c378307";
    const cachedBlob = join(scratch, blobSha);
    const workDir = join(scratch, "kit-work");
    const srtContent = "1\n00:00:00,000 --> 00:00:04,500\nCyber attacks on critical infrastructure are rising.\n針對關鍵基礎設施的網路攻擊正在增加。\n";
    await writeFile(cachedBlob, srtContent, "utf8");
    await mkdir(workDir, { recursive: true });
    await writeFile(join(workDir, "manifest.json"), JSON.stringify({ jobs: [] }), "utf8");

    const prepared = await runLearningKitPrepare(cachedBlob, workDir, AbortSignal.timeout(30_000), "mDmetGGlRQg");
    assert.match(prepared.jobId, /^[a-f0-9]{64}$/);
    assert.equal(prepared.chunks.length > 0, true);
    assert.equal(prepared.requests.length, prepared.chunks.length);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("resolveAllowedChannels retains confirmed extended channels alongside legacy channels", () => {
  const cnaId = "UC83jt4dlz1Gjl58fzQrrKZg";
  const resolved = resolveAllowedChannels({
    allowedChannelIds: [BBC_CHANNEL_ID, cnaId],
  } as Parameters<typeof resolveAllowedChannels>[0]);
  assert.deepEqual(resolved.map((c) => c.id), [BBC_CHANNEL_ID, cnaId]);
  assert.equal(resolved[0]?.name, "BBC News");
  assert.equal(resolved[1]?.id, cnaId);
  assert.equal(resolved[1]?.enabled, true);
});
