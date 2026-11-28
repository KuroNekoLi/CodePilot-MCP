import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { normalizeText } from "../retrieval/normalize.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { visibleMemorySql, type VisibilityParams } from "../retrieval/policy.js";
import type { LexicalHit } from "../retrieval/search.js";
import { embeddingDeadline, embeddingKey, type EmbeddingProvider } from "./provider.js";
import { MAX_EMBEDDING_MEMORY_CANDIDATES, MAX_EMBEDDING_VECTOR_BYTES, embeddingStatus } from "./store.js";
import { encodeVector, vectorSimilarity } from "./vector.js";

export type SemanticHit = { id: string; similarity: number };
const queryCache = new Map<string, { project: string; vector: Buffer; expires: number }>();
const MAX_CACHE = 64;
const CACHE_TTL_MS = 30_000;
const inFlight = new Map<string,{project:string;invalidated:boolean}>();

export function purgeEmbeddingQueryCache(projectId: string) {
  for (const [key, entry] of queryCache) if (entry.project === projectId) queryCache.delete(key);
  for (const entry of inFlight.values()) if(entry.project===projectId)entry.invalidated=true;
}

export async function embedSearchQuery(projectId: string, provider: EmbeddingProvider, query: string, signal?: AbortSignal, timeoutMs = 1_250) {
  const identity = embeddingKey(projectId, provider);
  const text = normalizeText(scrubMemoryText(query));
  if (!text || Buffer.byteLength(text) > 1_600) throw new Error("EMBEDDING_QUERY_INVALID");
  // Suppress provider use for potentially sensitive query material.
  if (scrubMemoryText(query) !== query) throw new Error("EMBEDDING_QUERY_SENSITIVE");
  const hash = createHash("sha256").update(JSON.stringify([identity, text])).digest("hex");
  const cached = queryCache.get(hash);
  if (cached && cached.expires > Date.now()) return Buffer.from(cached.vector);
  queryCache.delete(hash);
  if (inFlight.size >= 2 || inFlight.has(hash)) throw new Error("EMBEDDING_PROVIDER_BUSY");
  const flight={project:projectId,invalidated:false};
  inFlight.set(hash,flight);
  try {
    const vector = await embeddingDeadline(signal, timeoutMs, async (signal) => {
      const health = await provider.health(signal);
      if (!health.ready) throw new Error("EMBEDDING_PROVIDER_UNAVAILABLE");
      return encodeVector(await provider.embedQuery(text, signal), provider.dimension);
    });
    if(!flight.invalidated)queryCache.set(hash, { project: projectId, vector, expires: Date.now() + CACHE_TTL_MS });
    while (queryCache.size > MAX_CACHE) queryCache.delete(queryCache.keys().next().value!);
    return Buffer.from(vector);
  } finally { inFlight.delete(hash); }
}

export function searchSemantic(db: Database.Database, visibility: VisibilityParams, provider: EmbeddingProvider, query: Buffer, options: {
  minSimilarity?: number; topK?: number; now?: () => number; timeBudgetMs?: number;
} = {}) {
  const key = embeddingKey(visibility.projectId, provider);
  const minSimilarity = options.minSimilarity ?? 0.8;
  const topK = options.topK ?? 40;
  const now = options.now ?? (() => performance.now());
  const timeBudgetMs = options.timeBudgetMs ?? 100;
  if (!Number.isInteger(topK) || topK < 1 || topK > 50 || !Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1 ||
      !Number.isFinite(timeBudgetMs) || timeBudgetMs < 1 || timeBudgetMs > 500) throw new Error("EMBEDDING_SEARCH_BUDGET_INVALID");
  return db.transaction(() => {
    const currentVisibility = { ...visibility, historical: 0 };
    const status = embeddingStatus(db, currentVisibility, provider);
    if (!status.total || status.ready !== status.total) return { hits: [], coverage: status.coverage, reason: "SEMANTIC_INDEX_INCOMPLETE" };
    if (status.total > MAX_EMBEDDING_MEMORY_CANDIDATES || status.chunks * provider.dimension * 4 > MAX_EMBEDDING_VECTOR_BYTES) {
      return { hits: [], coverage: status.coverage, reason: "SEMANTIC_INDEX_BUDGET_EXCEEDED" };
    }
    const begun = now();
    const rows = db.prepare(`SELECT m.id,c.vector FROM memory_embedding_chunks c
      JOIN embedding_jobs j ON c.project_id=j.project_id AND c.memory_id=j.memory_id AND c.model_id=j.model_id
        AND c.model_revision=j.model_revision AND c.normalization_version=j.normalization_version AND c.content_hash=j.content_hash
      JOIN memories m ON m.id=c.memory_id AND m.project_id=c.project_id
      WHERE c.project_id=@projectId AND c.model_id=@model AND c.model_revision=@revision
        AND c.normalization_version=@version AND c.dimension=@dimension AND j.status='ready' AND ${visibleMemorySql}
      ORDER BY m.id,c.chunk_id`).iterate({ ...currentVisibility, ...key }) as Iterable<{ id: string; vector: Buffer }>;
    const best = new Map<string, { first: number; second: number | null }>();
    let seen = 0;
    for (const { id, vector } of rows) {
      if ((seen++ & 15) === 0 && now() - begun > timeBudgetMs) {
        return { hits: [], coverage: status.coverage, reason: "SEMANTIC_SCAN_TIMEOUT" };
      }
      const similarity = vectorSimilarity(query, vector);
      const prior = best.get(id);
      if (!prior) best.set(id, { first: similarity, second: null });
      else if (similarity > prior.first) best.set(id, { first: similarity, second: prior.first });
      else prior.second = Math.max(prior.second ?? -1, similarity);
    }
    if (now() - begun > timeBudgetMs) return { hits: [], coverage: status.coverage, reason: "SEMANTIC_SCAN_TIMEOUT" };
    const hits = [...best].map(([id, { first, second }]) => ({ id, similarity: second === null ? first : first * .9 + second * .1 }))
      .filter(({ similarity }) => similarity >= minSimilarity)
      .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id))
      .slice(0, topK);
    return { hits, coverage: status.coverage };
  })();
}

export function fuseMemoryRanks(lexical: LexicalHit[], semantic: SemanticHit[], limit: number, weights = { lexical: 1, semantic: 1 }) {
  const byId = new Map<string, { id: string; score: number; exact: boolean; lexicalRank: number }>();
  for (const [index, hit] of lexical.entries()) {
    byId.set(hit.id, { id: hit.id, score: weights.lexical / (61 + index), exact: hit.match_kind === "exact_identifier", lexicalRank: index });
  }
  for (const [index, hit] of semantic.entries()) {
    const prior = byId.get(hit.id) ?? { id: hit.id, score: 0, exact: false, lexicalRank: Number.MAX_SAFE_INTEGER };
    byId.set(hit.id, { ...prior, score: prior.score + weights.semantic / (61 + index) });
  }
  return [...byId.values()].sort((a, b) => Number(b.exact) - Number(a.exact)
    || (a.exact && b.exact ? a.lexicalRank - b.lexicalRank : b.score - a.score)
    || a.lexicalRank - b.lexicalRank || a.id.localeCompare(b.id)).slice(0, limit);
}
