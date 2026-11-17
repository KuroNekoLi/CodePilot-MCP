import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
export const RECORDER_REVISION = "c51e0b5cadef1fd7afd13f713245fe95c519a9a5";
export async function startCapture(
  source: "window" | "display",
  path: string,
  windowId: number | undefined,
  seconds: number,
) {
  if (process.platform !== "darwin")
    throw Error("RECORDING_PLATFORM_UNSUPPORTED");
  let executable = "/usr/sbin/screencapture",
    args = ["-v", "-x", "-D", "1", "-V", String(seconds), path];
  if (source === "window") {
    const binary = fileURLToPath(
        new URL(
          "../../../../tools/recording-upstreams/screenshot_mcp-codepilot/.build/debug/screenshot_mcp",
          import.meta.url,
        ),
      ),
      manifest = fileURLToPath(
        new URL(
          "../../../../tools/recording-upstreams/screenshot_mcp-codepilot/.codepilot-build.json",
          import.meta.url,
        ),
      );
    try {
      const m = JSON.parse(await readFile(manifest, "utf8"));
      if (
        m.revision !== RECORDER_REVISION ||
        m.privacy_patch !== "disable-debug-logger-v1" ||
        m.sha256 !==
          createHash("sha256")
            .update(await readFile(binary))
            .digest("hex")
      )
        throw Error();
    } catch {
      throw Error("RECORDING_BACKEND_NOT_VERIFIED");
    }
    if (!windowId || !isAbsolute(path)) throw Error("RECORDING_TARGET_INVALID");
    executable = binary;
    args = [
      "record-window-duration",
      String(windowId),
      path,
      String(seconds),
      "5",
      "false",
    ];
  }
  const child = spawn(executable, args, {
    stdio: "ignore",
    env: getDefaultEnvironment(),
  });
  let error: unknown;
  child.once("error", (e) => {
    error = e;
  });
  const done = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: -1, signal: null }));
  });
  const early = await Promise.race([
    done,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 650)),
  ]);
  if (error || early) throw Error("RECORDING_BACKEND_START_FAILED");
  return { child, done };
}
export async function stopCapture(child: ChildProcess, done: Promise<unknown>) {
  if (child.exitCode !== null || child.signalCode !== null) return done;
  child.kill("SIGINT");
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(Error("RECORDING_STOP_TIMEOUT"));
    }, 8000);
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
