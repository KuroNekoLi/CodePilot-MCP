import Database from "better-sqlite3";
import { getApprovedProject, requireProjectWriteAccess } from "../../workspace/registry.js";
import { SEMANTIC_SCHEMA_VERSION } from "../migrations/semantic.js";
import { getDatabasePath, openDatabase } from "../tasks.js";
import { memoryVisibility, type VisibilityParams } from "../retrieval/policy.js";
import { memoryRevision } from "../retrieval/revision.js";
import { embeddingDeadline } from "./provider.js";
import { configuredEmbeddingProvider } from "./llama.js";
import { backfillEmbeddings, embeddingStatus, removeEmbeddingModel } from "./store.js";
import { purgeEmbeddingQueryCache } from "./search.js";

export async function getShadowState(db: Database.Database, visibility: VisibilityParams) {
  if (process.env.CODEPILOT_MEMORY_SEMANTIC !== "shadow") return { coverage: 0, reason: "SEMANTIC_DISABLED" };
  try {
    const provider = await configuredEmbeddingProvider();
    if (!provider) return { coverage: 0, reason: "SEMANTIC_PROVIDER_UNAVAILABLE" };
    const status = embeddingStatus(db, { ...visibility, historical: 0 }, provider);
    return { coverage: status.coverage, reason: "SEMANTIC_SHADOW_ONLY" };
  } catch {
    return { coverage: 0, reason: "SEMANTIC_PROVIDER_UNAVAILABLE" };
  }
}

export async function manageEmbeddings(projectId: string, action: "status" | "backfill" | "discard", signal?: AbortSignal) {
  const project = action==="status"?await getApprovedProject(projectId):await requireProjectWriteAccess(projectId);
  if (process.env.CODEPILOT_MEMORY_SEMANTIC !== "shadow") return { ready: false, reason: "SEMANTIC_DISABLED" };
  const provider = await configuredEmbeddingProvider();
  if (!provider) return { ready: false, reason: "SEMANTIC_PROVIDER_UNAVAILABLE" };
  const visibility = memoryVisibility(projectId, memoryRevision(project.canonical_root));
  if (action === "status") {
    const health = await embeddingDeadline(signal, 30_000, (signal) => provider.health(signal));
    if (!health.ready) return { ready: false, reason: health.reason ?? "SEMANTIC_PROVIDER_UNAVAILABLE" };
    let db: Database.Database;
    try { db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true, timeout: 5_000 }); }
    catch { return { ready: false, reason: "EMBEDDING_INDEX_UNAVAILABLE" }; }
    try {
      if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(SEMANTIC_SCHEMA_VERSION)) return { ready: false, reason: "EMBEDDING_INDEX_UNAVAILABLE" };
      const index = embeddingStatus(db, visibility, provider);
      return { ready: index.total > 0 && index.coverage === 1, model_id: provider.id, revision: provider.modelRevision, dimension: provider.dimension, index };
    } finally { db.close(); }
  }
  const db = openDatabase();
  try {
    if (action === "discard") {
      const removed = removeEmbeddingModel(db, projectId, provider);
      purgeEmbeddingQueryCache(projectId);
      return { removed };
    }
    return await backfillEmbeddings(db, visibility, provider, signal ? { signal } : {});
  } finally { db.close(); }
}
