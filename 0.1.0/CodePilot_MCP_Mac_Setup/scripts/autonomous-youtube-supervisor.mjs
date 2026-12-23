// Stable owner-installed Windows Autonomous YouTube Worker supervisor. No credential access, no development checkout.
import { spawnSync, fork } from "node:child_process";
import { readFileSync, lstatSync, realpathSync, writeFileSync, renameSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const SHA = /^[a-f0-9]{40}$/;
const APP = "0.1.0/CodePilot_MCP_Mac_Setup";
const ENTRY = "scripts/autonomous-youtube-worker.mjs";

function read(path) {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || s.size > 16384) {
    throw Error("AUTO_YT_SUPERVISOR_CONFIG_INVALID");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

export function selectApproved({ dir, home, git }) {
  const a = read(join(dir, "approved-windows-release.json"));
  const p = read(join(dir, "runtime-auto-pin.json"));
  const policy = read(join(dir, "autonomous-youtube-supervisor.json"));
  if (policy.schema !== 1 || policy.enabled !== true) {
    throw Error("AUTO_YT_SUPERVISOR_DISABLED");
  }
  if (
    p.schema !== 1 ||
    !SHA.test(a.commit ?? "") ||
    a.release !== a.commit.slice(0, 7) ||
    p.commit !== a.commit ||
    p.release !== a.release
  ) {
    throw Error("AUTO_YT_SUPERVISOR_PIN_MISMATCH");
  }
  const root = join(home, "Documents", "CodePilot-Releases", a.release, APP);
  const entry = join(root, ENTRY);
  const st = lstatSync(entry);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    realpathSync(entry) !== join(realpathSync(root), ENTRY) ||
    realpathSync(root) !== resolve(root)
  ) {
    throw Error("AUTO_YT_SUPERVISOR_ENTRY_INVALID");
  }
  if (
    realpathSync(git(root, ["rev-parse", "--show-toplevel"])) !== realpathSync(dirname(dirname(root))) ||
    git(root, ["rev-parse", "HEAD"]) !== a.commit ||
    git(root, ["status", "--porcelain", "--untracked-files=no"])
  ) {
    throw Error("AUTO_YT_SUPERVISOR_RELEASE_UNVERIFIED");
  }
  if (
    git(root, ["ls-files", "--error-unmatch", ENTRY]) !== ENTRY ||
    git(root, ["hash-object", "--path=" + APP + "/" + ENTRY, ENTRY]) !== git(root, ["rev-parse", "HEAD:" + APP + "/" + ENTRY])
  ) {
    throw Error("AUTO_YT_SUPERVISOR_ENTRY_CHANGED");
  }
  if (!readFileSync(entry, "utf8").includes("--supervised")) {
    throw Error("AUTO_YT_SUPERVISOR_RELEASE_UNSUPPORTED");
  }
  return { root, entry, revision: a.commit };
}

function nativeGit(root, args) {
  const r = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });
  if (r.status !== 0) throw Error("AUTO_YT_SUPERVISOR_GIT_FAILED");
  return r.stdout.trim();
}

export function retryDelay(failures) {
  return Math.min(30000, 1000 * 2 ** Math.min(Math.max(0, failures - 1), 5));
}

export function shouldSwitch(current, next, pending) {
  return !pending && Boolean(current) && Boolean(next) && current !== next;
}

export function shouldRecoverFromDeferred(deferred, childRunning, ready, pending) {
  return Boolean(deferred) && Boolean(childRunning) && Boolean(ready) && !pending;
}

function record(dir, data) {
  const path = join(dir, "autonomous-youtube-supervisor-status.json");
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify({ ...data, observed_at_ms: Date.now() }, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, path);
}

async function main() {
  if (process.platform !== "win32" || process.argv.length !== 2) {
    throw Error("AUTO_YT_SUPERVISOR_WINDOWS_ONLY");
  }
  const home = homedir();
  const dir = join(process.env.APPDATA || join(home, "AppData", "Roaming"), "CodePilotMCP");
  if (realpathSync(fileURLToPath(import.meta.url)) !== realpathSync(join(dir, "autonomous-youtube-supervisor.mjs"))) {
    throw Error("AUTO_YT_SUPERVISOR_INSTALL_REQUIRED");
  }
  let child = null;
  let revision = null;
  let ready = false;
  let pending = false;
  let deferred = false;
  let failures = 0;
  let nextAttempt = 0;
  let stopping = false;

  const select = () => selectApproved({ dir, home, git: nativeGit });
  const report = (state, code) => {
    try {
      record(dir, {
        state,
        revision,
        supervisor_pid: process.pid,
        child_pid: child?.pid ?? null,
        ...(code ? { code } : {}),
      });
    } catch {
      // Non-fatal observability failure.
    }
  };
  const shutdown = () => {
    stopping = true;
    if (child?.connected) child.disconnect();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  while (!stopping) {
    try {
      const target = select();
      if (!child && Date.now() >= nextAttempt) {
        revision = target.revision;
        ready = false;
        pending = false;
        deferred = false;
        const current = fork(target.entry, ["--serve", "--supervised"], {
          cwd: target.root,
          windowsHide: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          execArgv: [],
        });
        child = current;
        report("STARTING");
        current.on("message", (m) => {
          if (child !== current) return;
          if (m?.type === "ready") {
            ready = true;
            deferred = false;
            failures = 0;
            report("READY");
          }
          if (m?.type === "drained") {
            report("DRAINED");
          }
        });
        current.on("error", () => {
          report("CHILD_ERROR");
        });
        current.once("exit", (code) => {
          if (child !== current) return;
          child = null;
          ready = false;
          pending = false;
          deferred = false;
          failures = code === 0 ? 0 : failures + 1;
          nextAttempt = Date.now() + (code === 0 ? 0 : retryDelay(failures));
          report("CHILD_EXIT");
        });
      } else if (child && ready && shouldSwitch(revision, target.revision, pending)) {
        pending = true;
        deferred = false;
        report("UPDATE_REQUESTED");
        child.send({ type: "prepare-restart" }, (err) => {
          if (err) pending = false;
        });
      } else if (shouldRecoverFromDeferred(deferred, Boolean(child), ready, pending)) {
        deferred = false;
        report("READY");
      }
    } catch (e) {
      if (child) deferred = true;
      report(
        child ? "RELEASE_DEFERRED" : "BLOCKED",
        /^[A-Z0-9_]+$/.test(e?.message ?? "") ? e.message : "AUTO_YT_SUPERVISOR_CHECK_FAILED",
      );
    }
    await delay(5000);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("AUTO_YT_SUPERVISOR_FAILED");
    process.exitCode = 1;
  });
}
