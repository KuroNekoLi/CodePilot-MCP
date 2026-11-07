import { randomUUID, createHash } from "node:crypto";
import {
  mkdir,
  writeFile,
  readFile,
  stat,
  readdir,
  rm,
} from "node:fs/promises";
import { resolve } from "node:path";
import { getDataDirectory } from "../storage.js";
import { getApprovedProject } from "../workspace/registry.js";
import { centralTrust } from "../trust/manager.js";
import { oracleProfile } from "./profile.js";
const TTL = 24 * 60 * 60 * 1000;
export async function packOracleResult(
  projectId: string,
  data: unknown,
  originRevision = centralTrust.state().revision,
) {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) < 512000) return data;
  const p = await getApprovedProject(projectId),
    profile = oracleProfile(),
    revision = originRevision;
  const dir = resolve(getDataDirectory(), "oracle", "results", projectId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of await readdir(dir))
    if (
      /^[a-f0-9-]{36}\.json$/.test(name) &&
      Date.now() - (await stat(resolve(dir, name))).mtimeMs > TTL
    )
      await rm(resolve(dir, name), { force: true });
  const result_id = randomUUID(),
    digest = createHash("sha256").update(text).digest("hex");
  await writeFile(
    resolve(dir, result_id + ".json"),
    JSON.stringify({
      project_id: projectId,
      approval_id: p.approval_id,
      profile_digest: profile.digest,
      revision,
      created_at: Date.now(),
      sha256: digest,
      text,
    }),
    { mode: 0o600, flag: "wx" },
  );
  return {
    large_result: true,
    result_id,
    total_chars: text.length,
    sha256: digest,
    expires_in_hours: 24,
    next_action: {
      tool: "oracle_result_read",
      arguments: { project_id: projectId, result_id, offset: 0 },
    },
    note: "All rows are preserved in a private result artifact. Read sequential chunks without re-executing SQL; this is not a row limit.",
  };
}
export async function readOracleResult(
  projectId: string,
  id: string,
  offset: number,
  max: number,
) {
  const p = await getApprovedProject(projectId),
    profile = oracleProfile();
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("ORACLE_RESULT_NOT_FOUND");
  let stored: any;
  try {
    stored = JSON.parse(
      await readFile(
        resolve(
          getDataDirectory(),
          "oracle",
          "results",
          projectId,
          id + ".json",
        ),
        "utf8",
      ),
    );
  } catch {
    throw Error("ORACLE_RESULT_NOT_FOUND");
  }
  if (
    stored.project_id !== projectId ||
    stored.approval_id !== p.approval_id ||
    stored.profile_digest !== profile.digest
  )
    throw Error("ORACLE_RESULT_SCOPE_CHANGED");
  if (stored.revision !== centralTrust.state().revision)
    throw Error("TRUST_AUTHORIZATION_CHANGED");
  if (Date.now() - stored.created_at > TTL)
    throw Error("ORACLE_RESULT_EXPIRED");
  if (offset > stored.text.length) throw Error("ORACLE_RESULT_RANGE_INVALID");
  const chunk = stored.text.slice(offset, offset + max);
  return {
    result_id: id,
    chunk,
    offset,
    next_offset:
      offset + chunk.length < stored.text.length ? offset + chunk.length : null,
    total_chars: stored.text.length,
    sha256: stored.sha256,
  };
}
