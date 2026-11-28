import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { visibleMemorySql, type VisibilityParams } from "../retrieval/policy.js";
import { embeddingDeadline, embeddingKey, type EmbeddingProvider } from "./provider.js";
import { chunkMemory, EMBEDDING_BATCH_SIZE, encodeVector } from "./vector.js";

export const MAX_EMBEDDING_MEMORY_CANDIDATES = 2_048;
export const MAX_EMBEDDING_VECTOR_BYTES = 64 * 1024 * 1024;
const MAX_MODELS_PER_PROJECT = 3;
const MAX_ATTEMPTS = 3;
type Key = ReturnType<typeof embeddingKey>;
const modelKey = "project_id=@projectId AND model_id=@model AND model_revision=@revision AND normalization_version=@version";
const modelJoin = "j.project_id=m.project_id AND j.memory_id=m.id AND j.model_id=@model AND j.model_revision=@revision AND j.normalization_version=@version";
const jobKey = modelKey + " AND memory_id=@id";
const safeFailureClasses = new Set(["EMBEDDING_CANCELLED", "EMBEDDING_TIMEOUT", "EMBEDDING_PROVIDER_BUSY", "EMBEDDING_INVALID_VECTOR",
  "EMBEDDING_RUNNER_UNAVAILABLE", "EMBEDDING_RUNNER_FAILED", "EMBEDDING_RUNNER_OUTPUT_INVALID", "EMBEDDING_ARTIFACT_CHECKSUM_MISMATCH"]);

export function registerEmbeddingModel(db: Database.Database, projectId: string, provider: EmbeddingProvider) {
  const key = embeddingKey(projectId, provider);
  return db.transaction(() => {
    const existing = db.prepare(`SELECT dimension FROM memory_embedding_models WHERE ${modelKey}`).pluck().get(key);
    if (existing !== undefined) {
      if (existing !== provider.dimension) throw new Error("EMBEDDING_DIMENSION_MISMATCH");
      return false;
    }
    const count = db.prepare("SELECT count(*) FROM memory_embedding_models WHERE project_id=?").pluck().get(projectId) as number;
    if (count >= MAX_MODELS_PER_PROJECT) throw new Error("EMBEDDING_MODEL_LIMIT");
    db.prepare(`INSERT INTO memory_embedding_models VALUES(@projectId,@model,@revision,@version,@dimension,datetime('now'))`).run(key);
    db.prepare(`INSERT INTO embedding_jobs(project_id,memory_id,model_id,model_revision,normalization_version,status)
      SELECT @projectId,id,@model,@revision,@version,'pending' FROM memories
      WHERE project_id=@projectId AND status IN ('approved','active')`).run(key);
    return true;
  }).immediate();
}

export function removeEmbeddingModel(db: Database.Database, projectId: string, provider: EmbeddingProvider) {
  return db.prepare(`DELETE FROM memory_embedding_models WHERE ${modelKey}`).run(embeddingKey(projectId, provider)).changes > 0;
}

export function embeddingStatus(db: Database.Database, visibility: VisibilityParams, provider: EmbeddingProvider) {
  const key = embeddingKey(visibility.projectId, provider);
  const stats = db.prepare(`SELECT count(*) AS total,
    COALESCE(sum(j.status='ready' AND
      j.chunk_count = (SELECT count(*) FROM memory_embedding_chunks c WHERE c.project_id=j.project_id AND c.memory_id=j.memory_id
        AND c.model_id=j.model_id AND c.model_revision=j.model_revision AND c.normalization_version=j.normalization_version
        AND c.content_hash=j.content_hash AND c.dimension=@dimension) AND j.chunk_count > 0),0) AS ready,
    COALESCE(sum(j.status='failed'),0) AS failed,
    COALESCE(sum(j.chunk_count),0) AS chunks
    FROM memories m LEFT JOIN embedding_jobs j ON ${modelJoin} WHERE ${visibleMemorySql}`)
    .get({ ...visibility, ...key }) as { total: number; ready: number; failed: number; chunks: number };
  return { ...stats, coverage: stats.total ? stats.ready / stats.total : 0 };
}

function claimJobs(db: Database.Database, visibility: VisibilityParams, key: Key, now: number, limit: number, timeoutMs: number) {
  return db.transaction(() => {
    const jobs = db.prepare(`SELECT m.id,m.title,m.body,j.attempts FROM embedding_jobs j JOIN memories m ON ${modelJoin}
      WHERE ${visibleMemorySql} AND m.status IN ('approved','active') AND j.status IN ('pending','retry','running')
      AND j.next_attempt <= @now AND j.attempts < @maxAttempts
      ORDER BY j.next_attempt,m.id LIMIT @limit`).all({ ...visibility, ...key, now, maxAttempts: MAX_ATTEMPTS, limit }) as
      Array<{ id: string; title: string; body: string; attempts: number }>;
    db.prepare(`UPDATE embedding_jobs SET status='failed', lease=NULL, last_error_class='EMBEDDING_LEASE_EXPIRED'
      WHERE ${modelKey} AND status='running' AND next_attempt<=@now AND attempts>=@maxAttempts`)
      .run({ ...key, now, maxAttempts: MAX_ATTEMPTS });
    const update = db.prepare(`UPDATE embedding_jobs SET status='running', attempts=attempts+1, next_attempt=@expires, lease=@lease WHERE ${jobKey}`);
    return jobs.map((job) => {
      const lease = randomUUID();
      // Allow the other bounded jobs in this batch to finish before reclaiming.
      update.run({ ...key, id: job.id, expires: now + Math.max(30_000, limit * timeoutMs * 2 + 5_000), lease });
      return { ...job, lease };
    });
  }).immediate();
}

export async function backfillEmbeddings(db: Database.Database, visibility: VisibilityParams, provider: EmbeddingProvider, options: {
  limit?: number; timeoutMs?: number; signal?: AbortSignal; now?: () => number;
} = {}) {
  const limit = options.limit ?? 4;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const now = options.now ?? Date.now;
  if (!Number.isInteger(limit) || limit < 1 || limit > 16 || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("EMBEDDING_BATCH_INVALID");
  }
  const currentVisibility = { ...visibility, historical: 0 };
  const health = await embeddingDeadline(options.signal, timeoutMs, (signal) => provider.health(signal));
  if (!health.ready) throw new Error("EMBEDDING_PROVIDER_UNAVAILABLE");
  const key = embeddingKey(visibility.projectId, provider);
  registerEmbeddingModel(db, key.projectId, provider);
  const jobs = claimJobs(db, currentVisibility, key, now(), limit, timeoutMs);
  let completed = 0;
  let retry = 0;
  let failed = 0;
  let skipped = 0;
  const isLeased = db.prepare(`SELECT 1 FROM embedding_jobs WHERE ${jobKey} AND status='running' AND lease=@lease`);
  const insert = db.prepare(`INSERT INTO memory_embedding_chunks VALUES(@projectId,@id,@chunk,@model,@revision,@version,@hash,@dimension,@vector,datetime('now'))`);
  const ready = db.prepare(`UPDATE embedding_jobs SET status='ready',next_attempt=0,lease=NULL,content_hash=@hash,
    last_error_class=NULL,chunk_count=@chunks WHERE ${jobKey} AND lease=@lease`);
  const fail = db.prepare(`UPDATE embedding_jobs SET status=@status, next_attempt=@next, lease=NULL, last_error_class=@error,
    attempts=attempts-@refund WHERE ${jobKey} AND lease=@lease`);
  for (const job of jobs) {
    const params = { ...key, id: job.id, lease: job.lease };
    try {
      const { contentHash, chunks } = chunkMemory(job.title, job.body, provider.normalizeVersion);
      const vectors = await embeddingDeadline(options.signal, timeoutMs, async (signal) => {
        const result: Buffer[] = [];
        for (let i = 0; i < chunks.length; i += EMBEDDING_BATCH_SIZE) {
          signal.throwIfAborted();
          const batch = chunks.slice(i, i + EMBEDDING_BATCH_SIZE);
          const generated = await provider.embedDocuments(batch, signal);
          if (generated.length !== batch.length) throw new Error("EMBEDDING_INVALID_VECTOR");
          result.push(...generated.map((vector) => encodeVector(vector, provider.dimension)));
        }
        return result;
      });
      const written = db.transaction(() => {
        if (!isLeased.get(params)) return false;
        for (const [chunk, vector] of vectors.entries()) insert.run({ ...params, chunk, vector, hash: contentHash });
        ready.run({ ...params, hash: contentHash, chunks: vectors.length });
        return true;
      }).immediate();
      written ? completed++ : skipped++;
    } catch (error) {
      const code = error instanceof Error && safeFailureClasses.has(error.message) ? error.message : "EMBEDDING_INDEX_FAILED";
      const cancel = code === "EMBEDDING_CANCELLED";
      const terminal = !cancel && job.attempts + 1 >= MAX_ATTEMPTS;
      const result = fail.run({ ...params, status: terminal ? "failed" : "retry", refund: Number(cancel),
        next: terminal ? 0 : now() + (cancel ? 0 : 1_000 * 2 ** job.attempts), error: code });
      if (!result.changes) skipped++;
      else terminal ? failed++ : retry++;
    }
  }
  return { completed, retry, failed, skipped, index: embeddingStatus(db, currentVisibility, provider) };
}
