# Memory V2 release preparation and rollback — WP10.6

Status 2026-11-28: Memory V2 Core is live on the Mac Gateway after owner approval. The backup and rollback sequence below remains the procedure for future cutovers. GitNexus refresh and staged Serena checks are recorded in the progress handoff. Oracle live verification and semantic retrieval quality remain separate gates.

## Verified
- Live schema 1–6, 99 memories, 56 evidence, 196 memory events, 2 tasks, 6 task events. quick_check ok, FK zero. Owner mode too broad (0644); require owner-only data directory/database/sidecars at cutover. No live DB mutation.
- Checked online backup (2,703,360 bytes) and SHA-256 validated recovery stage kept locally. A disposable copy of that stage migrated to versions 1–6,9–12 (7/8 remain lazy), 97 eligible records indexed. Every original column/row in the five existing authoritative tables matched SHA-256. New derived indexes clean; all health checks zero and ready=true. Live schema/counts unchanged. Backup is historical; make a fresh checked backup at actual cutover.
- Build, 89 existing regression tests, 12 launcher tests pass. No additional test cases. Launcher now explicitly allows and validates Memory feature flags and local absolute model manifest. Actual installed runtime not replaced or attested.
- Enterprise source discovery on actual Java and TS queries succeeded in <0.7s; scoped native references 150 capped candidates in ~0.67s. Candidate only, not semantic verification. Graph remains stale; two reindex calls interrupted, old graph/meta byte-identical to backup and worktree unchanged. Owner-local backup path recorded outside repository in /tmp/wp106-gbp-index-backup; keep backup until verified refresh. Oracle SELECT 1 returned ORA-12541; do not claim live verification.

## Deployment sequence (requires separate owner authorization)
1. Freeze intended release source, review working diff and dependencies; no corporate source/evidence in commit. Build with supported installed Node and test existing launcher on target. Verify packaging includes production TypeScript runtime, scripts, Oracle worker and supported native SQLite ABI. Confirm actual gateway entrypoint and config location without exposing secrets. Do not overwrite running installed runtime in place.
2. Prepare versioned staged runtime and copy only necessary configuration with correct paths and trust scope. Initial core flags in launcher env:
   CODEPILOT_MEMORY_LEXICAL_V2=1
   CODEPILOT_MEMORY_FRESHNESS_V2=1
   CODEPILOT_MEMORY_CONTEXT_V2=1
   CODEPILOT_MEMORY_RELATIONS_V2=1
   CODEPILOT_MEMORY_SEMANTIC=disabled
   Semantic optional; enable candidate mode only after actual independent acceptance and operator authorization.
3. Stop old writers/gateway in an approved local maintenance window. Create fresh checked memory backup, verify hash and stage recovery. Keep rollback binary/config and backup protected. Validate owner-only file/directory and SQLite WAL/SHM handling. Never copy active WAL blindly or downgrade a live v12 database with the old runtime.
4. Rehearse new runtime against isolated latest backup. Compare authoritative counts and original-column hashes; backfill each project, verify health, actual stdio MCP tool schemas and project isolation. Run representative real task with selected evidence; do not export private knowledge. Register only explicitly owner-approved external Artifact files; import reviewed project glossary without overwriting existing entries unintentionally. Existing private glossary/registry were tested only on snapshots and are not active.
5. Switch runtime and migrate only after approval, run index-backfill for each approved project, check memory health. Confirm tool discovery and real query from Chat/Work host through Tunnel. Verify old memory remains accessible and unknown freshness is not marked current. Verify resource use with normal large-project workload. Do not declare complete enterprise release until remaining provider gates are resolved or owner accepts degraded mode.
6. Rollback: stop new writers, preserve new DB in another checked backup, assess any new records; restore validated pre-cutover snapshot only with explicit owner acceptance of possible intervening-data loss and correct old binary/config. Stage recovery never replaces live DB. No automatic downgrade.

See 06_SECURITY_OPERATIONS.md and 13_ENTERPRISE_RESEARCH_AGENT_PLAYBOOK.md. Full integrated benchmark and actual host deployment still pending.

## Follow-up preflight

- The existing Mac tunnel responded to health and runs Node 26.5.0. Its launcher and worker point into the source checkout. Build a separate staged package until cutover so preparing a release cannot replace a running runtime's files. The separately built Darwin arm64 package opened SQLite 3.53.4 on both Node 22.22.3 and 26.5.0.
- `memory health` reports separate data directory, database, WAL, SHM and journal permission statuses. A symlink or a multiply linked database/sidecar is rejected. On POSIX, wrong ownership or group/other mode bits hold readiness. Windows ACL requires separate inspection.
- The staged release uses the existing checksum-verified backup. The existing data directory is 0700 and the live database, WAL and SHM are 0644. Correct these at authorized cutover with the writers stopped, then perform a fresh checked backup and rehearse against that snapshot. The staging rehearsal does not attest the live migration.
- Oracle receipt tool discovery passes in staged stdio. Live Oracle verification was deferred by the owner. After connectivity is restored, run the approved identity-bound smoke query, capture a receipt, compare a baseline using the same query and parameters, then read the stored receipt back. Keep the recorded observation historical when retrieved later.

## Mac Core cutover record

- The existing Gateway alias and launcher path were reused. The old Gateway was stopped and SQLite handles were checked before backup and exchange. The verified v12 copy was prepared offline. The rollback directory contains the previous dist, config and database files plus the checked backup reference. Keep it local and owner-only.
- Migration preserved original-column hashes for all five authoritative tables. The live schema is v12, 97 records were indexed for one project, pending lexical rows are zero, quick check is ok and foreign key violations are zero. The database, WAL and SHM are owner-only.
- Gateway status returned running, healthy and ready. The ChatGPT Mac Tunnel returned GBP memories for both a research phrase and an exact identifier with `retrieval_mode=lexical`, surfaced freshness, and denied an unapproved project. No Oracle query was run. Semantic mode remains disabled. No source commit or push was made.

## 2026-11-30 — Adaptive Lexical MCP contract and host rediscovery
Local Stdio is already compatible with the expanded query contract. A stale or filtered host descriptor is a separate integration problem; do not add duplicate handlers or replace the running runtime merely to refresh a host schema.
1. Confirm the actual worker entrypoint and isolated tools/list: memory_query exposes optional mode and query_expansions (max 3), memory_get has scoped memory_id, and legacy project_id/query/limit remains valid.
2. Use the host's supported tool refresh or reconnect flow, then start a fresh conversation if needed. Do not revoke trust, uninstall the plugin, or restart the active gateway just to test discovery. If there is no supported refresh available, record the blocker; no end-to-end acceptance claim.
3. Verify the new descriptor from the host itself. Run a non-sensitive original question with mode=auto and selective expansions; inspect adaptive.expansion_count when expansion is used, lexical strategy and semantic_invoked=false. Check exact memory_get and denied unknown or foreign ID without exposing foreign content. Keep CODEPILOT_MEMORY_SEMANTIC=disabled.
4. Until refreshed, use original question followed by a separate bounded technical-keyword memory_query if insufficient. Preserve relevance and evidence checks. This is an agent-level fallback, not native query_expansions. Local contract tests alone cannot attest host discovery.
5. Revisit independent query-expansion benchmark and evidence validation; the pre-labelled diagnostic corpus does not qualify as a held-out release gate.
