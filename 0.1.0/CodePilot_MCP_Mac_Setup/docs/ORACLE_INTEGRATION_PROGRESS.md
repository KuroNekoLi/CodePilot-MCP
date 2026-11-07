# Oracle SQLcl integration progress — 2026-11-07

## Source and preserved context

Original: `/Users/linli/Documents/Codex/2026-10-28/referenced-chatgpt-conversation-this-is-an-2/oracle-knowledge-mcp/src/oracle_knowledge_mcp/server.py`. Confirmed Python MCP1.30.0 + SQLGlot30.25.0, nine query/catalog functions and native SQLcl named connection OracleChatGPT. Source is copied unchanged under repo `tools/oracle-knowledge-mcp/core`; PROVENANCE.md records its original SHA. No database, credential/key store, runtime key or venv was copied. The original project/service is unchanged.

Active worktree remains `/Users/linli/WebstormProjects/CodePilot-MCP-UnifiedTrust`, branch codex/unified-trust, baseline efe2eda. Original CodePilot-MCP worktree retains paused recording/Skill WIP. Do not reset/clean/include those changes. GitNexus is unavailable this session; standalone Serena was attempted but its language server cannot find Node. Actual owning source and protocol tests were used; no product intelligence adapter substituted for them.

## Confirmed decisions

- Reuse the original Python core inside an owned one-request worker rather than depending on another Tunnel/MCP handshake. Original direct MCP probe timed out; the new path also gives process-group cancellation and no SQL literals in argv.
- Keep the existing native named connection and persistent catalog path. Verified the real catalog still contains three commands with original versions and the qualified Rehosting SQL. No automatic catalog recreation/migration into CodePilot storage.
- One central grant/audit/epoch; no Oracle Always Allow flag. Full Trust supplies the old core confirmation flags centrally. Restricted writes/database calls require the central approval helper. Review keys bind profile, project, arguments, revision, actual DB identity and saved-query fingerprint; execution rejects a changed saved version. Out-of-scope Full never downgrades into a per-operation prompt.
- New profile fingerprint + verified native identity belongs in the local owner's Full Trust scope. Existing grants default to oracle_connections=[] without revoking other tools. Offline catalog-only grants are explicit; live DB authority requires verified user/database/service. The same native SQLcl session asserts identity before the SELECT.
- No row cap; private paged artifacts for large results with revision/project/profile binding. Native transport hard limit is explicit. No raw SQL/values/results in the common audit.
- Preserve SELECT-only parser boundaries and native Oracle privileges; do not invent DB-write/admin functionality or team sharing. Same-user local team approval remains owner-disabled unless explicitly configured.

## Milestones

1. **Source/core/runtime:** implemented and tested. New private runtime uses locked dependency versions. Existing catalog list/find verified without a database query.
2. **Tools/trust/UI:** implemented. Oracle tools registered data-only; profile/account scope review in trusted local UI; old grants remain usable, without silently granting Oracle. Central cancellation/legacy flag behavior exercised with fixtures.
3. **Regression/deployment:** complete for this offline milestone. Full **124/124**, final focused **24/24**, launcher **12/12**. Native SQLcl /nolog accepted worker client controls/JSON format with exit0. Fresh real CodePilot SDK session read the existing three catalog entries and verified the qualified alias, with all 11 Oracle tools and no iframe resource. Deployed Mac runtime ready/healthy; actual Secure Tunnel trust status verified the new schema and retained original production Full Trust/revision1 with no implicitly added Oracle grant. Evidence: `docs/validation/ORACLE_CATALOG_INTEGRATION_2026-11-07.json`.
4. **Live Oracle acceptance:** deferred per explicit user reply “目前無法連線，先完成整合”. Actual native probe returned ORA-17820. Do not retry until environment restored or mark the fake SQLcl as real DB verification.

## Changed files

- `tools/oracle-knowledge-mcp`: untouched reused core, private worker, source provenance, requirements and lock; ignored .venv.
- `src/oracle/{profile,service,results,tools}.ts` and oracle.test.ts.
- `src/trust/{schema,manager,process,local-ui}.ts`, local-ui HTML/tests; older grant input compatibility and stdin process support.
- `src/index.ts`, `src/cli.ts`, launcher Oracle env validation, setup script and package scripts.
- Oracle docs, README and central progress links. Reuse these decisions and the source/validation files rather than rediscovering the old project.

## Outstanding acceptance / handoff

Existing production Full Trust currently has no Oracle profile grant: after connectivity returns the local owner must review the actual Oracle account/profile once; no per-query approvals afterward. Native UI can grant catalog-only scope while offline if desired, but this is not DB authority. ChatGPT connection Refresh is needed for the added Oracle tool list.

Real SELECT, real Oracle identity-switch rejection, real live-query cancellation, Windows process-tree cancellation, and actual ChatGPT Oracle tool invocation remain unverified. See ORACLE_SQLCL.md for exact commands/configuration/result limits. Prior iframe tool-descriptor Refresh/host visual acceptance remains a separate checkpoint; backend success is not host rendering proof.
