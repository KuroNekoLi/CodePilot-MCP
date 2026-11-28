import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { resolveProjectFilePath } from "../../workspace/registry.js";
import { scrubMemoryText } from "../retrieval/redaction.js";

const SOURCE_FILE_LIMIT = 2 * 1024 * 1024;
const ARTIFACT_LIMIT = 64 * 1024 * 1024;
type CachedFile = { hash: string; lineCount: number };
const cache = new Map<string, CachedFile>();

export function stampOf(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export function checkEvidencePath(path: string) {
  if (!path || path.length > 4096 || isAbsolute(path) || path.includes("\0") || /^(?:[a-z][a-z0-9+.-]*:|[\\/])/iu.test(path)
      || path.split(/[\\/]/u).includes("..") || scrubMemoryText(path) !== path) {
    throw new Error("MEMORY_EVIDENCE_PATH_DENIED");
  }
}

export async function fingerprintFile(projectId: string, path: string, kind: string, signal?: AbortSignal) {
  checkEvidencePath(path);
  signal?.throwIfAborted();
  // Database configuration exports can be large. Stream their fingerprint and
  // count lines, keeping the narrower cap for ordinary source and documents.
  const limit = kind === "binary_artifact" || (kind === "configuration" && /\.sql$/i.test(path))
    ? ARTIFACT_LIMIT : SOURCE_FILE_LIMIT;
  const resolved = await resolveProjectFilePath(projectId, path, { maxBytes: limit });
  const handle = await open(resolved.realFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error("MEMORY_EVIDENCE_FILE_TOO_LARGE");
    const stamp = stampOf(before);
    const key = createHash("sha256").update(JSON.stringify([projectId, resolved.project.approval_id, resolved.realFile, stamp, kind])).digest("hex");
    let entry = cache.get(key);
    if (!entry) {
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      let lineCount = 1;
      while (bytes <= limit) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit + 1 - bytes), null);
        if (!bytesRead) break;
        bytes += bytesRead;
        if (bytes > limit) throw new Error("MEMORY_EVIDENCE_FILE_TOO_LARGE");
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        if (kind !== "binary_artifact") for (const byte of chunk) if (byte === 10) lineCount++;
      }
      entry = { hash: hash.digest("hex"), lineCount };
      cache.set(key, entry);
      while (cache.size > 128) cache.delete(cache.keys().next().value!);
    }
    if (stampOf(await handle.stat({ bigint: true })) !== stamp || await realpath(resolved.realFile) !== resolved.realFile ||
        stampOf(await stat(resolved.realFile, { bigint: true })) !== stamp) {
      cache.delete(key);
      throw new Error("MEMORY_EVIDENCE_CHANGED_DURING_CHECK");
    }
    signal?.throwIfAborted();
    return { ...entry, stamp, normalized: resolved.normalized, realFile: resolved.realFile };
  } finally { await handle.close(); }
}
