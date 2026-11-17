# Unified Trust & Permission System — progress

Updated 2026-11-06 (Asia/Taipei). Active task requested after the user paused CodePilot 2.0 Screen Recording / Workflow-to-Skill. Recording M2 and Skill M3/M4 remain paused. Original recording work is preserved at `/Users/linli/WebstormProjects/CodePilot-MCP`; it has not been reset, cleaned or included in this task's commit.

## Workspace and baseline

- Implementation worktree: `/Users/linli/WebstormProjects/CodePilot-MCP-UnifiedTrust`
- Branch: `codex/unified-trust`, baseline `bc211e1`.
- Core dependencies installed independently. Existing installed Mac/Postman upstream dependencies are shared read-only by ignored symlink.
- GitNexus/standalone Serena were used for initial cross-module audit; the index lagged four commits, so actual owning source and references were checked. Reuse this document and `UNIFIED_TRUST.md` instead of repeating the initial audit.

## Confirmed architecture decisions

1. **Full Trust FIRST**. It overrides legacy read-only, trusted=false and independent per-operation approval gates within its scope. Scope/identity failures are explicit; Full never falls back to a Restricted card. The user explicitly confirmed this precedence using the general-manager/gate-guard analogy.
2. One `CentralTrustManager`, one protected SQLite state/workspace-permissions/audit store, one durable authorization revision. No separate Postman/Git/Terminal Always Allow flags. Old Postman permission JSON is ignored. Selecting a mode, revoking or stopping prevents old routine trust flags from reappearing.
3. Full enable/expand/resume is local owner-only with reviewed scope and real macOS LocalAuthentication. MCP cannot enable it. Scope is canonical root+registration ID, device+OS user, verified Postman account, adapter/environment fingerprints, browser/App and Terminal capabilities.
4. Full grant persists across Gateway/chat sessions until revoked. Computer Use sessions are ephemeral working scopes, created without human reauthorization under a valid grant. Native OS/provider auth is retained.
5. Common tool audit/operation leases; revision changes invalidate pending approvals, terminate owned process groups, cancel sessions and close retired idle/in-flight upstream transports. Emergency Stop persists. Already dispatched external side effects cannot be undone; ambiguous writes must be inspected before retries.
6. Native Terminal has OS-user rights; cwd is not a sandbox. Generic browser/native Git contexts cannot universally prove arbitrary SaaS account identity. Postman account ID and adapter profile binding are enforced; a universal per-provider identity scheme would need provider-specific probes. No stronger isolation claim is made.
7. Mac native owner activation is implemented. Windows Full activation needs a native owner verifier; Restricted remains available.

## Milestones and acceptance

| Milestone | Code / verification | Status |
| --- | --- | --- |
| U1 Central authority, precedence, persistence, identity, audit, revocation | Core/device/user/account/profile/corrupt-state tests | PASS |
| U2 Workspace/Postman/Git/Terminal/Computer Use/adapter integration | Queues, profiles, sessions, native processes, common callbacks | PASS |
| U3 Trusted local owner UI | Host/origin/token/scope checks; fake-owner unit tests and actual native owner activation separately identified | PASS on this Mac |
| U4 Real five-backend E2E and restart/stop | Real Postman, native Terminal/Git, isolated Chrome, fixture TextEdit; one native activation | PASS |
| U5 Regression and delivery | 96/96 full suite; 11/11 launcher; 9/9 protocol after metadata change; final hello change 3/3 index checks | PASS; deployed |

Real run: `/tmp/codepilot-unified-trust-real-e2e`, project `project-d95d8fc6`, grant ID recorded in `activated-grant.json`. Central audit records exactly **one** `full_trust_enabled`. The same grant survived multiple harness and Gateway process restarts. Real Postman empty collection was created/read, renamed/read after Gateway restart, and deleted. An independent authenticated provider read confirmed deletion. Terminal wrote a fixture file; Git staged/committed it. Chrome filled/clicked, read Network/Console and returned an image; TextEdit accepted click/type/scroll and returned an image. No legacy approval card or auto-elicitation handler was used. Emergency Stop cancelled a running Terminal command and remained effective in a third Gateway; the grant was revoked.

The harness required fixes for Git preview response/state interpretation and malformed fixture onclick quotes. Existing grant and known collection were reused, rather than blindly recreating a remote resource. Committed evidence: `docs/validation/UNIFIED_TRUST_E2E_2026-11-06.json`. This establishes real backend and process-persistence behavior; **not** an actual ChatGPT/Secure Tunnel Full Trust activation across two ChatGPT chats. The real fixture grant is isolated from production and has been removed.

## Changed files (grouped)

- Central authority/UI/native owner: new `src/trust/{schema,identity,owner,store,manager,instrument,process,local-ui,connected-accounts,tools}.ts`, `local-ui.html`, core/UI tests; `native/local-owner-auth.swift`; `scripts/build-trust-auth.mjs`.
- Workspace and common tools: `src/workspace/registry.ts`, `src/index.ts`, `src/approvals.ts`, `src/cli.ts`.
- Postman: `src/postman-permissions.ts`, `src/postman-approvals.ts`, `src/postman-approval-ui.ts`, approval HTML/tests, `src/adapters/postman.ts`, `scripts/postman-macos.sh`.
- Git: `src/git/{approval,tools,execute,worker}.ts`, Git protocol tests. Full writes have no static approval UI; Restricted redisplays with `git_approval_show`.
- Computer Use/adapter/Terminal: `src/mcp-adapters/{config,manager,sessions,shell,tools,guards,native-scope}.ts`, adapter/guard tests; `src/adapters/scoped-mcp.ts`.
- Other stale approvals/cancellation: `src/patch/{proposals,change-sets}.ts`, `src/runner/docker-runner.ts`.
- Build/QA/docs: package scripts, `.gitignore` (ignore symlink node_modules), `scripts/accept-unified-trust.mjs`, README, `docs/UNIFIED_TRUST.md`, this progress file and acceptance JSON. Recording WIP is excluded.

## Runtime / unresolved items

- Tested branch is the delivery source; do not merge/reset the original worktree while its paused recording changes are present. A future recording continuation should incorporate this branch's central authority and keep the new manager cancellation/precedence rules.
- Current Mac Secure Tunnel **has been switched** to the tested worktree while preserving `/Users/linli/.codepilot-mcp` as production data directory. Production mode defaults to Restricted; no fixture grant is copied.
- Existing ChatGPT connections cache the tool list and may need Refresh to expose the new `trust_manage` tool. That is a client setting, not a source-code failure. `hello` includes the central trust version/mode/revision. Actual Mac connector → Secure Tunnel → new Gateway `hello` returned `centralized-v1`, `restricted`, revision 0. The first post-restart read timed out; the subsequent read succeeded and local runtime health/ready were true.
- Native Git remote account identity beyond local OS/profile/native auth, live Docker cancellation, Windows native owner activation, and two actual ChatGPT-chat Full Trust E2E are unverified. Options for universal SaaS-account enforcement: add explicit service identity probes/scopes, or retain disclosed native OS/profile authority. Do not infer account identity from pixels or claim a native shell is account-isolated.
- See `UNIFIED_TRUST.md` for run commands, cancellation limits and supported boundaries. The prior task's last checkpoint stays in the ORIGINAL worktree's `docs/CODEPILOT_2_PROGRESS.md`.

## New-chat Terminal follow-up — 2026-11-06

Reproduced generic CodePilot MCP connector HTTP 429, while the Mac connector `trust_manage status` succeeded. Production still reported Restricted/revision0/grant=null, as expected after isolated QA. Corrected misleading `computer_shell` title/description (native commands in Full versus command registry in Restricted), session description and hello discovery instructions. Native Terminal functionality was already implemented; `dev_run` is a different fixed-profile container tool. Formal native owner activation is required in the production data directory, independently of the removed fixture grant. No Full grant has been silently enabled or copied.

### Production activation and real Secure Tunnel Terminal — 2026-11-06

The first read after the owner's reply still showed Restricted/revision0. Browser inspection found the UI said generic “已完成” even after initial page loading, while Full remained disabled. Fixed the UI to report load/preview/actual activation separately, number the two steps, and verify the enable response before reporting Full. The production registry also contains an unavailable legacy root (`Downloads/raz`); state now marks unavailable roots and disables their checkboxes, and preview rejects an explicitly supplied unavailable root with `TRUST_PROJECT_UNAVAILABLE`. No stale root is silently granted. New targeted API test covers this failure path; **8/8** core/UI tests pass. Browser inspection confirmed the unavailable checkbox is disabled.

The owner then activated the corrected **production** UI with native macOS auth. The Mac connector returned **mode=full, active=true, revision=1, terminal=native_commands**; the session returned `authorization=central_full_trust` and the same grant ID. Actual **Secure Tunnel `computer_shell`** executed `/bin/sh -c` running `git --version` and `pwd`, exit0, returning Apple Git2.50.1 and the granted WebstormProjects cwd. That root's legacy access was read_only, demonstrating Full precedence through the real remote path. Only the temporary operation session was stopped; the persistent production grant remains enabled. No business files were changed.

The generic connector's 429 remains a separate connection/service issue; use **CodePilot MCP - Mac**. New-chat cross-conversation reuse can now be tested against this production grant. Two separate actual ChatGPT chats have not yet been jointly observed by this agent.

## Multi-file preview regression follow-up — 2026-11-06

User reported path-duplicate rejection during multi-file preview. Actual Mac Secure Tunnel reproduced it with one update. Root cause: update/delete stores identical from/to, and the global touched set counted both as two operations. Fixed intra-operation endpoint deduplication, retained cross-operation path ownership, added typed overlap diagnostics (path plus 1-based operation numbers) and agent instructions to combine same-file edits into one final-content update. See `MULTI_FILE_CHANGES.md`. Changes are limited to change-set preparation/diagnostics/tests/docs; central grant remains enabled and recording WIP stays paused. Initial focused **11/11 passed**; complete regression **104/104 passed**, including the new SDK/Gateway conflict-details/apply contract test. Deployed to the Mac Gateway. Actual Secure Tunnel preview + apply of update/delete succeeded, remote file_read confirmed updated content/deletion, and a real duplicate returned path plus operations1/2. No staging/backup artifacts remained. Production Full Trust remained active at revision1. Evidence: `docs/validation/CHANGE_SET_PATHS_2026-11-06.json`.

## Full Trust approval iframe follow-up — 2026-11-06

User screenshots demonstrated that the prior backend acceptance was insufficient: static UI resource metadata on `code_change_set`/`code_patch`/`workspace_register` still opened a review iframe, despite automatic backend execution. Removed those data-tool resource bindings; only explicit show tools may render approval Apps. File previews now evaluate effective central authority: Full/routine trust returns `previewed`, ui.required=false, and an apply next_action; real human-approval cases return pending/ui.required=true/show next_action. Full workspace reuse is data-only as well. A legacy change-card client hides approval controls for authorized/applied/error results, and initial controls are hidden until valid pending data.

Changed: `src/approval-routing.ts`, `src/index.ts`, `src/change-approval-ui.ts`, change HTML, `src/approval-routing.test.ts`, existing index metadata assertions, and `docs/APPROVAL_CARDS.md`. Four new tests cover SDK descriptor routing, Full Trust no-handler apply, Restricted approval/denial, routine trust, and cached-card control behavior. Focused run **16/16 passed**; full regression **108/108 passed**. Deployed and local Tunnel runtime healthy/ready. Fresh SDK tools/list confirms only the four show tools have UI resource pointers, while code_patch/code_change_set/workspace_register/git_manage/postman_write have none. Awaiting ChatGPT connection Refresh and live host confirmation; do not infer iframe absence from backend execution alone. ChatGPT descriptor Refresh is needed to invalidate existing cached resource metadata; backend success alone does not prove host iframe absence. No new Full Trust activation is needed. Recording/Skill work remains paused.

## Oracle SQLcl integration — 2026-11-07

Existing Oracle query/catalog core is reused through CodePilot and bound to the same Centralized Trust Manager. Existing Full Trust remains active; Oracle profile/account must be added deliberately in the local UI. See `ORACLE_INTEGRATION_PROGRESS.md` for source, design, files, verified deployment and offline DB acceptance gap.

## Cross-folder writes in new chats — 2026-11-10

Full Trust with native Terminal grants uses OS-user filesystem access. Route a user-requested write outside a project through a Terminal-only session with `scope: {}` and an absolute destination. A granted project supplies the working directory. Project registration and hash-checked changes retain their project scope.

Updated discovery and scope error guidance in `src/index.ts`, `src/approval-routing.ts`, `src/mcp-adapters/tools.ts`, and `src/trust/tools.ts`. Regression coverage in `src/approval-routing.test.ts` verifies actual cross-folder writes with native Terminal, the Restricted approval flow, and absence of a native write route for grants limited to registered commands.

Full regression passed 126/126 and launcher passed 12/12. Deployed to the Mac Gateway and confirmed the existing production grant at revision 2. Through the actual Secure Tunnel, project registration for `/private/tmp` returned the Terminal route. The resulting Terminal-only session wrote, read back, and removed a disposable file outside all granted roots, then stopped. Refresh the ChatGPT connector catalog to load the updated descriptions. Agent tool selection in a fresh ChatGPT chat remains to be verified.
