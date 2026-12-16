import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "./index.js";
import { createMuseGateway } from "./muse/gateway.js";
import { approveProjectRegistration, requestProjectRegistration } from "./workspace/registry.js";

function assertCompleteMetadata(
  tool: {
    name: string;
    title?: string | undefined;
    description?: string | undefined;
    inputSchema?: unknown;
    annotations?: Record<string, unknown> | undefined;
  },
  requireTitle = true,
) {
  if (requireTitle) {
    assert.equal(typeof tool.title, "string", `${tool.name} missing title`);
    assert.ok((tool.title ?? "").trim().length > 0, `${tool.name} empty title`);
  }
  assert.equal(typeof tool.description, "string", `${tool.name} missing description`);
  assert.ok((tool.description ?? "").trim().length > 0, `${tool.name} empty description`);
  assert.ok(tool.inputSchema && typeof tool.inputSchema === "object", `${tool.name} missing inputSchema`);
  assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} missing annotations`);
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    assert.equal(
      typeof tool.annotations[key],
      "boolean",
      `${tool.name} missing boolean annotation ${key}`,
    );
  }
}

test("all registered codepilot-mcp tools have complete titles, descriptions, schemas, and 4-flag annotations", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-tool-contract-"));
  const prevDataDir = process.env.CODEPILOT_DATA_DIR;
  const prevNativeGit = process.env.CODEPILOT_GIT_NATIVE_MODE;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  process.env.CODEPILOT_GIT_NATIVE_MODE = "enabled";

  const server = createServer();
  const client = new Client({ name: "tool-contract-audit", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 126, `expected >= 126 tools, got ${tools.length}`);
    for (const tool of tools) {
      assertCompleteMetadata(tool, true);
    }

    const byName = new Map(tools.map((t) => [t.name, t]));
    assert.deepEqual(byName.get("git_inspect")?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(byName.get("trust_status")?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(byName.get("vps_coordinator_status")?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("vps_connect")?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("git_manage")?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("computer_shell")?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    assert.deepEqual(byName.get("trust_manage")?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(byName.get("git_native")?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  } finally {
    await client.close();
    await server.close();
    if (prevDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = prevDataDir;
    if (prevNativeGit === undefined) delete process.env.CODEPILOT_GIT_NATIVE_MODE;
    else process.env.CODEPILOT_GIT_NATIVE_MODE = prevNativeGit;
    await rm(scratch, { recursive: true, force: true });
  }
});

test("trust_status and expanded git_inspect execute read-only and emit attributed errors", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-contract-exec-"));
  const repo = join(scratch, "repo");
  const prevDataDir = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");

  await mkdtemp(join(scratch, "dummy-"));
  execFileSync("git", ["init", "--quiet", repo], { windowsHide: true });
  execFileSync("git", ["-C", repo, "config", "user.name", "CodePilot Test"], { windowsHide: true });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"], { windowsHide: true });
  await writeFile(join(repo, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "README.md"], { windowsHide: true });
  execFileSync("git", ["-C", repo, "commit", "--quiet", "-m", "feat: 初始化測試專案"], { windowsHide: true });

  const req = await requestProjectRegistration(repo);
  const project = await approveProjectRegistration(req.request_id, "read_only");

  const server = createServer();
  const client = new Client({ name: "tool-contract-exec", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const trustRes = await client.callTool({ name: "trust_status", arguments: { action: "status" } });
    assert.equal(trustRes.isError, undefined);
    assert.equal((trustRes.structuredContent as { ok: boolean }).ok, true);

    const auditRes = await client.callTool({ name: "trust_status", arguments: { action: "audit", limit: 5 } });
    assert.equal(auditRes.isError, undefined);
    assert.equal((auditRes.structuredContent as { ok: boolean }).ok, true);

    for (const action of ["status", "branches", "tags", "remotes", "log", "show", "commit_files"] as const) {
      const res = await client.callTool({
        name: "git_inspect",
        arguments: { project_id: project.project_id, action },
      });
      assert.equal(res.isError, undefined, `git_inspect ${action} failed: ${JSON.stringify(res)}`);
      assert.equal((res.structuredContent as { ok: boolean }).ok, true);
    }

    const fileShowRes = await client.callTool({
      name: "git_inspect",
      arguments: { project_id: project.project_id, action: "file_show", path: "README.md" },
    });
    assert.equal(fileShowRes.isError, undefined);
    assert.equal((fileShowRes.structuredContent as { ok: boolean }).ok, true);

    const rejectedGit = await client.callTool({
      name: "git_inspect",
      arguments: { action: "status", repository_path: "relative/path" },
    });
    assert.equal(rejectedGit.isError, true);
    const gitErr = (rejectedGit.structuredContent as { error: Record<string, unknown> }).error;
    assert.equal(gitErr.code, "GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED");
    assert.equal(gitErr.source, "codepilot_policy");
    assert.equal(gitErr.source_label, "CodePilot Policy");
    assert.equal(gitErr.server_received, true);

    const rejectedVps = await client.callTool({
      name: "vps_coordinator_status",
      arguments: { project_id: project.project_id, host: "vps.example.test" },
    });
    assert.equal(rejectedVps.isError, true);
    const vpsErr = (rejectedVps.structuredContent as { error: Record<string, unknown> }).error;
    assert.equal(vpsErr.code, "TRUST_NATIVE_TERMINAL_REQUIRED");
    assert.equal(vpsErr.source, "codepilot_policy");
    assert.equal(vpsErr.server_received, true);
  } finally {
    await client.close();
    await server.close();
    if (prevDataDir === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = prevDataDir;
    await rm(scratch, { recursive: true, force: true });
  }
});

test("all registered Muse Gateway tools expose titles and complete 4-flag annotations", async () => {
  const clientSecret = "muse-contract-test-client-secret-32chars";
  const clientKeySha256 = createHash("sha256").update(clientSecret).digest("hex");
  const base = {
    coordinatorBase: "http://127.0.0.1:18092/",
    workerId: "muse-local-mac-contract-test",
    workerCredential: "worker-credential-placeholder-32-chars",
    clientKeySha256,
    allowedHost: "muse.test",
    skillRoot: resolve("."),
    enableLeaseWrites: true,
    enablePipelineTools: true,
    enableExecution: true,
    enableCompletion: true,
  };
  for (const profile of [
    { ...base, enableNativeValidation: true, enablePublication: true },
    { ...base, localRuntime: true },
  ]) {
    const gateway = createMuseGateway(profile);
    await new Promise<void>((resolveListen) => gateway.listen(0, "127.0.0.1", () => resolveListen()));
    try {
      const port = (gateway.address() as AddressInfo).port;
      const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const res = await new Promise<{ status: number; body: any }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          `http://127.0.0.1:${port}/mcp`,
          {
            method: "POST",
            headers: {
              host: "muse.test",
              authorization: `Bearer ${clientSecret}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-11-25",
              "content-length": Buffer.byteLength(payload),
            },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            incoming.on("end", () => {
              try {
                resolveReq({
                  status: incoming.statusCode ?? 0,
                  body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                });
              } catch (err) {
                rejectReq(err);
              }
            });
            incoming.on("error", rejectReq);
          },
        );
        req.on("error", rejectReq);
        req.end(payload);
      });
      assert.equal(res.status, 200);
      const tools = (
        res.body as {
          result: {
            tools: Array<{
              name: string;
              title?: string;
              description?: string;
              inputSchema?: unknown;
              annotations?: Record<string, unknown>;
            }>;
          };
        }
      ).result.tools;
      assert.ok(tools.length >= 25, `expected >= 25 muse tools, got ${tools.length}`);
      for (const tool of tools) {
        assertCompleteMetadata(tool, true);
      }
    } finally {
      gateway.closeAllConnections();
      await new Promise<void>((resolveClose) => gateway.close(() => resolveClose()));
    }
  }
});

test("windows-upstream defines complete metadata and 4-flag annotations for all 14 desktop tools", async () => {
  const source = await readFile(resolve("src/mcp-adapters/windows-upstream.ts"), "utf8");
  const names = [...source.matchAll(/register\("([a-z_]+)",\s*\{\s*title:/g)].map((m) => m[1]);
  assert.equal(names.length, 14);
  for (const flag of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
    assert.ok(source.includes(flag), `windows-upstream missing ${flag}`);
  }
});
