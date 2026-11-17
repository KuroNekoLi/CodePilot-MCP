import { execFileSync } from "node:child_process";
import { readFile, writeFile, access, mkdir, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
const revision = "c51e0b5cadef1fd7afd13f713245fe95c519a9a5",
  repo = "https://github.com/FrontMage/screenshot_mcp.git";
const parent = fileURLToPath(
    new URL("../../../tools/recording-upstreams/", import.meta.url),
  ),
  root = parent + "screenshot_mcp",
  build = parent + "screenshot_mcp-codepilot";
if (process.platform !== "darwin")
  throw Error("macOS recording requires macOS");
await mkdir(parent, { recursive: true });
try {
  await access(root);
} catch {
  execFileSync("git", ["clone", "--no-checkout", repo, root], {
    stdio: "inherit",
  });
  execFileSync("git", ["-C", root, "checkout", "--detach", revision], {
    stdio: "inherit",
  });
}
if (
  execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim() !== revision
)
  throw Error("Recorder revision mismatch; review owner installation");
if (
  execFileSync(
    "git",
    ["-C", root, "status", "--porcelain", "--untracked-files=no"],
    { encoding: "utf8" },
  ).trim()
)
  throw Error("Recorder source is modified");
const license = await readFile(root + "/LICENSE", "utf8");
if (!license.includes("MIT License"))
  throw Error("Unverified recorder license");
const source = await readFile(
  root + "/Sources/screenshot_mcp/screenshot_mcp.swift",
  "utf8",
);
const from = source.indexOf("final class DebugLogger {"),
  to = source.indexOf("extension DebugLogger: @unchecked Sendable {}");
if (
  from < 0 ||
  to <= from ||
  source.indexOf("final class DebugLogger {", from + 1) !== -1
)
  throw Error("Recorder privacy patch no longer applies");
// The upstream logger writes other window titles to ~/Documents. Replace it in
// a separate generated build tree; leave the pinned checkout unchanged. Lazy
// arguments also avoid evaluating diagnostic strings for discarded messages.
const patched =
  source.slice(0, from) +
  "final class DebugLogger: @unchecked Sendable {\n init(source: String) {}\n func info(_ message: @autoclosure () -> String) {}\n func error(_ message: @autoclosure () -> String) {}\n}\n" +
  source.slice(to + "extension DebugLogger: @unchecked Sendable {}".length);
await mkdir(build + "/Sources/screenshot_mcp", { recursive: true });
await writeFile(
  build + "/Sources/screenshot_mcp/screenshot_mcp.swift",
  patched,
);
await writeFile(
  build + "/Package.swift",
  '// swift-tools-version: 6.2\nimport PackageDescription\nlet package = Package(name: "screenshot_mcp", platforms: [.macOS(.v12)], targets: [.executableTarget(name: "screenshot_mcp")])\n',
);
await copyFile(root + "/LICENSE", build + "/LICENSE");
execFileSync(
  "/usr/bin/swift",
  ["build", "--package-path", build, "--product", "screenshot_mcp"],
  { stdio: "inherit" },
);
const sha256 = createHash("sha256")
  .update(await readFile(build + "/.build/debug/screenshot_mcp"))
  .digest("hex");
await writeFile(
  build + "/.codepilot-build.json",
  JSON.stringify(
    {
      revision,
      privacy_patch: "disable-debug-logger-v1",
      source_sha256: createHash("sha256").update(patched).digest("hex"),
      sha256,
    },
    null,
    2,
  ) + "\n",
  { mode: 0o600 },
);
console.log(
  JSON.stringify({
    recorder_revision: revision,
    privacy_patch: "disable-debug-logger-v1",
    verified_build_sha256: sha256,
    privacy_permissions: "unchanged",
    system_audio: false,
  }),
);
