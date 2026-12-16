# GitNexus Lifecycle V1 — owner-managed automatic readiness

Extends the existing owner-only gitnexus-local.mjs. The existing macOS LaunchAgent invocation remains valid. No new MCP write tool, runtime permission expansion, provider installation, or second indexing engine.

## Owner activation

Use the existing absolute CODEPILOT_GITNEXUS_NODE / CODEPILOT_GITNEXUS_CLI settings (the owner must verify the installed provider version). The legacy invocation targets this CodePilot checkout. Optional repeated --repo ABSOLUTE_ROOT arguments select additional named, clean Git worktrees. Use only authorized personal repositories. Do not run a second indexer for any selected root.

- status: reports missing metadata without requiring an existing index.
- refresh: creates missing or refreshes stale indexes with the existing upstream analyze --index-only --workers 4; never forces or injects context files.
- watch: serializes refreshes across selected worktrees, notices revision changes, periodically rechecks index readiness and retries failed targets with backoff. Use the existing owner-operated macOS LaunchAgent or an owner-configured Windows scheduled task to run this command; OS service activation is not done by this change.
- probe SYMBOL RELATIVE_FILE --repo ABSOLUTE_ROOT: requires current metadata and a matching live CLI context result.

Each root must ignore .gitnexus/ (an owner may set the repository-local Git exclude; do not commit generated index artifacts). Each root has a lock in its Git worktree metadata. If a process crashes, verify the old indexer is stopped before manually clearing codepilot-gitnexus-refresh.lock. Do not clear a live lock. Dirty and detached worktrees fall back to source analysis; do not share indexes between worktrees.

MCP code_intelligence_health and code_intelligence_plan retain their existing metadata freshness, runtime probe and fallback boundaries. CLI readiness does not attest standalone MCP availability. No automatic indexing is triggered by ordinary read-only MCP calls.

## Validation

Run node --test scripts/gitnexus-local.test.mjs. The suite uses a local fixture provider and real temporary Git repositories; it does not prove actual GitNexus installation, provider compatibility, launch service operation, or a live ELP/CodePilot index. Those require separate owner activation and live context probes.
