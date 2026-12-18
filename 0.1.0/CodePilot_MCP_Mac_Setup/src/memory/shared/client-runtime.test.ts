import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveProjectRegistration, requestProjectRegistration } from "../../workspace/registry.js";
import { captureEngineeringMemory, searchEngineeringMemory } from "../engineering.js";
import { proposeMemory, queryMemories, reviewMemory } from "../decisions.js";
import { openDatabase } from "../tasks.js";
import { CentralMemoryStore, type Grant } from "./central-store.js";
import { resolveRepositoryIdentity } from "./repository-identity.js";
import { createMemoryTlsServer } from "./transport-auth.js";
import { closeSharedMemoryCaches, syncAndSearchShared } from "./client-runtime.js";
import { syncSharedQueryOnRead } from "./runtime-tools.js";

let opensslAvailable = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  opensslAvailable = false;
}

function initRepo(dir: string, origin: string) {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", origin);
  writeFileSync(join(dir, "README.md"), "fixture\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "init");
}

function createCerts(tlsDir: string) {
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: tlsDir, stdio: "ignore", timeout: 15000 });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Test CA");
  for (const name of ["server", "device-mac", "device-win"]) {
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`);
    writeFileSync(
      join(tlsDir, `${name}.ext`),
      name === "server" ? "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" : "extendedKeyUsage=clientAuth\n",
    );
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", `${name}.pem`, "-days", "1", "-extfile", `${name}.ext`);
    chmodSync(join(tlsDir, `${name}.pem`), 0o600);
    chmodSync(join(tlsDir, `${name}.key`), 0o600);
  }
  chmodSync(join(tlsDir, "ca.pem"), 0o600);
  const fp = (name: string) =>
    execFileSync("openssl", ["x509", "-in", join(tlsDir, `${name}.pem`), "-noout", "-fingerprint", "-sha256"], { encoding: "utf8" })
      .trim()
      .split("=")[1]!
      .replace(/:/g, "")
      .toLowerCase();
  return { fpMac: fp("device-mac"), fpWin: fp("device-win") };
}

test("bidirectional shared memory syncs Mac<->Windows, prevents duplicates/loops, isolates repos, and supports offline recovery", { skip: !opensslAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "shared-client-runtime-"));
  const priorData = process.env.CODEPILOT_DATA_DIR;
  const priorCfg = process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG;
  const priorEnabled = process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED;

  const tlsDir = join(root, "tls");
  const { fpMac, fpWin } = createCerts(tlsDir);
  const store = new CentralMemoryStore(join(root, "central.sqlite3"));
  const repoA = resolveRepositoryIdentity("tenant_t", { host: "github.com", full_name: "owner/repo-a" }, { id: "101", full_name: "owner/repo-a", can_read: true });
  const repoB = resolveRepositoryIdentity("tenant_t", { host: "github.com", full_name: "owner/repo-b" }, { id: "202", full_name: "owner/repo-b", can_read: true });
  const exp = Date.now() + 3600_000;
  const grants: Grant[] = [
    { tenant_id: "tenant_t", device_id: "mac", account_id: "42", enrollment_id: "mac_a", generation: 1, repository: repoA, access: "write", reviewer: true, expires_at: exp },
    { tenant_id: "tenant_t", device_id: "win", account_id: "42", enrollment_id: "win_a", generation: 1, repository: repoA, access: "write", reviewer: true, expires_at: exp },
    { tenant_id: "tenant_t", device_id: "mac", account_id: "42", enrollment_id: "mac_b", generation: 1, repository: repoB, access: "write", reviewer: true, expires_at: exp },
    { tenant_id: "tenant_t", device_id: "win", account_id: "42", enrollment_id: "win_b", generation: 1, repository: repoB, access: "write", reviewer: true, expires_at: exp },
  ];
  for (const g of grants) store.installGrant(g);
  const bindings = grants.map((g) => ({
    fingerprint_sha256: g.device_id === "mac" ? fpMac : fpWin,
    repository_key: g.repository.repository_key,
    principal: { tenant_id: g.tenant_id, device_id: g.device_id, account_id: g.account_id, enrollment_id: g.enrollment_id, generation: g.generation },
  }));
  const server = createMemoryTlsServer(
    store,
    {
      ca: await import("node:fs/promises").then((m) => m.readFile(join(tlsDir, "ca.pem"))),
      cert: await import("node:fs/promises").then((m) => m.readFile(join(tlsDir, "server.pem"))),
      key: await import("node:fs/promises").then((m) => m.readFile(join(tlsDir, "server.key"))),
    },
    bindings,
  );
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", res);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = `https://127.0.0.1:${addr.port}`;

  const macCfgPath = join(root, "mac-client", "client.json");
  const winCfgPath = join(root, "win-client", "client.json");
  mkdirSync(join(root, "mac-client"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "win-client"), { recursive: true, mode: 0o700 });
  writeFileSync(
    macCfgPath,
    JSON.stringify({
      schema: 2,
      tenant_id: "tenant_t",
      account_id: "42",
      device_id: "mac",
      tls: { origin, ca_file: join(tlsDir, "ca.pem"), cert_file: join(tlsDir, "device-mac.pem"), key_file: join(tlsDir, "device-mac.key") },
      repositories: [
        { full_name: "owner/repo-a", repository_id: "101", enrollment_id: "mac_a", generation: 1, access: "write", reviewer: true },
        { full_name: "owner/repo-b", repository_id: "202", enrollment_id: "mac_b", generation: 1, access: "write", reviewer: true },
      ],
    }),
    { mode: 0o600 },
  );
  chmodSync(macCfgPath, 0o600);
  writeFileSync(
    winCfgPath,
    JSON.stringify({
      schema: 2,
      tenant_id: "tenant_t",
      account_id: "42",
      device_id: "win",
      tls: { origin, ca_file: join(tlsDir, "ca.pem"), cert_file: join(tlsDir, "device-win.pem"), key_file: join(tlsDir, "device-win.key") },
      repositories: [
        { full_name: "owner/repo-a", repository_id: "101", enrollment_id: "win_a", generation: 1, access: "write", reviewer: true },
        { full_name: "owner/repo-b", repository_id: "202", enrollment_id: "win_b", generation: 1, access: "write", reviewer: true },
      ],
    }),
    { mode: 0o600 },
  );
  chmodSync(winCfgPath, 0o600);

  try {
    // 1. Setup Mac local DB and projects
    process.env.CODEPILOT_DATA_DIR = join(root, "mac-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED = "1";
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = macCfgPath;
    const macRepoA = join(root, "mac-repo-a");
    const macRepoB = join(root, "mac-repo-b");
    initRepo(macRepoA, "https://github.com/owner/repo-a.git");
    initRepo(macRepoB, "https://github.com/owner/repo-b.git");
    const macProjA = await approveProjectRegistration((await requestProjectRegistration(macRepoA)).request_id, "read_write");
    const macProjB = await approveProjectRegistration((await requestProjectRegistration(macRepoB)).request_id, "read_write");

    // Unapproved candidate must NOT sync to central store
    const unapproved = await captureEngineeringMemory({
      project_id: macProjA.project_id,
      kind: "implementation",
      title: "Unapproved draft note",
      source_kind: "user",
      source_ref: "draft-1",
      problem: "Draft problem",
      decision: "Draft decision",
      changes: "Draft changes",
      verification: "Not approved",
      limitations: "Candidate only",
      observed_at: "2026-12-18T00:00:00Z",
    });
    assert.equal(store.changes(grants[1]!, repoA.repository_key).high_water, 0);

    // Approved Mac memory in repoA auto-syncs to central store
    const macApproved = await captureEngineeringMemory({
      project_id: macProjA.project_id,
      kind: "implementation",
      title: "Mac shared closeout alpha",
      source_kind: "user",
      source_ref: "mac-closeout-alpha",
      problem: "Mac problem alpha",
      decision: "Mac decision alpha",
      changes: "Mac changes alpha",
      verification: "Mac verified alpha",
      limitations: "Historical only",
      observed_at: "2026-12-18T01:00:00Z",
    });
    const revMac = await reviewMemory(macApproved.memory_id, "approve");
    assert.equal(revMac.shared_sync?.status, "synced");
    assert.equal(store.changes(grants[1]!, repoA.repository_key).high_water, 1);

    // 2. Setup Windows local DB and projects
    process.env.CODEPILOT_DATA_DIR = join(root, "win-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = winCfgPath;
    const winRepoA = join(root, "win-repo-a");
    const winRepoB = join(root, "win-repo-b");
    initRepo(winRepoA, "https://github.com/owner/repo-a.git");
    initRepo(winRepoB, "https://github.com/owner/repo-b.git");
    const winProjA = await approveProjectRegistration((await requestProjectRegistration(winRepoA)).request_id, "read_write");
    const winProjB = await approveProjectRegistration((await requestProjectRegistration(winRepoB)).request_id, "read_write");

    // Windows searches and gets Mac memory without copying to local memories table
    const winSearch1 = await syncSharedQueryOnRead(winProjA.project_id, "Mac closeout alpha", 5);
    assert.ok(winSearch1);
    assert.equal(winSearch1.shared_status, "available");
    assert.equal(winSearch1.memories.length, 1);
    assert.equal(winSearch1.memories[0]?.claim.title, "Mac shared closeout alpha");
    assert.equal(winSearch1.memories[0]?.usable_as_current_fact, false);
    // Unapproved Mac draft must NOT appear
    const winDraftCheck = await syncSharedQueryOnRead(winProjA.project_id, "Unapproved draft note", 5);
    assert.equal(winDraftCheck?.memories.length, 0);
    // Windows local memories table must still have 0 rows (no sync loop!)
    const winDb = openDatabase();
    try {
      assert.equal((winDb.prepare("SELECT count(*) AS c FROM memories WHERE project_id=?").get(winProjA.project_id) as { c: number }).c, 0);
    } finally {
      winDb.close();
    }

    // Repo isolation: Windows repoB must NOT see repoA memory
    const winRepoBSearch = await syncSharedQueryOnRead(winProjB.project_id, "Mac closeout alpha", 5);
    assert.equal(winRepoBSearch?.memories.length, 0);

    // 3. Windows creates & approves a memory via memory_manage (proposeMemory + reviewMemory)
    const winProposed = await proposeMemory({
      project_id: winProjA.project_id,
      category: "decision",
      title: "Windows WAL rule beta",
      body: "Always enable WAL mode for shared cache stability.",
      source_kind: "user",
      source_ref: "win-decision-beta",
      confidence: 1,
      sensitivity: "internal",
      scope: "project",
    });
    const revWin = await reviewMemory(winProposed.memory_id, "approve");
    assert.equal(revWin.shared_sync?.status, "synced");
    assert.equal(store.changes(grants[0]!, repoA.repository_key).high_water, 2);

    // Re-running search/engineering search does not duplicate central memories
    const engWin = await searchEngineeringMemory([winProjA.project_id], "Windows WAL beta", 5, true);
    assert.ok(engWin.groups[0]);
    assert.equal(store.changes(grants[0]!, repoA.repository_key).high_water, 2);

    // 4. Mac searches and finds Windows memory
    process.env.CODEPILOT_DATA_DIR = join(root, "mac-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = macCfgPath;
    const macSearch = await syncSharedQueryOnRead(macProjA.project_id, "Windows WAL beta", 5);
    assert.ok(macSearch?.memories.some((m) => m.claim.title === "Windows WAL rule beta"));
    const macLocalCheck = await queryMemories(macProjA.project_id, "Windows WAL beta", 5);
    assert.equal(macLocalCheck.memories.length, 0);

    // 5. Offline queue & cached read test: stop server, approve offline on Mac, read cached, restart server, reconnect syncs!
    await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
    const offlineProposed = await captureEngineeringMemory({
      project_id: macProjA.project_id,
      kind: "incident",
      title: "Offline queued incident gamma",
      source_kind: "user",
      source_ref: "offline-gamma",
      problem: "Offline network",
      decision: "Queue locally in outbox",
      changes: "Added outbox entry",
      verification: "Verified locally",
      limitations: "Pending central push",
      observed_at: "2026-12-18T02:00:00Z",
    });
    const revOffline = await reviewMemory(offlineProposed.memory_id, "approve");
    assert.equal(revOffline.shared_sync?.status, "offline_pending");

    const offlineRead = await syncAndSearchShared(macProjA.project_id, "Windows WAL beta", 5);
    assert.equal(offlineRead?.shared_status, "offline_cached");
    assert.equal(offlineRead?.offline, true);
    assert.ok(offlineRead?.memories.some((m) => m.claim.title === "Windows WAL rule beta"));

    // Bring server back on the SAME port to verify reconnect auto-flush!
    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(addr.port, "127.0.0.1", res);
    });
    process.env.CODEPILOT_DATA_DIR = join(root, "win-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = winCfgPath;
    // Trigger Mac flush via Mac search first
    process.env.CODEPILOT_DATA_DIR = join(root, "mac-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = macCfgPath;
    const macReconnect = await syncSharedQueryOnRead(macProjA.project_id, "Offline queued incident gamma", 5);
    assert.equal(macReconnect?.sync.status, "synced");
    assert.equal(macReconnect?.sync.flushed, 1);
    assert.ok(macReconnect?.memories.some((m) => m.claim.title === "Offline queued incident gamma"));

    // Windows automatically sees Mac's offline-approved memory once flushed!
    process.env.CODEPILOT_DATA_DIR = join(root, "win-data");
    process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = winCfgPath;
    const winAfterReconnect = await syncSharedQueryOnRead(winProjA.project_id, "Offline queued incident gamma", 5);
    assert.ok(winAfterReconnect?.memories.some((m) => m.claim.title === "Offline queued incident gamma"));
    assert.equal(unapproved.status, "candidate");
  } finally {
    closeSharedMemoryCaches();
    await new Promise<void>((res) => server.close(() => res()));
    store.close();
    if (priorData === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = priorData;
    if (priorCfg === undefined) delete process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG;
    else process.env.CODEPILOT_SHARED_MEMORY_CLIENT_CONFIG = priorCfg;
    if (priorEnabled === undefined) delete process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED;
    else process.env.CODEPILOT_SHARED_MEMORY_CLIENT_ENABLED = priorEnabled;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
