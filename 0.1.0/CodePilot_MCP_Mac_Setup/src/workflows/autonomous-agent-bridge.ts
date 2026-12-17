import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openDatabase, scrub } from "../memory/tasks.js";

export type ScheduleTaskBinding = {
  schedule_id: string;
  project_id: string;
  task_id: string;
  updated_at: string;
};

export type AutonomousReasoningNotification = {
  schedule_id: string;
  run_id: string;
  job_id: string;
  video_id: string;
  title: string;
  stage: string;
  request_id: string;
  summary: string;
  fencing_token?: number;
  details?: Record<string, unknown>;
};

export function resolveCodePilotConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "CodePilotMCP");
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "CodePilotMCP");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "CodePilotMCP");
}

function ensureScheduleTaskTable(db: ReturnType<typeof openDatabase>): void {
  db.exec(`CREATE TABLE IF NOT EXISTS autonomous_schedule_tasks (
    schedule_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT`);
}

export function bindScheduleToAgentTask(scheduleId: string, projectId: string, taskId: string): ScheduleTaskBinding {
  const db = openDatabase();
  try {
    const updatedAt = new Date().toISOString();
    db.transaction(() => {
      ensureScheduleTaskTable(db);
      db.prepare(`INSERT INTO autonomous_schedule_tasks(schedule_id, project_id, task_id, updated_at)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(schedule_id) DO UPDATE SET
          project_id = excluded.project_id,
          task_id = excluded.task_id,
          updated_at = excluded.updated_at`).run(scheduleId, projectId, taskId, updatedAt);
    }).immediate();
    return { schedule_id: scheduleId, project_id: projectId, task_id: taskId, updated_at: updatedAt };
  } finally {
    db.close();
  }
}

export function getScheduleAgentTaskBinding(scheduleId: string): ScheduleTaskBinding | null {
  try {
    const db = openDatabase();
    try {
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='autonomous_schedule_tasks'")
        .get();
      if (!hasTable) return null;
      const row = db
        .prepare("SELECT schedule_id, project_id, task_id, updated_at FROM autonomous_schedule_tasks WHERE schedule_id = ?")
        .get(scheduleId) as ScheduleTaskBinding | undefined;
      return row ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function deterministicReasoningRequestId(jobId: string, stage: string, fencingToken: number): string {
  const hex = createHash("sha256")
    .update(`autonomous-reasoning:${jobId}:${stage}:${fencingToken}`)
    .digest("hex");
  // Format as valid UUID v4-shaped identifier for agent_continue schema validation.
  const b = hex.slice(0, 32).split("");
  b[12] = "4";
  b[16] = ["8", "9", "a", "b"][parseInt(b[16]!, 16) % 4]!;
  const s = b.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

export function postAutonomousReasoningRequest(
  input: AutonomousReasoningNotification,
): { posted: boolean; reason?: string; task_id?: string; project_id?: string; request_id: string } {
  const binding = getScheduleAgentTaskBinding(input.schedule_id);
  if (!binding) {
    return { posted: false, reason: "NO_TASK_BOUND", request_id: input.request_id };
  }

  try {
    const db = openDatabase();
    try {
      const hasContinuations = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_continuations'")
        .get();
      if (!hasContinuations) {
        return {
          posted: false,
          reason: "AGENT_CONTINUATION_NOT_INITIALIZED",
          task_id: binding.task_id,
          project_id: binding.project_id,
          request_id: input.request_id,
        };
      }

      const txResult = db.transaction(() => {
        const row = db
          .prepare(`SELECT a.task_id, a.revision, a.pending, a.answers, p.state
            FROM agent_continuations a
            JOIN task_plans p ON p.task_id = a.task_id
            JOIN tasks t ON t.id = p.task_id
            WHERE a.task_id = ? AND t.project_id = ?`)
          .get(binding.task_id, binding.project_id) as
          | { task_id: string; revision: number; pending: string | null; answers: string; state: string }
          | undefined;
        if (!row) return { posted: false, reason: "TASK_NOT_FOUND" };
        if (row.state === "COMPLETED" || row.state === "CANCELLED") {
          return { posted: false, reason: `TASK_${row.state}` };
        }
        const existingPending = row.pending
          ? (JSON.parse(row.pending) as { request_id?: string; question?: string })
          : null;
        if (existingPending?.request_id === input.request_id) {
          return { posted: true, reason: "ALREADY_POSTED" };
        }
        const answers = JSON.parse(row.answers) as Array<{ request_id: string }>;
        if (answers.some((a) => a.request_id === input.request_id)) {
          return { posted: true, reason: "ALREADY_DECIDED" };
        }
        if (existingPending) {
          return { posted: false, reason: "ANOTHER_REQUEST_PENDING" };
        }

        const payloadText = scrub(
          JSON.stringify({
            kind: "autonomous_youtube_reasoning_v1",
            schedule_id: input.schedule_id,
            run_id: input.run_id,
            job_id: input.job_id,
            video_id: input.video_id,
            title: input.title,
            stage: input.stage,
            summary: input.summary,
            ...(input.details ? { details: input.details } : {}),
          }).slice(0, 2800),
        );
        const pendingObj = {
          kind: "decision" as const,
          request_id: input.request_id,
          question: payloadText,
        };
        db.prepare("UPDATE agent_continuations SET pending = ?, revision = revision + 1 WHERE task_id = ?")
          .run(JSON.stringify(pendingObj), binding.task_id);
        return { posted: true };
      }).immediate();

      return {
        ...txResult,
        task_id: binding.task_id,
        project_id: binding.project_id,
        request_id: input.request_id,
      };
    } finally {
      db.close();
    }
  } catch {
    return {
      posted: false,
      reason: "TASK_UPDATE_FAILED",
      task_id: binding.task_id,
      project_id: binding.project_id,
      request_id: input.request_id,
    };
  }
}

export type AutonomousWorkerStatusSnapshot = {
  schema: 1;
  worker_id: string;
  pid: number;
  updated_at_ms: number;
  updated_at_iso: string;
  last_cycle: Record<string, unknown>;
};

export function writeAutonomousWorkerStatus(
  snapshot: Omit<AutonomousWorkerStatusSnapshot, "schema" | "updated_at_ms" | "updated_at_iso">,
  configDir: string = resolveCodePilotConfigDir(),
): void {
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const file = join(configDir, "autonomous-youtube-worker-status.json");
    const tmp = `${file}.${randomUUID()}`;
    const now = Date.now();
    const sanitizedCycle = JSON.parse(scrub(JSON.stringify(snapshot.last_cycle))) as Record<string, unknown>;
    const body: AutonomousWorkerStatusSnapshot = {
      schema: 1,
      worker_id: snapshot.worker_id,
      pid: snapshot.pid,
      updated_at_ms: now,
      updated_at_iso: new Date(now).toISOString(),
      last_cycle: sanitizedCycle,
    };
    writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Non-fatal observability snapshot.
  }
}

export function readAutonomousWorkerStatus(configDir: string = resolveCodePilotConfigDir()): {
  worker: AutonomousWorkerStatusSnapshot | null;
  supervisor: Record<string, unknown> | null;
} {
  const readJson = (name: string) => {
    const p = join(configDir, name);
    try {
      if (!existsSync(p)) return null;
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 65536) return null;
      return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  return {
    worker: readJson("autonomous-youtube-worker-status.json") as AutonomousWorkerStatusSnapshot | null,
    supervisor: readJson("autonomous-youtube-supervisor-status.json"),
  };
}
