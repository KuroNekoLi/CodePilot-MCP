export type EmbeddingProvider = {
  id: string;
  modelRevision: string;
  dimension: number;
  normalizeVersion: number;
  embedQuery(text: string, signal: AbortSignal): Promise<readonly number[]>;
  embedDocuments(texts: readonly string[], signal: AbortSignal): Promise<ReadonlyArray<readonly number[]>>;
  health(signal: AbortSignal): Promise<{ ready: boolean; reason?: string }>;
};

export function embeddingKey(projectId: string, provider: EmbeddingProvider) {
  const { id, modelRevision, dimension, normalizeVersion } = provider;
  if (!/^[a-zA-Z0-9._/-]{1,100}$/u.test(id) || !/^[a-zA-Z0-9._:-]{1,180}$/u.test(modelRevision) ||
      !Number.isInteger(dimension) || dimension < 1 || dimension > 2048 ||
      !Number.isInteger(normalizeVersion) || normalizeVersion < 1) throw new Error("EMBEDDING_PROVIDER_ID_INVALID");
  return { projectId, model: id, revision: modelRevision, dimension, version: normalizeVersion };
}

export async function embeddingDeadline<T>(signal: AbortSignal | undefined, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("EMBEDDING_CANCELLED"));
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("EMBEDDING_TIMEOUT")), timeoutMs);
  const stop = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) reject(controller.signal.reason);
    else controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    return await Promise.race([stop, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return run(controller.signal);
    })]);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
