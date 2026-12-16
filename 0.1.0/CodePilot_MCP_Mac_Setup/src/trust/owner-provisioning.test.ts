import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../index.js";
import { CentralTrustManager } from "./manager.js";
import { LocalOwnerVerifier } from "./owner.js";
import {
  isUnifiedOwnerAuthorized,
  resolveOwnerAuthority,
} from "./owner-authority.js";
import {
  assertAllowedRemoteHelperPath,
  getOwnerHelperSpec,
  loadCanonicalHelperScript,
} from "./owner-helpers.js";
import {
  bindOwnerSshProfile,
  ensureOwnerHelper,
  inspectOwnerHelper,
  invokeOwnerHelper,
  setOwnerHelperRevoked,
  verifyOwnerHelper,
} from "./owner-provisioning.js";
import {
  ownerScheduleEnabled,
  ownerScheduleRequest,
} from "../workflows/schedule-owner-admin.js";

const ownerProof = () => new LocalOwnerVerifier(async () => true).verify();

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "codepilot-owner-prov-"));
  const dataDir = join(root, "data");
  const appDataDir = process.platform === "darwin"
    ? join(root, "Library", "Application Support")
    : join(root, "appdata");
  const configDir = join(appDataDir, "CodePilotMCP");
  const identityFile = join(root, "owner_ed25519");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(identityFile, "PRIVATE-KEY-FIXTURE\n", { mode: 0o600 });
  writeFileSync(
    join(configDir, "automatic-runtime-update.json"),
    JSON.stringify({
      schema: 1,
      enabled: true,
      ssh_target: "ubuntu@192.0.2.10",
      ssh_identity: identityFile,
    }),
    { mode: 0o600 },
  );
  return { root, dataDir, appDataDir, configDir, identityFile };
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  // The macOS production resolver uses homedir(), not APPDATA.
  if (process.platform === "darwin" && overrides.APPDATA) {
    overrides = { ...overrides, HOME: join(overrides.APPDATA, "..", "..") };
  }
  const previous: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeInspectStdout(opts: {
  installed: boolean;
  regular?: boolean;
  ownerMode?: string;
  sha256?: string;
  containerReady?: boolean;
}) {
  return [
    `installed=${opts.installed ? 1 : 0}`,
    `regular=${(opts.regular ?? opts.installed) ? 1 : 0}`,
    `owner_mode=${opts.ownerMode ?? (opts.installed ? "root:root:755" : "")}`,
    `sha256=${opts.sha256 ?? ""}`,
    `container_ready=${(opts.containerReady ?? true) ? 1 : 0}`,
  ].join("\n");
}

test("unified Owner authority reuses Global Full Trust and automatic-runtime-update.json for both helpers", async () => {
  const f = makeFixture();
  try {
    await withEnv(
      { CODEPILOT_DATA_DIR: f.dataDir, APPDATA: f.appDataDir },
      async () => {
        const manager = new CentralTrustManager();
        assert.equal(
          isUnifiedOwnerAuthorized("schedule-admin", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          false,
        );
        assert.equal(
          isUnifiedOwnerAuthorized("maintenance-v2", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          false,
        );
        assert.throws(
          () =>
            resolveOwnerAuthority({
              configDir: f.configDir,
              trustManager: manager,
            }),
          /TRUST_GLOBAL_FULL_TRUST_REQUIRED/,
        );

        await manager.enableFull(
          {
            global: true,
            projects: [],
            terminal: "native_commands",
            browser_origins: "*",
            desktop_apps: "*",
          },
          await ownerProof(),
        );

        assert.equal(
          isUnifiedOwnerAuthorized("maintenance-v2", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          true,
        );
        assert.equal(
          isUnifiedOwnerAuthorized("schedule-admin", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          true,
        );
        assert.equal(ownerScheduleEnabled(), true);

        const resolved = resolveOwnerAuthority({
          helperId: "schedule-admin",
          configDir: f.configDir,
          trustManager: manager,
        });
        assert.equal(resolved.ssh_target, "ubuntu@192.0.2.10");
        assert.equal(resolved.ssh_identity, f.identityFile);
        assert.equal(resolved.source, "automatic-runtime-update");

        // Persistence across fresh CentralTrustManager instance (simulating restart/reinstall/update).
        const freshManager = new CentralTrustManager();
        const freshResolved = resolveOwnerAuthority({
          helperId: "maintenance-v2",
          configDir: f.configDir,
          trustManager: freshManager,
        });
        assert.equal(freshResolved.grant_id, resolved.grant_id);

        // Emergency stop immediately blocks authority.
        manager.emergencyStop();
        assert.throws(
          () =>
            resolveOwnerAuthority({
              configDir: f.configDir,
              trustManager: manager,
            }),
          /TRUST_EMERGENCY_STOPPED/,
        );
      },
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("strict helper isolation rejects cross-domain requests and non-allowlisted paths", () => {
  const maintenanceSpec = getOwnerHelperSpec("maintenance-v2");
  const scheduleSpec = getOwnerHelperSpec("schedule-admin");

  assert.throws(
    () =>
      maintenanceSpec.validateRequest({
        method: "GET",
        path: "/api/v1/admin/schedules",
      }),
    /NATIVE_ADMIN_INVALID_REQUEST/,
  );
  assert.throws(
    () =>
      scheduleSpec.validateRequest({
        method: "GET",
        path: "/api/v2/maintenance/status",
      }),
    /AUTONOMOUS_SCHEDULE_REQUEST_INVALID/,
  );
  assert.throws(
    () => assertAllowedRemoteHelperPath("/usr/local/sbin/arbitrary-shell"),
    /OWNER_OPERATION_OUT_OF_SCOPE/,
  );
  assert.throws(() => getOwnerHelperSpec("unknown-helper"), /OWNER_HELPER_UNKNOWN/);
});

test("autonomous helper lifecycle installs missing, upgrades outdated, skips current, and fails closed if container lacks entrypoint", async () => {
  const f = makeFixture();
  try {
    await withEnv(
      { CODEPILOT_DATA_DIR: f.dataDir, APPDATA: f.appDataDir },
      async () => {
        const manager = new CentralTrustManager();
        await manager.enableFull(
          {
            global: true,
            projects: [],
            terminal: "native_commands",
            browser_origins: "*",
            desktop_apps: "*",
          },
          await ownerProof(),
        );

        const spec = getOwnerHelperSpec("schedule-admin");
        const { content, sha256 } = loadCanonicalHelperScript(spec);
        assert.equal(content.includes("\r\n"), false);
        assert.equal(
          createHash("sha256").update(content, "utf8").digest("hex"),
          sha256,
        );

        // 1. Missing helper -> install + verify
        const installCalls: Array<{ args: string[]; input?: string }> = [];
        const spawnInstall = ((_bin: string, args: string[], opts: any) => {
          installCalls.push({ args, input: opts?.input });
          const cmd = args.join(" ");
          if (cmd.includes("/bin/bash -s")) {
            return {
              status: 0,
              stdout: makeInspectStdout({ installed: false, containerReady: true }),
              stderr: "",
            };
          }
          if (cmd.includes("/bin/bash -c")) {
            assert.equal(opts.input, content);
            assert.ok(args.includes(sha256));
            assert.ok(args.includes(spec.remotePath));
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args.at(-1) === spec.remotePath) {
            return {
              status: 0,
              stdout: JSON.stringify({
                schedules: [],
                timers: [],
                recent_runs: [],
                autonomous_publish_enabled: false,
              }),
              stderr: "",
            };
          }
          throw new Error("Unexpected SSH call: " + cmd);
        }) as any;

        const installed = await ensureOwnerHelper("schedule-admin", {
          configDir: f.configDir,
          trustManager: manager,
          spawn: spawnInstall,
        });
        assert.equal(installed.action, "installed");
        assert.equal(installed.sha256, sha256);
        assert.equal(installed.verified, true);
        assert.equal(installCalls.length, 3);

        // 2. Outdated digest -> upgrade + verify
        const spawnUpgrade = ((_bin: string, args: string[]) => {
          const cmd = args.join(" ");
          if (cmd.includes("/bin/bash -s")) {
            return {
              status: 0,
              stdout: makeInspectStdout({
                installed: true,
                sha256: "0".repeat(64),
                containerReady: true,
              }),
              stderr: "",
            };
          }
          if (cmd.includes("/bin/bash -c")) {
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout: JSON.stringify({
              schedules: [],
              timers: [],
              recent_runs: [],
            }),
            stderr: "",
          };
        }) as any;

        const upgraded = await ensureOwnerHelper("schedule-admin", {
          configDir: f.configDir,
          trustManager: manager,
          spawn: spawnUpgrade,
        });
        assert.equal(upgraded.action, "upgraded");

        // 3. Matching digest -> already_current + verify (no bash -c install call)
        const currentCalls: string[] = [];
        const spawnCurrent = ((_bin: string, args: string[]) => {
          const cmd = args.join(" ");
          currentCalls.push(cmd);
          if (cmd.includes("/bin/bash -s")) {
            return {
              status: 0,
              stdout: makeInspectStdout({
                installed: true,
                sha256,
                containerReady: true,
              }),
              stderr: "",
            };
          }
          if (cmd.includes("/bin/bash -c")) {
            throw new Error("Should not reinstall when sha256 matches");
          }
          return {
            status: 0,
            stdout: JSON.stringify({
              schedules: [],
              timers: [],
              recent_runs: [],
            }),
            stderr: "",
          };
        }) as any;

        const current = await ensureOwnerHelper("schedule-admin", {
          configDir: f.configDir,
          trustManager: manager,
          spawn: spawnCurrent,
        });
        assert.equal(current.action, "already_current");
        assert.equal(currentCalls.length, 2);

        // 4. Missing container entrypoint -> fail closed
        const spawnNoContainer = (() => ({
          status: 0,
          stdout: makeInspectStdout({ installed: false, containerReady: false }),
          stderr: "",
        })) as any;
        await assert.rejects(
          ensureOwnerHelper("schedule-admin", {
            configDir: f.configDir,
            trustManager: manager,
            spawn: spawnNoContainer,
          }),
          /OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED/,
        );
      },
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("first-use invokeOwnerHelper auto-provisions missing helper and retries once, without retrying business errors", async () => {
  const f = makeFixture();
  try {
    await withEnv(
      { CODEPILOT_DATA_DIR: f.dataDir, APPDATA: f.appDataDir },
      async () => {
        const manager = new CentralTrustManager();
        await manager.enableFull(
          {
            global: true,
            projects: [],
            terminal: "native_commands",
            browser_origins: "*",
            desktop_apps: "*",
          },
          await ownerProof(),
        );

        let helperInstalled = false;
        const scheduleSpec = getOwnerHelperSpec("schedule-admin");
        const { sha256 } = loadCanonicalHelperScript(scheduleSpec);
        const spawnAuto = ((_bin: string, args: string[]) => {
          const cmd = args.join(" ");
          if (cmd.includes("/bin/bash -s")) {
            return {
              status: 0,
              stdout: makeInspectStdout({
                installed: helperInstalled,
                sha256: helperInstalled ? sha256 : "",
                containerReady: true,
              }),
              stderr: "",
            };
          }
          if (cmd.includes("/bin/bash -c")) {
            helperInstalled = true;
            return { status: 0, stdout: "", stderr: "" };
          }
          if (args.at(-1) === scheduleSpec.remotePath) {
            if (!helperInstalled) {
              return {
                status: 1,
                stdout: "",
                stderr:
                  "sudo: /usr/local/sbin/codepilot-coordinator-schedule-admin: command not found",
              };
            }
            return {
              status: 0,
              stdout: JSON.stringify({
                schedules: [{ scheduleId: "s1", revision: 1, status: "ACTIVE" }],
                timers: [],
                recent_runs: [],
              }),
              stderr: "",
            };
          }
          throw new Error("Unexpected SSH command: " + cmd);
        }) as any;

        const out = (await ownerScheduleRequest(
          { method: "GET", path: "/api/v1/admin/schedules" },
          process.env,
          spawnAuto,
        )) as { schedules: Array<{ scheduleId: string }> };
        assert.equal(out.schedules.length, 1);
        assert.equal(helperInstalled, true);

        // Business error is surfaced directly and does NOT trigger reinstall.
        const spawnBusinessErr = ((_bin: string, args: string[]) => {
          if (args.join(" ").includes("/bin/bash")) {
            throw new Error("Should not inspect/install on business error");
          }
          return {
            status: 1,
            stdout: "",
            stderr: "MAINTENANCE_SCOPE_CONFLICT\n",
          };
        }) as any;

        await assert.rejects(
          invokeOwnerHelper(
            "maintenance-v2",
            {
              method: "POST",
              path: "/api/v2/maintenance/sessions",
              key: "k1",
              body: { scope: { type: "GLOBAL", id: "GLOBAL" } },
            },
            {
              configDir: f.configDir,
              trustManager: manager,
              spawn: spawnBusinessErr,
            },
          ),
          /MAINTENANCE_SCOPE_CONFLICT/,
        );

        // SSH host key mismatch fails closed without provisioning.
        const spawnHostUnverified = (() => ({
          status: 255,
          stdout: "",
          stderr: "Host key verification failed.\r\n",
        })) as any;
        await assert.rejects(
          verifyOwnerHelper("maintenance-v2", {
            configDir: f.configDir,
            trustManager: manager,
            spawn: spawnHostUnverified,
          }),
          /OWNER_SSH_HOST_UNVERIFIED/,
        );

        // Per-helper revocation isolates schedule-admin while preserving maintenance-v2.
        setOwnerHelperRevoked("schedule-admin", true, {
          configDir: f.configDir,
          trustManager: manager,
        });
        assert.equal(
          isUnifiedOwnerAuthorized("schedule-admin", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          false,
        );
        assert.equal(
          isUnifiedOwnerAuthorized("maintenance-v2", {
            configDir: f.configDir,
            trustManager: manager,
          }),
          true,
        );

        // Restore and bind SSH profile.
        setOwnerHelperRevoked("schedule-admin", false, {
          configDir: f.configDir,
          trustManager: manager,
        });
        const newKey = join(f.root, "new_ed25519");
        writeFileSync(newKey, "NEW-KEY-FIXTURE\n", { mode: 0o600 });
        const bound = await bindOwnerSshProfile(
          { ssh_target: "ubuntu@192.0.2.20", ssh_identity: newKey },
          {
            configDir: f.configDir,
            trustManager: manager,
            spawn: (() => ({ status: 0, stdout: "", stderr: "" })) as any,
          },
        );
        assert.equal(bound.ssh_target, "ubuntu@192.0.2.20");
        const resolvedNew = resolveOwnerAuthority({
          configDir: f.configDir,
          trustManager: manager,
        });
        assert.equal(resolvedNew.source, "owner-authorization");
        assert.equal(resolvedNew.ssh_target, "ubuntu@192.0.2.20");

        // Audit trail contains metadata-only owner_ops records and no key material.
        const auditEntries = manager.audit(0, 200) as Array<{
          event: string;
          domain: string | null;
          operation: string | null;
          detail_json: string;
        }>;
        const ownerAudits = auditEntries.filter(
          (e) => e.domain === "owner_ops",
        );
        assert.ok(ownerAudits.length >= 4);
        const serializedAudit = JSON.stringify(ownerAudits);
        assert.equal(serializedAudit.includes("PRIVATE-KEY-FIXTURE"), false);
        assert.equal(serializedAudit.includes("NEW-KEY-FIXTURE"), false);
      },
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("MCP tools owner_authority_status, owner_helper_manage, and vps_maintenance_admin enforce authority and expose 4-flag annotations", async () => {
  const f = makeFixture();
  try {
    await withEnv(
      { CODEPILOT_DATA_DIR: f.dataDir, APPDATA: f.appDataDir },
      async () => {
        const server = createServer();
        const client = new Client({
          name: "owner-tools-test",
          version: "1.0.0",
        });
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        await client.connect(clientTransport);

        try {
          const { tools } = await client.listTools();
          for (const name of [
            "owner_authority_status",
            "owner_helper_manage",
            "vps_maintenance_admin",
          ]) {
            const tool = tools.find((t) => t.name === name);
            assert.ok(tool, `missing tool ${name}`);
            for (const flag of [
              "readOnlyHint",
              "destructiveHint",
              "idempotentHint",
              "openWorldHint",
            ] as const) {
              assert.equal(typeof tool.annotations?.[flag], "boolean");
            }
          }

          // Restricted mode reports inactive authority without failing status read.
          const restrictedStatus = await client.callTool({
            name: "owner_authority_status",
            arguments: {},
          });
          assert.notEqual(restrictedStatus.isError, true);
          const rBody = restrictedStatus.structuredContent as {
            trust: { global_full_trust: boolean };
            helpers: Record<string, { locally_authorized: boolean }>;
          };
          assert.equal(rBody.trust.global_full_trust, false);
          assert.equal(rBody.helpers["maintenance-v2"]?.locally_authorized, false);

          // Restricted mode rejects vps_maintenance_admin fail-closed.
          const deniedMaint = await client.callTool({
            name: "vps_maintenance_admin",
            arguments: { action: "status" },
          });
          assert.equal(deniedMaint.isError, true);
          assert.equal(
            (deniedMaint.structuredContent as { error: { code: string } }).error
              .code,
            "TRUST_GLOBAL_FULL_TRUST_REQUIRED",
          );

          // Enable Global Full Trust -> owner_authority_status and revoke/restore work via Chat tools.
          const manager = new CentralTrustManager();
          await manager.enableFull(
            {
              global: true,
              projects: [],
              terminal: "native_commands",
              browser_origins: "*",
              desktop_apps: "*",
            },
            await ownerProof(),
          );

          const activeStatus = await client.callTool({
            name: "owner_authority_status",
            arguments: {},
          });
          assert.notEqual(activeStatus.isError, true);
          const aBody = activeStatus.structuredContent as {
            trust: { global_full_trust: boolean };
            ssh_profile: { configured: boolean; ssh_target: string };
            helpers: Record<string, { locally_authorized: boolean }>;
          };
          assert.equal(aBody.trust.global_full_trust, true);
          assert.equal(aBody.ssh_profile.configured, true);
          assert.equal(aBody.ssh_profile.ssh_target, "ubuntu@192.0.2.10");
          assert.equal(aBody.helpers["maintenance-v2"]?.locally_authorized, true);
          assert.equal(aBody.helpers["schedule-admin"]?.locally_authorized, true);

          const revoked = await client.callTool({
            name: "owner_helper_manage",
            arguments: { action: "revoke_helper", helper: "maintenance-v2" },
          });
          assert.notEqual(revoked.isError, true);
          const blockedMaint = await client.callTool({
            name: "vps_maintenance_admin",
            arguments: { action: "status" },
          });
          assert.equal(blockedMaint.isError, true);
          assert.equal(
            (blockedMaint.structuredContent as { error: { code: string } }).error
              .code,
            "OWNER_HELPER_REVOKED",
          );

          const restored = await client.callTool({
            name: "owner_helper_manage",
            arguments: { action: "restore_helper", helper: "maintenance-v2" },
          });
          assert.notEqual(restored.isError, true);

          // Invalid request arguments fail closed before SSH.
          const invalidMaint = await client.callTool({
            name: "vps_maintenance_admin",
            arguments: { action: "begin_session" },
          });
          assert.equal(invalidMaint.isError, true);
          assert.equal(
            (invalidMaint.structuredContent as { error: { code: string } }).error
              .code,
            "NATIVE_ADMIN_INVALID_REQUEST",
          );

          // Verify owner_authorization.json contains no secret values.
          const savedPolicy = readFileSync(
            join(f.configDir, "owner-authorization.json"),
            "utf8",
          );
          assert.equal(savedPolicy.includes("PRIVATE-KEY-FIXTURE"), false);
        } finally {
          await client.close();
          await server.close();
        }
      },
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
