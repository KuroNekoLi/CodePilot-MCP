import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, stat, chmod, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import { openDatabase } from "../memory/tasks.js";
import { getDataDirectory } from "../storage.js";
import { getApprovedProject } from "../workspace/registry.js";

export type RecordingState =
  | "starting"
  | "recording"
  | "stopping"
  | "complete"
  | "cancelled"
  | "failed"
  | "interrupted";
export type Recording = {
  id: string;
  project_id: string;
  approval_id: string;
  created_at: string;
  state: RecordingState;
  path: string;
  source: "window" | "display" | "import";
  session_id?: string;
  owner_pid?: number;
  duration_limit: number;
  sha256?: string;
  file_identity?: { size: number; mtimeMs: number };
  media?: { duration: number; width: number; height: number; fps: number };
  target?: {
    app: string;
    window_id: number;
    window_title: string;
    x: number;
    y: number;
    width: number;
    height: number;
  };
  events: Array<{ t: number; kind: string; data: Record<string, unknown> }>;
  masks: Array<{
    t: number;
    rects: Array<{ x: number; y: number; width: number; height: number }>;
  }>;
  error?: string;
};
export function mediaDirectory() {
  return join(getDataDirectory(), "recordings");
}
function db() {
  const d = openDatabase();
  d.exec(
    "CREATE TABLE IF NOT EXISTS cp_recordings (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, approval_id TEXT NOT NULL, created_at TEXT NOT NULL, data_json TEXT NOT NULL) STRICT; CREATE INDEX IF NOT EXISTS cp_recordings_project ON cp_recordings(project_id,created_at);",
  );
  return d;
}
export function saveRecording(r: Recording) {
  const d = db();
  try {
    const json = JSON.stringify(r);
    if (Buffer.byteLength(json) > 2000000) throw Error("RECORDING_EVENT_LIMIT");
    d.prepare(
      "INSERT INTO cp_recordings VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json",
    ).run(r.id, r.project_id, r.approval_id, r.created_at, json);
  } finally {
    d.close();
  }
}
export async function createRecording(
  project: string,
  source: Recording["source"],
  limit: number,
) {
  const owner = await getApprovedProject(project),
    id = randomUUID();
  await mkdir(mediaDirectory(), { recursive: true, mode: 0o700 });
  const r: Recording = {
    id,
    project_id: project,
    approval_id: owner.approval_id,
    created_at: new Date().toISOString(),
    state: "starting",
    path: join(mediaDirectory(), id + ".mp4"),
    source,
    duration_limit: limit,
    events: [],
    masks: [],
  };
  saveRecording(r);
  return r;
}
export async function getRecording(project: string, id: string) {
  const owner = await getApprovedProject(project),
    d = db();
  try {
    const row = d
      .prepare(
        "SELECT data_json FROM cp_recordings WHERE id=? AND project_id=? AND approval_id=?",
      )
      .get(id, project, owner.approval_id) as { data_json: string } | undefined;
    if (!row) throw Error("RECORDING_NOT_FOUND");
    return JSON.parse(row.data_json) as Recording;
  } finally {
    d.close();
  }
}
export async function listRecordings(project: string) {
  const owner = await getApprovedProject(project),
    d = db();
  try {
    return (
      d
        .prepare(
          "SELECT data_json FROM cp_recordings WHERE project_id=? AND approval_id=? ORDER BY created_at DESC LIMIT 100",
        )
        .all(project, owner.approval_id) as Array<{ data_json: string }>
    ).map((row) => recordingSummary(JSON.parse(row.data_json)));
  } finally {
    d.close();
  }
}
export function recordingSummary(r: Recording) {
  return {
    recording_id: r.id,
    project_id: r.project_id,
    created_at: r.created_at,
    state: r.state,
    is_recording: ["starting", "recording", "stopping"].includes(r.state),
    stop_tool: "screen_recording stop/cancel",
    source: r.source,
    duration_limit: r.duration_limit,
    media: r.media,
    event_count: r.events.length,
    sha256: r.sha256,
    error: r.error,
    raw_video_upload: false,
  };
}
export async function recordingFile(r: Recording) {
  const root = await realpath(mediaDirectory()),
    file = await realpath(r.path);
  const rel = relative(root, file);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !rel)
    throw Error("RECORDING_PATH_DENIED");
  const info = await stat(file);
  if (!info.isFile() || info.size > 512 * 1024 * 1024)
    throw Error("RECORDING_SIZE_LIMIT");
  if (
    r.file_identity &&
    (r.file_identity.size !== info.size ||
      r.file_identity.mtimeMs !== info.mtimeMs)
  )
    throw Error("RECORDING_FILE_CHANGED");
  return file;
}
export async function sealRecording(r: Recording) {
  const path = await recordingFile(r);
  await chmod(path, 0o600);
  r.sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  const info = await stat(path);
  r.file_identity = { size: info.size, mtimeMs: info.mtimeMs };
  saveRecording(r);
}
