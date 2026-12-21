import { coordinatorRequest, getRemoteJob, type RemoteConfig } from "../coordinator/bbc-client.js";
import { authenticSourceSchema, assertAuthenticRights, type AuthenticSource } from "../coordinator/content-source.js";
import { discoverOfficialRss, processAuthenticStage, type AuthenticStageInput } from "./authentic-content.js";

/** Shared agent-facing authentic workflow helpers for the Muse gateway and the
 * local CodePilot MCP (dots etc.). The Coordinator stays the source of truth
 * for sources, jobs, leases, artifacts, receipts and publication. */

export interface AuthenticSourceView {
  source_id: string; name: string; adapter: string; topics: string[];
  target_levels: string[]; discovery: string; daily_quota: number;
  enabled: boolean; attribution: string; terms_url: string;
  rights_status: string; agent_usable: boolean; blocked_reason?: string | undefined;
  feed_url?: string | undefined; allowed_hosts?: string[]; rights_policy?: string | undefined;
  retention_days?: number | undefined;
}

export async function listAuthenticSources(config: RemoteConfig, topic?: string, level?: string) {
  const query = new URLSearchParams();
  if (topic) query.set("topic", topic);
  if (level) query.set("level", level);
  const suffix = query.size ? "?" + query.toString() : "";
  return coordinatorRequest<{ sources: AuthenticSourceView[]; content_publication_enabled: boolean }>(
    config, "/workflows/authentic-content-v1/sources" + suffix);
}

export function sourceFromView(view: AuthenticSourceView): AuthenticSource {
  return authenticSourceSchema.parse({
    sourceId: view.source_id, name: view.name, adapter: view.adapter,
    enabled: view.enabled, targetLevels: view.target_levels,
    discovery: view.discovery, retentionDays: view.retention_days ?? 365,
    dailyQuota: view.daily_quota, rightsPolicy: view.rights_policy ?? "review_required",
    topics: view.topics, feedUrl: view.feed_url, allowedHosts: view.allowed_hosts,
    attribution: view.attribution, termsUrl: view.terms_url,
    rightsStatus: view.rights_status,
  });
}

async function usableSource(config: RemoteConfig, sourceId: string): Promise<AuthenticSource> {
  const { sources } = await listAuthenticSources(config);
  const view = sources.find(s => s.source_id === sourceId);
  if (!view) throw Error("CONTENT_SOURCE_NOT_FOUND");
  const source = sourceFromView(view);
  assertAuthenticRights(source);
  return source;
}

export async function discoverAuthentic(config: RemoteConfig, sourceId: string, limit = 20) {
  const source = await usableSource(config, sourceId);
  const candidates = await discoverOfficialRss(source);
  return {
    source_id: sourceId, attribution: source.attribution, terms_url: source.termsUrl,
    candidates: candidates.slice(0, Math.min(Math.max(limit, 1), 100)).map((c, index) => ({
      index, external_id: c.externalId, title: c.title, published_at: c.publishedAt,
      mime_type: c.mimeType, declared_bytes: c.declaredBytes, source_url: c.sourceUrl,
    })),
  };
}

export async function requestAuthentic(config: RemoteConfig, input: {
  request_id: string; source_id: string; level: string; agent_slot?: number | undefined;
  lease_ms?: number | undefined; selection?: "latest" | "oldest" | undefined; index?: number | undefined; external_id?: string | undefined;
}) {
  const source = await usableSource(config, input.source_id);
  const candidates = await discoverOfficialRss(source);
  if (!candidates.length) throw Error("CONTENT_SOURCE_NO_CANDIDATES");
  const candidate = input.external_id
    ? candidates.find(c => c.externalId === input.external_id)
    : candidates[input.index ?? (input.selection === "oldest" ? candidates.length - 1 : 0)];
  if (!candidate) throw Error("CONTENT_SOURCE_CANDIDATE_NOT_FOUND");
  if (candidate.title.length > 80) throw Error("TITLE_TOO_LONG_FOR_ELP_INDEX");
  return coordinatorRequest(config, "/workflows/authentic-content-v1/requests", {
    method: "POST",
    body: JSON.stringify({
      request_id: input.request_id, source_id: input.source_id, level: input.level,
      agent_slot: input.agent_slot ?? 1, lease_ms: input.lease_ms ?? 3600000, candidate,
    }),
  });
}

export async function claimAuthentic(config: RemoteConfig, input: {
  request_id: string; job_key?: string | undefined; agent_slot?: number | undefined; lease_ms?: number | undefined; expected_stage?: string | undefined;
}) {
  return coordinatorRequest(config, "/workflows/authentic-content-v1/jobs/claim", {
    method: "POST", headers: { "idempotency-key": input.request_id },
    body: JSON.stringify({
      ...(input.job_key ? { job_key: input.job_key } : {}),
      agent_slot: input.agent_slot ?? 1, lease_ms: input.lease_ms ?? 3600000,
      ...(input.expected_stage ? { allowed_stages: [input.expected_stage] } : {}),
    }),
  });
}

export async function authenticStatus(config: RemoteConfig, jobId: string, fencingToken: number) {
  const { job } = await getRemoteJob(config, jobId, fencingToken);
  return { job };
}

/** Claim (by job_key when given) then run exactly one stage locally. Stage
 * completion releases the lease; call again for the next stage. */
export async function runAuthenticStage(config: RemoteConfig, input: {
  request_id: string; job_key: string; agent_slot?: number | undefined; lease_ms?: number | undefined;
  expected_stage?: string | undefined; job_id?: string | undefined; fencing_token?: number | undefined;
} & AuthenticStageInput) {
  let job: Record<string, unknown>;
  if (input.job_id && input.fencing_token) {
    job = (await getRemoteJob(config, input.job_id, input.fencing_token)).job as Record<string, unknown>;
  } else {
    const claimed = await claimAuthentic(config, input) as { job: Record<string, unknown> | null };
    if (!claimed.job) throw Error("CONTENT_JOB_NOT_CLAIMABLE");
    job = claimed.job;
  }
  const checkpoint = job.checkpoint as Record<string, unknown>;
  const identity = checkpoint.content_identity as Record<string, unknown>;
  const source = await usableSource(config, String(identity.sourceId));
  try {
    const result = await processAuthenticStage(config, source, String(job.job_id), Number(job.fencing_token), input);
    return { job_id: job.job_id, stage: job.stage, result };
  } catch (error) {
    // Release the lease so a corrected retry can claim immediately.
    await coordinatorRequest(config, "/jobs/" + encodeURIComponent(String(job.job_id)) + "/lease/release",
      { method: "POST", body: JSON.stringify({ fencing_token: Number(job.fencing_token) }) }).catch(() => {});
    throw error;
  }
}
