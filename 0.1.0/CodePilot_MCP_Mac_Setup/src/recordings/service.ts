import { rm, copyFile, stat, realpath } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep, extname } from "node:path";
import type {
  AdapterManager,
  AdapterObservation,
} from "../mcp-adapters/manager.js";
import { resultJson, redact } from "../mcp-adapters/forward.js";
import {
  getApprovedProject,
  requireProjectTrustedMode,
} from "../workspace/registry.js";
import { startCapture, stopCapture } from "./backend.js";
import {
  createRecording,
  getRecording,
  listRecordings,
  recordingSummary,
  saveRecording,
  sealRecording,
  type Recording,
} from "./store.js";
import { probeVideo } from "./media.js";
type Active = {
  record: Recording;
  capture: Awaited<ReturnType<typeof startCapture>>;
  monitor: NodeJS.Timeout;
  limit: NodeJS.Timeout;
  abort: () => void;
  signal: AbortSignal;
  finishing?: Promise<unknown>;
};
export class RecordingService {
  private active = new Map<string, Active>();
  private removeObserver: () => void;
  constructor(private manager: AdapterManager) {
    this.removeObserver = manager.observe((event) => this.observe(event));
  }
  private observe(event: AdapterObservation) {
    if (["get_ui_elements", "list_windows"].includes(event.tool)) return;
    for (const job of this.active.values())
      if (
        job.record.project_id === event.project_id &&
        job.record.session_id === event.session_id
      ) {
        if (job.record.events.length >= 1000) {
          void this.finish(
            job.record.project_id,
            job.record.id,
            true,
            "RECORDING_EVENT_LIMIT",
          );
          continue;
        }
        job.record.events.push({
          t: Math.max(0, (event.at - Date.parse(job.record.created_at)) / 1000),
          kind: "tool",
          data: redact({
            adapter: event.adapter_id,
            tool: event.tool,
            arguments: event.arguments,
            is_error: event.is_error,
          }) as Record<string, unknown>,
        });
        saveRecording(job.record);
      }
  }
  async start(
    project: string,
    sessionId: string,
    source: "window" | "display",
    targetApp: string | undefined,
    seconds = 120,
  ) {
    const session = await this.manager.sessions.require(project, sessionId);
    if (
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > 300 ||
      Date.now() + seconds * 1000 > session.expires
    )
      throw Error("RECORDING_DURATION_INVALID");
    if (
      [...this.active.values()].some((j) => j.record.project_id === project) ||
      this.active.size >= 4
    )
      throw Error("RECORDING_ALREADY_ACTIVE");
    const r = await createRecording(project, source, seconds);
    r.session_id = sessionId;
    r.owner_pid = process.pid;
    try {
      if (source === "display") {
        if (!session.scope.full_screen)
          throw Error("MCP_SCREENSHOT_SCOPE_DENIED");
        await this.manager.call(
          project,
          "mac",
          "screenshot",
          { mode: "full" },
          sessionId,
        );
      } else {
        const windows = resultJson(
          await this.manager.call(
            project,
            "mac",
            "list_windows",
            targetApp ? { app: targetApp } : {},
            sessionId,
          ),
        ).windows as any[];
        if (windows.length !== 1 || windows[0].minimized)
          throw Error("RECORDING_WINDOW_AMBIGUOUS");
        const w = windows[0];
        r.target = {
          app: w.app,
          window_id: w.id,
          window_title: w.title,
          x: w.position.x,
          y: w.position.y,
          width: w.size.w,
          height: w.size.h,
        };
        await this.privacy(r);
      }
      r.created_at = new Date().toISOString();
      r.masks = r.masks.map((m) => ({ ...m, t: 0 }));
      const capture = await startCapture(
        source,
        r.path,
        r.target?.window_id,
        seconds,
      );
      r.state = "recording";
      saveRecording(r);
      const abort = () => {
        void this.finish(
          project,
          r.id,
          true,
          "RECORDING_AUTHORIZATION_REVOKED",
        );
      };
      const job: Active = {
        record: r,
        capture,
        monitor: setInterval(() => {
          void this.check(r).catch((e) =>
            this.finish(
              project,
              r.id,
              true,
              e instanceof Error && /^(MCP|RECORDING|TRUSTED)_/.test(e.message)
                ? e.message
                : "RECORDING_SCOPE_OR_PRIVACY_CHANGED",
            ),
          );
        }, 750).unref(),
        limit: setTimeout(() => {
          void this.finish(project, r.id, false);
        }, seconds * 1000).unref(),
        abort,
        signal: session.abort.signal,
      };
      this.active.set(r.id, job);
      session.abort.signal.addEventListener("abort", abort, { once: true });
      if (session.abort.signal.aborted) abort();
      void capture.done.then((result) => {
        if (!job.finishing)
          void this.finish(
            project,
            r.id,
            result.code !== 0,
            result.code !== 0 ? "RECORDING_BACKEND_EXITED" : undefined,
          );
      });
      await this.manager.audit(project, "recording_started", {
        recording_id: r.id,
        source,
        duration_limit: seconds,
        audio: false,
      });
      return recordingSummary(r);
    } catch (error) {
      r.state = "failed";
      r.error =
        error instanceof Error && /^(MCP|RECORDING)_/.test(error.message)
          ? error.message
          : "RECORDING_START_FAILED";
      saveRecording(r);
      await rm(r.path, { force: true });
      throw error;
    }
  }
  private async privacy(r: Recording) {
    if (!r.session_id || !r.target) return;
    const result = await this.manager.call(
      r.project_id,
      "mac",
      "get_ui_elements",
      { app: r.target.app, max_depth: 8 },
      r.session_id,
    );
    if (result.isError) throw Error("RECORDING_SCOPE_UNVERIFIED");
    const ui = resultJson(result);
    if (
      /AXSecureTextField|password|one.?time.?code|密碼/i.test(
        JSON.stringify(ui),
      )
    )
      throw Error("RECORDING_SENSITIVE_WINDOW");
    const windows = resultJson(
      await this.manager.call(
        r.project_id,
        "mac",
        "list_windows",
        { app: r.target.app },
        r.session_id,
      ),
    ).windows as any[];
    const w = windows.find((v) => v.id === r.target!.window_id);
    if (
      !w ||
      w.minimized ||
      w.position.x !== r.target.x ||
      w.position.y !== r.target.y ||
      w.size.w !== r.target.width ||
      w.size.h !== r.target.height
    )
      throw Error("RECORDING_WINDOW_CHANGED");
    r.masks.push({
      t: Math.max(0, (Date.now() - Date.parse(r.created_at)) / 1000),
      rects: ui.privacy_masks ?? [],
    });
    saveRecording(r);
  }
  private checking = new Set<string>();
  private async check(r: Recording) {
    if (this.checking.has(r.id)) return;
    this.checking.add(r.id);
    try {
      await this.manager.sessions.require(r.project_id, r.session_id!);
      if (r.source === "display")
        await this.manager.call(
          r.project_id,
          "mac",
          "screenshot",
          { mode: "full" },
          r.session_id!,
        );
      else await this.privacy(r);
      const info = await stat(r.path).catch(() => null);
      if (info && info.size > 512 * 1024 * 1024)
        throw Error("RECORDING_SIZE_LIMIT");
    } finally {
      this.checking.delete(r.id);
    }
  }
  async finish(project: string, id: string, cancel = false, error?: string) {
    const job = this.active.get(id);
    if (!job) {
      const r = await getRecording(project, id);
      if (["starting", "recording", "stopping"].includes(r.state))
        throw Error("RECORDING_OWNER_DIFFERENT_PROCESS");
      return recordingSummary(r);
    }
    if (job.record.project_id !== project) throw Error("RECORDING_NOT_FOUND");
    if (job.finishing) return job.finishing;
    const r = job.record;
    r.state = "stopping";
    clearInterval(job.monitor);
    clearTimeout(job.limit);
    job.signal.removeEventListener("abort", job.abort);
    job.finishing = (async () => {
      try {
        await stopCapture(job.capture.child, job.capture.done);
        if (cancel) {
          r.state = "cancelled";
          if (error) r.error = error;
          await rm(r.path, { force: true });
        } else {
          await requireProjectTrustedMode(project);
          r.media = await probeVideo(r.path);
          r.state = "complete";
          await sealRecording(r);
        }
      } catch (e) {
        r.state = "failed";
        r.error =
          e instanceof Error && /^RECORDING_/.test(e.message)
            ? e.message
            : "RECORDING_FINALIZE_FAILED";
        await rm(r.path, { force: true });
      } finally {
        saveRecording(r);
        this.active.delete(id);
      }
      await this.manager.audit(project, "recording_finished", {
        recording_id: id,
        state: r.state,
      });
      return recordingSummary(r);
    })();
    return job.finishing;
  }
  async status(project: string, id: string) {
    const r = await getRecording(project, id);
    if (
      ["starting", "recording", "stopping"].includes(r.state) &&
      !this.active.has(id)
    ) {
      let alive = false;
      try {
        if (r.owner_pid) {
          process.kill(r.owner_pid, 0);
          alive = true;
        }
      } catch {}
      if (!alive) {
        r.state = "interrupted";
        r.error = "RECORDING_OWNER_NOT_ACTIVE";
        await rm(r.path, { force: true });
        saveRecording(r);
      }
    }
    return recordingSummary(r);
  }
  async list(project: string) {
    return listRecordings(project);
  }
  async import(project: string, path: string) {
    const owner = await getApprovedProject(project);
    if (
      isAbsolute(path) ||
      ![".mp4", ".mov", ".mkv", ".webm"].includes(extname(path).toLowerCase())
    )
      throw Error("RECORDING_IMPORT_PATH_DENIED");
    const file = await realpath(resolve(owner.canonical_root, path)),
      rel = relative(owner.canonical_root, file);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
      throw Error("RECORDING_IMPORT_PATH_DENIED");
    const info = await stat(file);
    if (!info.isFile() || info.size > 512 * 1024 * 1024)
      throw Error("RECORDING_SIZE_LIMIT");
    const r = await createRecording(project, "import", 900);
    try {
      r.media = await probeVideo(file);
      await copyFile(file, r.path);
      r.state = "complete";
      await sealRecording(r);
      return recordingSummary(r);
    } catch {
      r.state = "failed";
      r.error = "RECORDING_IMPORT_FAILED";
      saveRecording(r);
      await rm(r.path, { force: true });
      throw Error(r.error);
    }
  }
  async close() {
    this.removeObserver();
    await Promise.allSettled(
      [...this.active.values()].map((j) =>
        this.finish(
          j.record.project_id,
          j.record.id,
          true,
          "RECORDING_GATEWAY_CLOSED",
        ),
      ),
    );
  }
}
