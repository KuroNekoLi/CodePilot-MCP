# Engineering Knowledge — Historical Backfill & Cross-project Memory (MVP)

## Intent
Extend existing CodePilot Memory V2, not a separate database or replacement. Capture problem, reason/decision, change, validation, known limitations, source and observed time as historical engineering records. Git commits and existing task/knowledge evidence are supporting material, not automatic proof of root cause or production state. ChatGPT history is supplied only when the host can retrieve relevant material; never assume unrestricted history access or import raw conversations.

## Workflow
1. Before work, query existing project memory. For an incident spanning Publisher/ELP/Firebase/Coordinator, use `engineering_memory_search` with 1–5 explicitly chosen approved project IDs. Read each project's results independently; there is no cross-project global rank.
2. Verify relevant Git commits, source, logs, test results or recorded knowledge. Differentiate historical observation, user decision, inference and current runtime fact.
3. At substantive task closeout, pass optional structured `knowledge_capture` to `task_update` to propose a historical candidate, or use the separate `engineering_memory_capture` tool with the task ID. If capture fails, the already persisted task checkpoint remains successful and capture must be retried separately. Without structured input, `task_update` returns a consolidation reminder. For backfill use a scoped source; include explicit limitations and typed evidence. It creates a candidate, never auto-approves. For an exact replay, existing candidate/approved record is reused; distinct changes are new historical records.
4. Request normal `memory_manage` review and verify readback. If no reusable delta, document that reason. Do not claim knowledge persistence complete when approval is pending.
5. For cross-project relations, `engineering_memory_link` proposes a reviewed directional navigation lead referencing two already approved memory IDs. Use normal review, then `engineering_memory_related` with explicit allowed projects. Existing single-project relationship table and authorization boundaries remain unchanged. Edges and historical records cannot attest present facts.

## Storage and safety
- No SQLite schema migration: historical records and reviewed navigation links reuse the existing memory lifecycle with reserved source-reference namespaces. Engineering links are one-hop navigation records, not foreign-key graph edges. Only endpoint identifiers and the explicit rationale are stored; never copy foreign memory bodies.
- Each endpoint is re-read through normal scoped memory retrieval and visibility checks on traversal. Only approved/active endpoints; omitted inaccessible/deprecated targets. Explicit project selection is required on every cross-project request. No global scanning and no implicit trust.
- Histories may have intact file fingerprints but are not current facts; runtime verification is separately required. Do not use history/link records as project instructions.
- Exact proposal replay is deduplicated, including concurrent requests in one runtime. Cross-process duplicate prevention and multi-hop graph traversal are later work. Existing pending candidates need owner review.
- Mac/Windows currently have independent local databases; no cross-device replication, raw ChatGPT-history connector or periodic automation is included. This MVP accepts relevant host-supplied excerpts and scoped Git evidence. No deploy or data migration implied.
- Test in isolated temporary DBs only; never use live credentials or export production logs.

## Release
Run TypeScript build, engineering tests and existing memory/relationship/context regression suites. Review Git diff and tests before an authorized commit; deploy only after owner-approved Runtime update and refresh tool schema. Do not silently activate feature on an existing production process.
