import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { getApprovedProject } from "../workspace/registry.js";

type Descriptor = { project_root: string; port: number; token: string; ide_build: string };

async function bridge(projectId: string): Promise<Descriptor> {
  const root = (await getApprovedProject(projectId)).canonical_root;
  const dir = resolve(homedir(), ".codepilot-mcp", "ide-bridge");
  for (const name of (await readdir(dir).catch(() => [])).filter((item) => /^[a-f0-9-]{36}\.json$/i.test(item))) {
    const path = resolve(dir, name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) continue;
    try {
      const data = JSON.parse(await readFile(path, "utf8")) as Descriptor;
      if (data.project_root === root && Number.isInteger(data.port) && data.port > 0 && data.port <= 65535 && /^[A-Za-z0-9_-]{32,}$/.test(data.token) && data.ide_build === "261") return data;
    } catch { /* Ignore a stale or malformed descriptor. */ }
  }
  throw new Error("IDE_CONSOLE_BRIDGE_UNAVAILABLE");
}

async function request(projectId: string, path: string): Promise<Record<string, unknown>> {
  const config = await bridge(projectId);
  const response = await fetch(`http://127.0.0.1:${config.port}${path}`, { headers: { Authorization: `Bearer ${config.token}` }, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(response.status === 404 ? "IDE_SESSION_NOT_FOUND" : `IDE_BRIDGE_HTTP_${response.status}`);
  return await response.json() as Record<string, unknown>;
}

export async function listBridgeSessions(projectId: string) { return request(projectId, "/sessions"); }
export async function readBridgeConsole(projectId: string, sessionId: string, cursor: number) {
  return request(projectId, `/console?session_id=${encodeURIComponent(sessionId)}&cursor=${cursor}`);
}
