import type Database from "better-sqlite3";
import type { ApprovedProject } from "../../workspace/registry.js";
import { scrubMemoryText } from "../retrieval/redaction.js";

export type ContextTask = {
  task_id: string; goal: string; mode: string; state: string; next_action: string | null;
  latest_checkpoint: { seq: number; summary: string; occurred_at: string } | null;
  plan: { state: string; constraints: string[]; packet_counts: Array<{ state: string; count: number }> } | null;
};

export function readContextTask(db: Database.Database, project: ApprovedProject, taskId: string): ContextTask {
  const task = db.prepare(`SELECT id AS task_id,goal,mode,status AS state,next_action FROM tasks
    WHERE id=? AND project_id=? AND root_identity=?`).get(taskId, project.project_id, project.canonical_root) as
    (Omit<ContextTask, "latest_checkpoint" | "plan"> | undefined);
  if (!task) throw new Error("TASK_NOT_FOUND");
  const event = db.prepare(`SELECT seq,payload_json,occurred_at FROM task_events
    WHERE task_id=? AND kind='task_updated' ORDER BY seq DESC LIMIT 1`).get(taskId) as
    { seq: number; payload_json: string; occurred_at: string } | undefined;
  let latest_checkpoint: ContextTask["latest_checkpoint"] = null;
  if (event) {
    try {
      const body = JSON.parse(event.payload_json) as { summary?: unknown };
      if (typeof body.summary === "string") latest_checkpoint = { seq: event.seq, summary: scrubMemoryText(body.summary), occurred_at: event.occurred_at };
    } catch { /* Unparseable events are not synthesized as checkpoint history. */ }
  }
  let plan: ContextTask["plan"] = null;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_plans' AND type='table'").get()) {
    const row = db.prepare("SELECT state,constraints_json FROM task_plans WHERE task_id=? AND root_identity=?")
      .get(taskId, project.canonical_root) as { state: string; constraints_json: string } | undefined;
    if (row) {
      let constraints: string[] = [];
      try {
        const stored: unknown = JSON.parse(row.constraints_json);
        if (Array.isArray(stored)) constraints = stored.filter((item): item is string => typeof item === "string").map(scrubMemoryText);
      } catch { /* Only persisted strings are disclosed. */ }
      const packet_counts = db.prepare("SELECT state,count(*) AS count FROM task_packets WHERE task_id=? GROUP BY state ORDER BY state")
        .all(taskId) as NonNullable<ContextTask["plan"]>["packet_counts"];
      plan = { state: row.state, constraints, packet_counts };
    }
  }
  return { ...task, goal: scrubMemoryText(task.goal), next_action: task.next_action ? scrubMemoryText(task.next_action) : null,
    latest_checkpoint, plan };
}
