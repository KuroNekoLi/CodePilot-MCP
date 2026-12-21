import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { remoteConfig } from "../coordinator/bbc-client.js";
import {
  listAuthenticSources, discoverAuthentic, requestAuthentic,
  claimAuthentic, authenticStatus, runAuthenticStage, readAuthenticSegments,
} from "./authentic-agent.js";

const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const level = z.enum(["A1", "A2", "B1", "B2", "C1", "C2"]);
const stage = z.enum(["DISCOVERY", "SOURCE_VALIDATION", "MEDIA_ACQUISITION",
  "TRANSCRIPT_ACQUISITION", "ALIGNMENT", "SUBTITLE_GENERATION", "SUBTITLE_REVIEW",
  "LEARNING_CONTENT_GENERATION", "CONTENT_VALIDATION", "PUBLICATION"]);
const review = z.strictObject({
  approved: z.literal(true),
  reviewer: z.string().trim().min(1).max(120),
  notes: z.string().trim().min(1).max(2000),
});
const result = (data: Record<string, unknown>) =>
  ({ content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data });

function config() {
  const value = remoteConfig();
  if (!value) throw Error("AUTHENTIC_COORDINATOR_REQUIRED");
  return value;
}
async function guard(fn: () => Promise<unknown>) {
  try {
    return result(await fn() as Record<string, unknown>);
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
      ? error.message : "AUTHENTIC_RECONCILE_REQUIRED";
    return { ...result({ code }), isError: true };
  }
}

/** Authentic (non-YouTube) source tools for local MCP agents (dots etc.).
 * Same contract as the Muse gateway authentic_* tools. */
export function registerAuthenticContent(server: McpServer) {
  server.registerTool("authentic_source_list", {
    title: "List authentic (non-YouTube) sources",
    description: "List authentic RSS/direct-audio sources with topics, CEFR levels, rights status and agent_usable. Filter by topic (science, history, business, culture, stories...) or level. Only agent_usable sources may be used; rights-unconfirmed sources are catalog-only.",
    inputSchema: z.strictObject({ topic: z.string().trim().min(1).max(40).optional(), level: level.optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async input => guard(() => listAuthenticSources(config(), input.topic, input.level)));

  server.registerTool("authentic_discover", {
    title: "Discover episodes from an authentic source",
    description: "Fetch the official RSS feed of an agent_usable authentic source and list episodes (index 0 = latest). Skip episodes crediting third parties (AP/Reuters/AFP/music).",
    inputSchema: z.strictObject({ source_id: requestId, limit: z.number().int().min(1).max(100).default(20) }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async input => guard(() => discoverAuthentic(config(), input.source_id, input.limit)));

  server.registerTool("authentic_request", {
    title: "Create authentic material job from a source episode",
    description: "Create an authentic-content-v1 job from a chosen episode (selection latest/oldest, index, or external_id from authentic_discover) and claim its DISCOVERY lease. Then run stages with authentic_stage_run. Reuse request_id on retries.",
    inputSchema: z.strictObject({
      request_id: requestId, source_id: requestId, level,
      agent_slot: z.number().int().min(1).max(5).default(1),
      lease_ms: z.number().int().min(30000).max(3600000).default(3600000),
      selection: z.enum(["latest", "oldest"]).optional(),
      index: z.number().int().min(0).max(499).optional(),
      external_id: z.string().min(1).max(1024).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async input => guard(() => requestAuthentic(config(), input)));

  server.registerTool("authentic_claim", {
    title: "Claim authentic material job",
    description: "Claim an authentic job by job_key after lease release or stage advance. Specify expected_stage. Reuse request_id after an uncertain result.",
    inputSchema: z.strictObject({
      request_id: requestId, job_key: z.string().min(1).max(200),
      agent_slot: z.number().int().min(1).max(5).default(1),
      lease_ms: z.number().int().min(30000).max(3600000).default(3600000),
      expected_stage: stage.optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => guard(() => claimAuthentic(config(), input)));

  server.registerTool("authentic_status", {
    title: "Read authentic job status",
    description: "Read an authentic job you own, using its live fencing token.",
    inputSchema: z.strictObject({ job_id: requestId, fencing_token: z.number().int().positive() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => guard(() => authenticStatus(config(), input.job_id, input.fencing_token)));

  server.registerTool("authentic_segments", {
    title: "Read authentic transcript/aligned segments",
    description: "Read transcript segments (before ALIGNMENT, overlaps_previous flags) or aligned segments (after ALIGNMENT) for a leased authentic job. Use to review ASR text, choose segment_indices, and prepare translations. Claim first with authentic_claim; paginate offset/limit.",
    inputSchema: z.strictObject({
      job_id: requestId, fencing_token: z.number().int().positive(),
      offset: z.number().int().min(0).max(20000).default(0),
      limit: z.number().int().min(1).max(1000).default(200),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async input => guard(() => readAuthenticSegments(config(), input)));

  server.registerTool("authentic_stage_run", {
    title: "Run one authentic pipeline stage",
    description: "Claim by job_key and run exactly one authentic stage locally: DISCOVERY, SOURCE_VALIDATION (review confirms per-episode third-party screening), MEDIA_ACQUISITION, TRANSCRIPT_ACQUISITION (ASR), ALIGNMENT, SUBTITLE_GENERATION (translations: one Traditional Chinese line per segment), SUBTITLE_REVIEW, LEARNING_CONTENT_GENERATION (learning_document_json), CONTENT_VALIDATION (manifest + server native validation), PUBLICATION (category + review_evidence; server-owned publish). Stage completion releases the lease; repeat for the next stage until COMPLETED readback.",
    inputSchema: z.strictObject({
      request_id: requestId, job_key: z.string().min(1).max(200),
      agent_slot: z.number().int().min(1).max(5).default(1),
      lease_ms: z.number().int().min(30000).max(3600000).default(3600000),
      expected_stage: stage.optional(), job_id: requestId.optional(), fencing_token: z.number().int().positive().optional(), review: review.optional(),
      translations: z.array(z.string().trim().min(1).max(500)).min(1).max(20000).optional(),
      learning_document_json: z.string().min(2).max(2000000).optional(),
      category: z.string().trim().min(1).max(80).optional(),
      review_evidence: z.string().trim().min(12).max(2000).optional(),
      segment_indices: z.array(z.number().int().min(0)).min(1).max(20000).optional(),
      omission_reason: z.string().trim().min(1).max(1000).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async input => guard(() => runAuthenticStage(config(), {
    request_id: input.request_id, job_key: input.job_key, agent_slot: input.agent_slot,
    lease_ms: input.lease_ms, expected_stage: input.expected_stage, job_id: input.job_id, fencing_token: input.fencing_token, review: input.review,
    translations: input.translations,
    learningDocument: input.learning_document_json ? Buffer.from(input.learning_document_json) : undefined,
    category: input.category, reviewEvidence: input.review_evidence,
    segmentIndices: input.segment_indices, omissionReason: input.omission_reason,
  })));
}
