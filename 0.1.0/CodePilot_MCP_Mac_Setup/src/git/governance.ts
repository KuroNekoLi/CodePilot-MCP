import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, readFile, realpath, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, isAbsolute, dirname } from "node:path";
import { tmpdir } from "node:os";
import { getDataDirectory } from "../storage.js";
import { currentTrustSignal } from "../trust/manager.js";
import { runOwnedProcess } from "../trust/process.js";

type Policy = {
  version: 1; project_id: string; root: string;
  python: string; dart: string; runner: string; runner_sha256: string;
  package_config: string; package_sha256: string;
  graph?: { node: string; cli: string; cli_sha256: string };
};
type Receipt = {
  status: "PASS" | "PASS_WITH_WARNINGS" | "SKIPPED_NO_DART_CHANGE";
  head: string; tree: string; scanner_commit: string;
  changed_files: string[]; blockers: unknown[]; warnings: unknown[];
  before_source_sha256?: string; after_source_sha256?: string;
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const absolute = (v: unknown): v is string => typeof v === "string" && isAbsolute(v);
const env = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
  HOME: process.env.HOME ?? "",
  TMPDIR: tmpdir(),
  GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
  PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1",
  GITNEXUS_DISABLE_TELEMETRY: "1", GITNEXUS_LBUG_EXTENSION_INSTALL: "load-only",
};
async function privateFile(path: string, limit: number) {
  const st = await lstat(path);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 ||
      st.size > limit || (st.mode & 0o077) !== 0 ||
      (process.getuid !== undefined && st.uid !== process.getuid()) ||
      await realpath(path) !== path) throw Error("GIT_GOVERNANCE_POLICY_INVALID");
  const b = await readFile(path);
  if (b.length > limit) throw Error("GIT_GOVERNANCE_POLICY_INVALID");
  return b;
}
/** Only owner-private configuration activates this policy; never repository config. */
export async function governancePolicy(project: string, root: string): Promise<Policy | null> {
  if (!/^p_[a-f0-9]{32}$/.test(project)) return null;
  const file = join(getDataDirectory(), "architecture-governance-" + project + ".json");
  let raw: Buffer;
  try { raw = await privateFile(file, 16384); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  let p: Policy;
  try { p = JSON.parse(raw.toString("utf8")) as Policy; }
  catch { throw Error("GIT_GOVERNANCE_POLICY_INVALID"); }
  if (!p || p.version !== 1 || typeof p.project_id !== "string") throw Error("GIT_GOVERNANCE_POLICY_INVALID");
  if (p.project_id !== project) throw Error("GIT_GOVERNANCE_SCOPE_MISMATCH");
  if (p.root !== root) throw Error("GIT_GOVERNANCE_SCOPE_MISMATCH");
  if (![p.python, p.dart, p.runner, p.package_config].every(absolute) ||
      !hex(p.runner_sha256) || !hex(p.package_sha256) ||
      dirname(p.runner) !== getDataDirectory() ||
      !p.runner.endsWith("/architecture-commit-gate.py") ||
      p.package_config !== join(root, ".dart_tool", "package_config.json"))
    throw Error("GIT_GOVERNANCE_POLICY_INVALID");
  return p;
}
function invoke(command: string, args: string[], cwd: string, timeout: number) {
  currentTrustSignal()?.throwIfAborted();
  const r = spawnSync(command, args, { cwd, env, timeout, encoding: "utf8",
    maxBuffer: 1024 * 1024, shell: false, windowsHide: true });
  currentTrustSignal()?.throwIfAborted();
  if (r.error || r.signal || r.status === null) throw Error("GIT_GOVERNANCE_EXECUTION_BLOCKED");
  let json: any;
  try { json = JSON.parse(r.stdout); }
  catch { throw Error("GIT_GOVERNANCE_RESPONSE_INVALID"); }
  return { code: r.status, json };
}
/** Validate the exact immutable tree passed to commit-tree. No agent receipt accepted. */
export async function verifyCommitGovernance(project: string | null, root: string, head: string, tree: string): Promise<Receipt | null> {
  if (!project) return null;
  const p = await governancePolicy(project, root);
  if (!p) return null;
  if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(tree))
    throw Error("GIT_GOVERNANCE_REVISION_INVALID");
  const runner = await privateFile(p.runner, 128 * 1024);
  if (sha(runner) !== p.runner_sha256) throw Error("GIT_GOVERNANCE_RUNNER_CHANGED");
  const scratch = await mkdtemp(join(tmpdir(), "codepilot-architecture-"));
  try {
    const script = join(scratch, "gate.py");
    await writeFile(script, runner, { mode: 0o600, flag: "wx" });
    const { code, json } = invoke(p.python, ["-I", "-B", script, "--repo", root,
      "--head", head, "--tree", tree, "--dart", p.dart,
      "--package-config", p.package_config, "--package-sha256", p.package_sha256], root, 100000);
    if (code === 1 && json.status === "FAIL") throw Error("GIT_GOVERNANCE_ARCHITECTURE_REGRESSION");
    if (code !== 0) throw Error("GIT_GOVERNANCE_EXECUTION_BLOCKED");
    if (!["PASS", "PASS_WITH_WARNINGS", "SKIPPED_NO_DART_CHANGE"].includes(json.status) ||
        json.policy_version !== 1 || json.head !== head || json.tree !== tree ||
        !Array.isArray(json.blockers) || json.blockers.length !== 0 ||
        !Array.isArray(json.warnings) || !Array.isArray(json.changed_files) ||
        typeof json.scanner_commit !== "string" ||
        (json.status === "SKIPPED_NO_DART_CHANGE" && json.changed_files.length !== 0) ||
        (json.status !== "SKIPPED_NO_DART_CHANGE" &&
         (!hex(json.before_source_sha256) || !hex(json.after_source_sha256))))
      throw Error("GIT_GOVERNANCE_RESPONSE_INVALID");
    return json as Receipt;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
async function invokeGraph(command: string, args: string[], cwd: string) {
  const signal = currentTrustSignal();
  const r = await runOwnedProcess(command, args, { cwd, env,
    ...(signal ? {signal} : {}), timeout: 10000, maxBytes: 1024 * 1024 });
  let json: any;
  try { json = JSON.parse(r.stdout); }
  catch { throw Error("GRAPH_RESPONSE_INVALID"); }
  return {code: r.exit_code, json};
}
const CANARY_FILE = "lib/features/player/services/player_session_resources.dart";
const CALLER_FILE = "lib/features/player/player_view_model.dart";
/** A bounded semantic smoke probe, not whole-graph or runtime attestation. */
export async function probeGovernanceGraph(project: string, root: string, head: string | null) {
  try {
    const p = await governancePolicy(project, root);
    if (!p?.graph) return null;
    const g = p.graph;
    if (!absolute(g.node) || !absolute(g.cli) || !hex(g.cli_sha256) ||
        await realpath(g.cli) !== g.cli || sha(await readFile(g.cli)) !== g.cli_sha256)
      throw Error("GRAPH_RUNTIME_CHANGED");
    const callers = await readFile(join(root, CALLER_FILE), "utf8");
    const callee = await readFile(join(root, CANARY_FILE), "utf8");
    if (!/Future<void> savePosition\(/.test(callee) ||
        (callers.match(/_resources\.savePosition\(/g) ?? []).length < 2 ||
        !callers.includes("suspendForOriginalContext(") || !callers.includes("_runAudioCommand("))
      return { state: "unconfirmed", reason: "GRAPH_CANARY_SOURCE_CHANGED" };
    const status = await invokeGraph(g.node, [g.cli, "status", "--json"], root);
    const s = status.json;
    if (status.code !== 0 || s.repository !== root || s.status !== "up-to-date" ||
        s.current?.commit !== head || s.index?.commit !== head || s.index?.runnerIdentityStatus !== "current")
      return { state: "unconfirmed", reason: "GRAPH_INDEX_NOT_CURRENT" };
    const context = await invokeGraph(g.node, [g.cli, "context", "savePosition", "-f", CANARY_FILE, "-r", root], root);
    const c = context.json;
    const incoming = Array.isArray(c.incoming?.calls) ? c.incoming.calls : [];
    if (context.code !== 0 || c.status !== "found" || c.symbol?.filePath !== CANARY_FILE ||
        c.symbol?.name !== "savePosition" || c.symbol?.kind !== "Method" ||
        !["_runAudioCommand", "suspendForOriginalContext"].every(name =>
          incoming.some((x: any) => x.name === name && x.filePath === CALLER_FILE)))
      return { state: "unconfirmed", reason: "GRAPH_CANARY_RELATION_MISSING" };
    const impact = await invokeGraph(g.node, [g.cli, "impact", "savePosition", "-f", CANARY_FILE,
      "-r", root, "--include-tests", "--summary-only"], root);
    const i = impact.json;
    if (impact.code !== 0 || i.target?.type !== "Method" || i.target?.name !== "savePosition" ||
        i.target?.filePath !== CANARY_FILE || i.risk === "UNKNOWN" ||
        !Number.isInteger(i.impactedCount) || i.impactedCount < 2)
      return { state: "unconfirmed", reason: "GRAPH_CANARY_IMPACT_INVALID" };
    const final = await invokeGraph(g.node, [g.cli, "status", "--json"], root);
    if (final.code !== 0 || final.json.status !== "up-to-date" ||
        final.json.current?.commit !== head || final.json.index?.commit !== head)
      return { state: "unconfirmed", reason: "GRAPH_INDEX_CHANGED" };
    return { state: "canary_pass", reason: "GRAPH_KNOWN_CALLERS_VERIFIED", impacted_count: i.impactedCount,
      scope: "single symbol smoke probe; source verification still required" };
  } catch (e) {
    currentTrustSignal()?.throwIfAborted();
    return { state: "unconfirmed", reason: "GRAPH_PROBE_UNAVAILABLE" };
  }
}
