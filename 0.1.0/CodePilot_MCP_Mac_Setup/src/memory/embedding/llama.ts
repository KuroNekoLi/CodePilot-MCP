import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { access, mkdtemp, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { EmbeddingProvider } from "./provider.js";
import { EMBEDDING_BATCH_SIZE, EMBEDDING_NORMALIZATION_VERSION } from "./vector.js";

// Local operator configuration. Tool arguments and memory contents cannot
// supply executable paths, model paths, environment variables or CLI flags.
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const manifestSchema = z.strictObject({
  schema_version: z.literal(1),
  family: z.enum(["multilingual-e5-small", "bge-m3"]),
  revision: z.string().regex(/^[a-zA-Z0-9._:-]{1,80}$/u),
  runner_path: z.string().max(4096).refine(isAbsolute),
  runner_sha256: hash,
  model_path: z.string().max(4096).refine(isAbsolute),
  model_sha256: hash,
  model_license: z.literal("MIT"),
});
type Manifest = z.infer<typeof manifestSchema>;
type FileIdentity = { path: string; stamp: string };

async function readManifest(path: string) {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16_384) throw new Error("EMBEDDING_MANIFEST_INVALID");
    const buffer = Buffer.alloc(16_385);
    const bytes = (await handle.read(buffer, 0, buffer.length, 0)).bytesRead;
    if (bytes >= buffer.length) throw new Error("EMBEDDING_MANIFEST_INVALID");
    return manifestSchema.parse(JSON.parse(buffer.toString("utf8", 0, bytes)));
  } finally { await handle.close(); }
}

async function fileIdentity(path: string) {
  const canonical = await realpath(path);
  const info = await stat(canonical, { bigint: true });
  if (!info.isFile() || info.size > 4n * 1024n ** 3n) throw new Error("EMBEDDING_ARTIFACT_INVALID");
  return { path: canonical, stamp: [info.ino, info.dev, info.size, info.mtimeNs, info.ctimeNs].join(":") };
}

async function verifyArtifact(path: string, expected: string, previous: FileIdentity | undefined, signal: AbortSignal) {
  const identity = await fileIdentity(path);
  if (previous?.path === identity.path && previous.stamp === identity.stamp) return previous;
  const hash = createHash("sha256");
  const stream = createReadStream(identity.path, { signal, highWaterMark: 1024 * 1024 });
  for await (const bytes of stream) hash.update(bytes);
  const latest = await fileIdentity(path);
  if (hash.digest("hex") !== expected || latest.path !== identity.path || latest.stamp !== identity.stamp) {
    throw new Error("EMBEDDING_ARTIFACT_CHECKSUM_MISMATCH");
  }
  return identity;
}

function runCli(binary: string, args: string[], signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    signal.throwIfAborted();
    const env: NodeJS.ProcessEnv = { GGML_LOG_LEVEL: "error" };
    for (const name of ["SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP"]) {
      if (process.env[name]) env[name] = process.env[name];
    }
    const processHandle = spawn(binary, args, { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const abort = () => processHandle.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    processHandle.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) processHandle.kill("SIGKILL");
      else chunks.push(chunk);
    });
    processHandle.once("error", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("EMBEDDING_RUNNER_UNAVAILABLE"));
    });
    processHandle.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) { reject(signal.reason); return; }
      if (code !== 0 || bytes > 2 * 1024 * 1024) { reject(new Error("EMBEDDING_RUNNER_FAILED")); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("EMBEDDING_RUNNER_OUTPUT_INVALID")); }
    });
  });
}

function llamaProvider(manifest: Manifest): EmbeddingProvider {
  const isE5 = manifest.family === "multilingual-e5-small";
  let runner: FileIdentity | undefined;
  let model: FileIdentity | undefined;
  let active = false;
  const readArtifacts = async (signal: AbortSignal) => {
    runner = await verifyArtifact(manifest.runner_path, manifest.runner_sha256, runner, signal);
    await access(runner.path, constants.X_OK);
    model = await verifyArtifact(manifest.model_path, manifest.model_sha256, model, signal);
    const file = await open(model.path, "r");
    try {
      const header = Buffer.alloc(4);
      await file.read(header, 0, 4, 0);
      if (header.toString("ascii") !== "GGUF") throw new Error("EMBEDDING_ARTIFACT_INVALID");
    } finally { await file.close(); }
    return { runner: runner.path, model: model.path };
  };

  const embed = async (texts: readonly string[], role: "query" | "passage", signal: AbortSignal) => {
    if (active) throw new Error("EMBEDDING_PROVIDER_BUSY");
    if (!texts.length || texts.length > EMBEDDING_BATCH_SIZE || texts.some((text) => Buffer.byteLength(text) > 8_192)) {
      throw new Error("EMBEDDING_BATCH_INVALID");
    }
    active = true;
    let scratch: string | undefined;
    try {
      const paths = await readArtifacts(signal);
      scratch = await mkdtemp(join(tmpdir(), "codepilot-embedding-"));
      const input = join(scratch, "input");
      const separator = "<#codepilot-" + randomUUID() + "#>";
      await writeFile(input, texts.map((text) => (isE5 ? role + ": " : "") + text.replaceAll(separator, " ")).join(separator),
        { mode: 0o600, flag: "wx", signal });
      const options = ["--offline", "--model", paths.model, "--file", input, "--embd-separator", separator,
        "--embd-normalize", "2", "--embd-output-format", "array", "--ctx-size", "4096",
        "--batch-size", "4096", "--ubatch-size", "4096", "--n-gpu-layers", "0"];
      // llama-embedding build 12359 emits the JSON array via its logging path;
      // --log-disable suppresses stdout as well. stderr remains discarded by runCli.
      if (isE5) options.push("--pooling", "mean");
      const result = await runCli(paths.runner, options, signal);
      if (!Array.isArray(result) || result.length !== texts.length || result.some((row) =>
        !Array.isArray(row) || row.some((value) => typeof value !== "number" || !Number.isFinite(value)))) {
        throw new Error("EMBEDDING_RUNNER_OUTPUT_INVALID");
      }
      return result as number[][];
    } finally {
      try { if (scratch) await rm(scratch, { recursive: true, force: true }); }
      finally { active = false; }
    }
  };

  return {
    id: isE5 ? "intfloat/multilingual-e5-small" : "BAAI/bge-m3",
    modelRevision: manifest.revision + ":" + manifest.model_sha256 + ":" + manifest.runner_sha256.slice(0, 16),
    dimension: isE5 ? 384 : 1024,
    normalizeVersion: EMBEDDING_NORMALIZATION_VERSION,
    embedQuery: async (text, signal) => (await embed([text], "query", signal))[0]!,
    embedDocuments: (texts, signal) => embed(texts, "passage", signal),
    health: async (signal) => {
      try { await readArtifacts(signal); return { ready: true }; }
      catch { return { ready: false, reason: "EMBEDDING_ARTIFACT_UNAVAILABLE" }; }
    },
  };
}

export async function configuredEmbeddingProvider() {
  const path = process.env.CODEPILOT_MEMORY_EMBEDDING_MANIFEST;
  if (!path) return undefined;
  if (!isAbsolute(path) || !["darwin", "linux", "win32"].includes(process.platform)) throw new Error("EMBEDDING_MANIFEST_INVALID");
  try { return llamaProvider(await readManifest(path)); }
  catch { throw new Error("EMBEDDING_MANIFEST_INVALID"); }
}
