# Cross-Repository Graph Routing — v1

## Contract

For call_chain, impact, and enterprise_trace, code_intelligence_plan resolves a bounded association of independently approved project IDs from the owner-local graph-routing.json. It advertises code_intelligence_route when the group exists. Memory/ordinary symbol/simple edit intents do not auto-discover groups. The plan remains advisory, and standalone providers remain preferred where configured and usable. The new managed CLI is an explicit owner-configured alternative; it never masquerades as the standalone GitNexus MCP.

Call code_intelligence_route once with primary project_id, intent, a concise query (maximum 300 characters), and optional per-project exact symbol/path anchors. No related_project_ids are required for owner-configured groups. Query and context run locally, each repository independently. Results contain bounded tracked-file discovery leads; exact context verifies the requested file and symbol before/after, with source SHA-256. If an index/provider/query fails or returns no validated path, use the scoped native Git literal-search fallback for that repository. An empty result is not proof of absence. Impact is bounded discovery/context, not exhaustive transitive blast radius. No cross-repository edge, BPMN dispatch, deployed artifact, or Oracle runtime claim is verified by the router.

## Owner configuration

File: CODEPILOT_DATA_DIR/graph-routing.json (default ~/.codepilot-mcp/graph-routing.json).
Only regular owner-private files (0600, canonical, no hardlinks/symlinks, max 64 KiB) are accepted on POSIX. Set version=1, runtime.node and runtime.cli to pinned canonical executable/artifact paths, runtime.cli_sha256 to the exact CLI digest, and groups[] entries with a unique name and 2–5 members. Every member contains project_id, canonical root, expected branch. For a decompiled artifact, add parent_jar.path, sha256 and snapshot_head. No MCP tool can edit or expand this config. Do not commit owner-private paths, IDs or enterprise data. An owner must update pins when installing a new provider or replacing a JAR snapshot.

## Freshness and boundaries

Require matching branch/commit/root, no in-progress index update, zero indexed embeddings, clean tracked worktree, CLI runner identity current and provider status up-to-date. Existing untracked files are explicitly disclosed and graph leads are not facts; for artifact snapshots require a fully clean worktree and pinned snapshot commit and parent JAR SHA-256. Do not delete or ignore existing untracked files to pass the gate. Stale snapshots or provider changes fail closed. Validate each returned path against its own approved project and tracked Git files. Recheck revision, trust revision, source fingerprint (exact context), configuration fingerprint, and provider state before returning. Results are bounded and redacted; no source body is requested. CLI subprocesses have per-project/overall deadlines and revocation cancellation. The runtime requests load-only extensions, disables HTTP embedding settings and rejects nonzero/unknown embedding metadata. This is not an OS network sandbox; only use approved local providers. No indexing, external publish, Oracle execution or source modification is performed by the route.

## Validation

Fixture suite covers associations, exact and natural query, invalid cross-project anchors, returned path escape, untracked vs tracked changes, stale parent JAR, private config mode and no-embedding policy. Actual isolated stdio MCP uses existing GBP and BAR graphs, pinned Node/GitNexus and cloned authorization metadata; no live data-store mutation by tests. First exact dual probe: 10.923s, both repositories returned graph leads. First automatic no-anchor query WorkflowActiveTaskCompleteService: 9.873s, BAR returned two definitions; GBP no validated graph paths and native fallback returned zero files. Not a claim of cross-system call-chain proof.

Final isolated regression: 194 tests, 180 passed, 0 failed, 14 Oracle-specific skips, exit 0 (130.968 seconds). Final real-index stdio MCP: exact dual query 16.485 seconds, both graph leads and BAR JAR verified; automatic query 10.962 seconds, BAR two definitions and GBP explicit empty source fallback. Tested source files match release files byte-for-byte. Production acceptance is separate from these isolated results.
