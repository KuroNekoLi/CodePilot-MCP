import { spawn } from "node:child_process";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
/** Cancellable owned process group; cwd is not a filesystem sandbox. */
export function runOwnedProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    signal?: AbortSignal;
    timeout: number;
    maxBytes?: number;
    env?: Record<string, string>;
    input?: string;
    discardOutput?: boolean;
  },
) {
  return new Promise<{ stdout: string; stderr: string; exit_code: number }>(
    (resolve, reject) => {
      if (options.signal?.aborted) {
        reject(Error("TRUST_OPERATION_CANCELLED"));
        return;
      }
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...getDefaultEnvironment(), ...options.env },
        stdio: [
          options.input === undefined ? "ignore" : "pipe",
          "pipe",
          "pipe",
        ],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      child.stdin?.on("error", () => {});
      if (options.input !== undefined) child.stdin?.end(options.input);
      const output: Buffer[] = [],
        errors: Buffer[] = [];
      let totalBytes = 0,
        failure: Error | undefined,
        killTimer: NodeJS.Timeout | undefined;
      const kill = (reason: Error) => {
        if (failure) return;
        failure = reason;
        const signal = (name: NodeJS.Signals) => {
          try {
            if (process.platform !== "win32" && child.pid)
              process.kill(-child.pid, name);
            else child.kill(name);
          } catch {}
        };
        signal("SIGTERM");
        killTimer = setTimeout(() => signal("SIGKILL"), 1000).unref();
      };
      const abort = () => kill(Error("TRUST_OPERATION_CANCELLED"));
      options.signal?.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(
        () => kill(Error("TRUST_PROCESS_TIMEOUT")),
        options.timeout,
      ).unref();
      const collect = (which: "stdout" | "stderr", data: Buffer) => {
        if (totalBytes + data.length > (options.maxBytes ?? 128000)) {
          kill(Error("TRUST_PROCESS_OUTPUT_LIMIT"));
          return;
        }
        totalBytes += data.length;
        if (!options.discardOutput) (which === "stdout" ? output : errors).push(data);
      };
      child.stdout!.on("data", (b) => collect("stdout", b));
      child.stderr!.on("data", (b) => collect("stderr", b));
      const cleanup = () => {
        clearTimeout(timeout);
        clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", abort);
      };
      child.once("error", () => {
        cleanup();
        reject(Error("TRUST_PROCESS_START_FAILED"));
      });
      child.once("close", (code) => {
        cleanup();
        if (failure) reject(failure);
        else
          resolve({
            stdout: Buffer.concat(output).toString("utf8"),
            stderr: Buffer.concat(errors).toString("utf8"),
            exit_code: code ?? 1,
          });
      });
    },
  );
}
