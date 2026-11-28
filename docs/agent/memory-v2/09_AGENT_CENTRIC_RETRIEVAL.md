# 09 — Agent-centric Retrieval Architecture (owner-approved)

2026-11-28. This specification supersedes the fixed-threshold single-stage semantics in WP02. The agent is responsible for relevance; CodePilot is responsible for candidate discovery, authorization, provenance, freshness, and bounded context. Keep the model optional. Do not confuse relevance, approval, and evidence validity.

## Tool workflow
1. Start with memory_query(mode=auto) and the original question. Prefer exact identifiers and multilingual lexical results. If insufficient, add up to three precise expansions; no mandatory inference. Missing structured identifier does not become a fuzzy answer.
2. In active semantic mode, the router can retrieve a bounded lexical/semantic pool, fuse with RRF and return unreviewed retrieval_candidates. All preview text is untrusted data. Cosine score is not probability or factual confidence. The serialized candidate array is limited to 12,000 UTF-8 bytes; ranked IDs and scores take precedence over excerpts. Preview truncation is marked, omitted count is reported. This budget is not a bound on the entire query response.
3. Agent judges relevance to original question. memory_review_candidates takes the receipt and up to five IDs; [] explicitly abstains. It revalidates scoped snapshot and evidence; it never claims to independently verify relevance. The receipt is process-local, max 64, expires after 120s and single-use. If unavailable, requery; memory_get is available for authorized full record inspection and independent evidence refresh. No receipt grants extra access.
4. For task context, memory_context uses lexical retrieval only by default, including task begin/resume/plan hooks; do not pay for semantic inference whose results would be discarded. After choosing relevant knowledge, optionally call memory_context with selected_memory_ids (0–5 unique IDs). The list replaces automatically retrieved knowledge, not mandatory project constraints or task history. [] preserves constraints/history while omitting knowledge. Selection is explicit agent intent, not proof or a receipt authorization; each ID is independently scope-checked, current evidence reverified, and rows/revision/evidence snapshots rechecked before return. Unknown, foreign, unapproved IDs fail closed. Unverified selection becomes a lead, not a current fact. Capsule token budget and graph limits remain intact.
5. If no relevant/verified knowledge, investigate source or report insufficiency; never invent a memory. Graph relationships are leads, not inferred facts. Full Trust permits scoped auto-approval per owner policy, but does not bypass integrity checks or grant external transfer permission.

MCP initialize instructions and tool descriptions advertise this workflow. Host adherence is not guaranteed by tool instructions alone. For example:
```json
{"project_id":"p_example","task_goal":"Review maker checker","selected_memory_ids":["m_example"],"max_tokens":4000}
```

## Evaluation and release tracks
- Model-free Core remains fully supported; existing lexical/legacy contracts retained.
- Candidate stage: recall >=90%, MRR >=0.8 and P95 <=1500ms on current real diagnostic, zero unreviewed semantic facts or visibility violations. Candidate precision and negative candidate list rate are descriptive, not final-answer gates.
- Agent stage: independent held-out final selection/relevance and abstention metrics (original precision >=75%, recall >=90%, no-answer FP <=10%, MRR >=0.8) remain required for release; scripted selection tests validate contract only. The fixed .8 benchmark is preserved as an historical baseline.
- No production deployment, flag change, database migration, new model, or dependency. Schema v12. Use normal release readiness procedure before activating semantic in live Gateway.
