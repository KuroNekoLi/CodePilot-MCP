import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  CentralTrustManager,
  centralTrust,
  currentTrustSignal,
} from "./manager.js";
import { LocalOwnerVerifier } from "./owner.js";
import {
  requestProjectRegistration,
  approveProjectRegistration,
  getApprovedProject,
  requireProjectWriteAccess,
  requireProjectTrustedMode,
  setProjectTrustedMode,
} from "../workspace/registry.js";
import { trustDatabase } from "./store.js";
import type { FullTrustScope } from "./schema.js";
async function fixture(
  run: (
    manager: CentralTrustManager,
    project: Awaited<ReturnType<typeof approveProjectRegistration>>,
    dir: string,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "codepilot-trust-")),
    old = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(dir, "data");
  try {
    await mkdir(join(dir, "project"));
    const p = await approveProjectRegistration(
      (await requestProjectRegistration(join(dir, "project"))).request_id,
      "read_only",
    );
    await run(new CentralTrustManager(), p, dir);
  } finally {
    if (old === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = old;
    await rm(dir, { recursive: true, force: true });
  }
}
const scope = (p: any): FullTrustScope => ({
  projects: [
    {
      project_id: p.project_id,
      canonical_root: p.canonical_root,
      approval_id: p.approval_id,
    },
  ],
  postman_accounts: ["123"],
  oracle_connections: [],
  adapters: [{ id: "fixture", digest: "a".repeat(64) }],
  terminal: "native_commands",
  browser_origins: "*",
  desktop_apps: "*",
});
// Owner presence is simulated ONLY for disposable test state. Production local UI
// uses the native verifier and exposes no MCP enable/full-trust action.
const owner = () => new LocalOwnerVerifier(async () => true).verify();
test("Full Trust has precedence over legacy read-only/trusted=false and is shared across domains/processes", () =>
  fixture(async (m, p, dir) => {
    await assert.rejects(
      requireProjectWriteAccess(p.project_id),
      /PROJECT_READ_ONLY/,
    );
    await m.enableFull(scope(p), await owner());
    assert.equal(
      (await requireProjectWriteAccess(p.project_id)).access_mode,
      "read_write",
    );
    assert.equal(
      (await requireProjectTrustedMode(p.project_id)).trusted_mode,
      true,
    );
    for (const domain of [
      "workspace",
      "postman",
      "git",
      "terminal",
      "computer_use",
      "adapter",
      "ide",
      "memory",
    ] as const) {
      const d = m.decision({
        project: p,
        domain,
        operation: "fixture_write",
        effect: "write",
        ...(domain === "postman" ? { account_id: "123" } : {}),
        ...(domain === "adapter"
          ? { adapter: { id: "fixture", digest: "a".repeat(64) } }
          : {}),
      });
      assert.equal(d.mode, "full");
      assert.equal(d.decision, "allow");
    }
    const next = new CentralTrustManager();
    assert.equal(next.query().grant?.id, m.query().grant?.id);
    const script = `import {centralTrust} from ${JSON.stringify(new URL("./manager.js", import.meta.url).href)};import {requireProjectTrustedMode} from ${JSON.stringify(new URL("../workspace/registry.js", import.meta.url).href)};const p=await requireProjectTrustedMode(${JSON.stringify(p.project_id)});console.log(JSON.stringify({grant:centralTrust.query().grant?.id,access:p.access_mode}));`;
    const actual = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, CODEPILOT_DATA_DIR: join(dir, "data") },
        encoding: "utf8",
      }),
    );
    assert.equal(actual.grant, m.query().grant?.id);
    assert.equal(actual.access, "read_write");
    assert.ok(m.audit().length >= 8);
  }));
test("device/user/account/adapter/root changes never inherit Full Trust", () =>
  fixture(async (m, p) => {
    await m.enableFull(scope(p), await owner());
    const identity = m.state().identity;
    const otherDevice = new CentralTrustManager(() => ({
      ...identity,
      device: "b".repeat(64),
    }));
    assert.equal(otherDevice.query().active, false);
    assert.throws(
      () =>
        otherDevice.decision({
          project: p,
          domain: "git",
          operation: "write",
          effect: "write",
        }),
      /TRUST_DEVICE_USER_MISMATCH/,
    );
    const otherUser = new CentralTrustManager(() => ({
      ...identity,
      user: "c".repeat(64),
    }));
    assert.throws(
      () => otherUser.assertRunning(),
      /TRUST_DEVICE_USER_MISMATCH/,
    );
    assert.throws(
      () =>
        m.decision({
          project: p,
          domain: "postman",
          operation: "write",
          effect: "write",
          account_id: "456",
        }),
      /TRUST_SERVICE_ACCOUNT_NOT_GRANTED/,
    );
    assert.throws(
      () =>
        m.decision({
          project: p,
          domain: "postman",
          operation: "write",
          effect: "write",
        }),
      /TRUST_SERVICE_ACCOUNT_NOT_GRANTED/,
    );
    assert.throws(
      () =>
        m.decision({
          project: p,
          domain: "adapter",
          operation: "write",
          effect: "write",
          adapter: { id: "fixture", digest: "b".repeat(64) },
        }),
      /TRUST_ADAPTER_CONNECTION_CHANGED/,
    );
    assert.throws(
      () => m.effectiveWorkspace({ ...p, approval_id: "different" }),
      /TRUST_SCOPE_DENIED/,
    );
  }));
test("grant requires an owner proof, revoke clears Full Trust and no legacy routine flag revives", () =>
  fixture(async (m, p) => {
    await assert.rejects(
      m.enableFull(scope(p), { kind: "native_local_owner" }),
      /TRUST_LOCAL_OWNER_REQUIRED/,
    );
    const proof = await owner();
    await m.enableFull(scope(p), proof);
    await assert.rejects(
      m.enableFull(scope(p), proof),
      /TRUST_LOCAL_OWNER_REQUIRED/,
    );
    m.revoke();
    assert.equal(m.query().mode, "restricted");
    await assert.rejects(
      requireProjectTrustedMode(p.project_id),
      /PROJECT_READ_ONLY|TRUSTED_WORKSPACE/,
    );
  }));
test("Emergency Stop persists and aborts an active operation across manager instances", () =>
  fixture(async (m, p) => {
    await m.enableFull(scope(p), await owner());
    const started = Date.now();
    const operation = m.instrument(
      "fixture_long_operation",
      () =>
        new Promise((resolve) => {
          currentTrustSignal()!.addEventListener(
            "abort",
            () => resolve("late result"),
            { once: true },
          );
        }),
      p.project_id,
    );
    setTimeout(() => new CentralTrustManager().emergencyStop(), 20);
    // Keep the isolated test event loop alive while the production unref poll observes revocation.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await assert.rejects(Promise.race([operation,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error("FIXTURE_REVOCATION_TIMEOUT")),2000);})]),/TRUST_EMERGENCY_STOPPED|TRUST_AUTHORIZATION_CHANGED/);
    } finally { if(deadline)clearTimeout(deadline); }
    assert.ok(Date.now() - started < 1000);
    assert.equal(new CentralTrustManager().query().emergency_stopped, true);
    assert.throws(() => m.assertRunning(), /TRUST_EMERGENCY_STOPPED/);
    await assert.rejects(
      m.instrument(
        "fixture_denied_after_stop",
        async () => "must not run",
        p.project_id,
      ),
      /TRUST_EMERGENCY_STOPPED/,
    );
    assert.ok(
      (m.audit() as Array<{ event: string; operation: string }>).some(
        (row) =>
          row.event === "tool_denied" &&
          row.operation === "fixture_denied_after_stop",
      ),
    );
    m.restricted(await owner());
    assert.equal(m.query().emergency_stopped, false);
  }));

test("malformed and inconsistent stored authority fails closed", () =>
  fixture(async (m, p) => {
    await m.enableFull(scope(p), await owner());
    for (const data of [
      "{bad",
      JSON.stringify({ ...m.state(), mode: "restricted" }),
    ]) {
      const db = trustDatabase();
      db.prepare(
        "UPDATE central_trust_state SET data_json=? WHERE singleton=1",
      ).run(data);
      db.close();
      assert.throws(() => m.assertRunning(), /TRUST_STATE_INVALID/);
      assert.throws(() => m.revoke(), /TRUST_STATE_INVALID/);
    }
  }));
