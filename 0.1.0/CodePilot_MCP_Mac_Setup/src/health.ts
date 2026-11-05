import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { listApprovedProjects } from "./workspace/registry.js";
import { getDatabasePath } from "./memory/tasks.js";

function probe(command: string, args: string[]): { available: boolean; version?: string } {
  try {
    const version = execFileSync(command, args, { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { available: true, version: version.slice(0, 160) };
  } catch {
    return { available: false };
  }
}

export async function getHealth() {
  const git = probe("git", ["--version"]);
  const runtimes = process.env.CODEPILOT_CONTAINER_RUNTIME ? [process.env.CODEPILOT_CONTAINER_RUNTIME] : ["docker", "podman"];
  const runtimeCandidates = runtimes.filter((runtime): runtime is "docker" | "podman" => runtime === "docker" || runtime === "podman");
  const runtimeChecks = runtimeCandidates.map((runtime) => {
    const cli = probe(runtime, ["--version"]);
    const daemon = cli.available
      ? probe(runtime, runtime === "docker" ? ["info", "--format", "{{.ServerVersion}}"] : ["info", "--format", "json"])
      : { available: false };
    return { runtime, cli, daemon };
  });
  const runtimeCheck = runtimeChecks.find((item) => item.daemon.available) ?? runtimeChecks[0];
  const image = process.env.CODEPILOT_SANDBOX_IMAGE ?? "";
  const imagePinned = /^[-\w./:]+@sha256:[a-f0-9]{64}$/i.test(image);
  const path = getDatabasePath();
  let sqlite: { available: boolean; integrity: string };
  if (!existsSync(path)) {
    sqlite = { available: true, integrity: "not_initialized" };
  } else {
    try {
      const db = new Database(path, { readonly: true });
      const result = db.pragma("quick_check") as Array<{ quick_check: string }>;
      sqlite = { available: true, integrity: result[0]?.quick_check ?? "unknown" };
      db.close();
    } catch {
      sqlite = { available: false, integrity: "corrupt_or_unreadable" };
    }
  }
  const projects = await listApprovedProjects();
  return {
    runtime: { node: process.version, supported: Number(process.versions.node.split(".")[0]) >= 22 },
    mcp: { transport: "stdio", sdk: "@modelcontextprotocol/server@2.4.0" },
    git,
    sqlite,
    runner: {
      selected_runtime: runtimeCheck?.runtime ?? null,
      runtime_cli: runtimeCheck?.cli ?? { available: false },
      runtime_service: runtimeCheck?.daemon ?? { available: false },
      supported_runtimes: runtimeChecks.map((item) => ({ runtime: item.runtime, cli: item.cli.available, service: item.daemon.available })),
      image_digest_configured: imagePinned,
      ready: Boolean(runtimeCheck?.daemon.available && imagePinned),
      remediation: runtimeCheck?.daemon.available && imagePinned ? null : "Install/start Docker or Podman, set CODEPILOT_CONTAINER_RUNTIME when needed, and configure a digest-pinned CODEPILOT_SANDBOX_IMAGE containing the requested toolchain.",
    },
    adapters: {
      serena: process.env.CODEPILOT_SERENA_COMMAND ? "configured_not_probed" : "not_configured",
      codegraph: process.env.CODEPILOT_GRAPH_COMMAND ? "configured_not_probed" : "not_configured",
      jetbrains: process.env.CODEPILOT_JETBRAINS_URL ? "configured_not_probed" : "not_configured",
      postman: process.env.CODEPILOT_POSTMAN_COMMAND ? "configured_not_probed" : "not_configured",
    },
    workspace: { approved_project_count: projects.length },
  };
}
