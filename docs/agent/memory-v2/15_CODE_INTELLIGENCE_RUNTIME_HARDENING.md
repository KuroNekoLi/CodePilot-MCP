# Code Intelligence runtime hardening — phase 1

Date: 2026-12-04. Baseline HEAD 9f91cf8. Scope: CodePilot source and owner-run CLI; existing standalone smart-code policy is not replaced.

## Routing and freshness
The existing advisory code_intelligence_plan preserves steps for compatibility and adds effective_steps and graph_route. A stale, unknown or dirty graph is routed to current scoped source search, never silently promoted as current. Matching metadata still requires a standalone provider probe. Managed code_intelligence_lookup is an explicitly selected, read-only operation: native TS/JS exact-file lookup first, bounded managed Serena for other cases, then scoped Git literal candidates if unavailable. Candidate results are not semantic or verified graph edges. Scope/revision and target file stamp are rechecked; scope and cancellation errors are not treated as retryable provider failures. This is not automatic host-side intent classification or standalone GitNexus execution.

## Provider health
code_intelligence_health checks GitNexus metadata and managed Serena configuration. Supplying an exact source file and known symbol requests MCP initialize/discovery/activation and a bounded read (per-stage deadlines; not a single global SLA). An actual matching symbol is required to report read_probe_pass. Host standalone availability is not attested. Existing adapter default timeouts are retained for compatibility. No changes to Codex host configuration.

## Owner-only GitNexus lifecycle
Run from this checkout with the approved, installed Node 22 and GitNexus CLI, not PATH-selected Node 26:

    export CODEPILOT_GITNEXUS_NODE="$HOME/.nvm/versions/node/v22.22.3/bin/node"
    export CODEPILOT_GITNEXUS_CLI="$HOME/.nvm/versions/node/v22.22.3/lib/node_modules/gitnexus/dist/cli/index.js"
    cd 0.1.0/CodePilot_MCP_Mac_Setup
    "$CODEPILOT_GITNEXUS_NODE" scripts/gitnexus-local.mjs status
    "$CODEPILOT_GITNEXUS_NODE" scripts/gitnexus-local.mjs refresh
    "$CODEPILOT_GITNEXUS_NODE" scripts/gitnexus-local.mjs watch

The script confines the repository to its own checkout, checks CLI runtime identity, branch, commit and worktree, refuses a dirty manual refresh and skips dirty watch iterations, uses index-only incremental analysis without embeddings or context-file generation, and validates refresh output. Watch is an explicit owner operation polling the clean Git branch/HEAD every five seconds (ten seconds when dirty or failing), then executing serialized index-only analysis. GitNexus 1.6.12 rejects native --watch with --index-only, so the wrapper uses its incremental analyze path instead. It handles commit-only transitions without depending on file watcher events. Stop with Ctrl-C. Do not run concurrent indexers. Back up the old index before a refresh; no automated rollback is provided. Dirty or changing graph remains gated. The probe SYMBOL RELATIVE_FILE command additionally requires a current status and performs a bounded CLI context lookup; it is not a standalone MCP probe. No daemon, Git hook or company repository indexing is installed by this change.

## Acceptance / limits
TypeScript compile passed; five targeted code-intelligence test groups passed (existing evidence, freshness, MCP registration, native route/no-config fallback, fixture MCP read/unsafe response). Current real CLI status under pinned Node 22: stale commit 022e820 vs HEAD 9f91cf8, runner identity current; dirty worktree correctly denied refresh. Prior live managed Serena lookup passed before this change; the new bounded live provider path is not yet independently validated. No index rebuilt, no commit, no deployment, no full regression/agent benchmark. Complete end-to-end after review: clean revision refresh, actual read probe, foreground watch commit/branch-change fixture, host tool refresh, live provider and failure-path trials. GBP must remain separately authorized.

## Follow-up regression and commit-watch verification (2026-12-04)
Isolated complete Node suite: 191 tests, 177 pass, 0 fail, 14 Oracle-specific skips (no production database/provider configured); launcher suite 12/12. The first staging copy excluded nested dependency dist directories; corrected and reran successfully. The original native watch flags failed on GitNexus 1.6.12; corrected to clean revision polling and serialized index-only refresh. On a separate fixture using the same wrapper, a source-changing commit reached the new index in 13.11 s and a commit-only transition in 17.67 s. Final status up-to-date, indexed commit equals HEAD, runner identity current, clean tree. Fixture FTS extension was unavailable (HTTP 404); this does not attest FTS search. No GBP indexing or source changes.

## Owner-operated macOS indexing service
The owner-scoped LaunchAgent `com.linli.codepilot-gitnexus-watch` invokes the repository's `scripts/gitnexus-local.mjs watch` with absolute Node 22 and GitNexus 1.6.12 CLI paths. It covers only this CodePilot checkout, not GBP or other repositories. `RunAtLoad` and `KeepAlive` allow recovery after login or process exit. Logs are in the owner-only `~/.codepilot-mcp/gitnexus-watch/` directory. Inspect using `launchctl print gui/$(id -u)/com.linli.codepilot-gitnexus-watch`. Before running a manual index update, stop the watcher using `launchctl bootout gui/$(id -u)/com.linli.codepilot-gitnexus-watch`; re-enable with `launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/com.linli.codepilot-gitnexus-watch.plist"`. Do not install a second competing indexer. The first post-hardening index was verified at commit 1dbd1fd (11,438 nodes, 30,167 edges, 304 clusters, 717 flows); CLI context probe passed. Standalone host MCP availability remains a separate acceptance gate. The existing index and Gateway database backups were retained locally; do not copy private database contents into Git.
