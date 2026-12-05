# Unified Trust & Permission System

## Authority and precedence

Workspace, Postman, Git, Terminal, Computer Use and pluggable MCP adapters now consult `CentralTrustManager`. A locally enabled **Full Trust / Always Allow** grant takes precedence over legacy read-only, `trusted_mode=false`, per-project Postman settings and individual operation approval queues. Within the grant, writes execute without an approval card or command-by-command registration. An integrity preview (for example a Git diff/proposal) does not ask for consent and may still be required to identify the exact operation.

| Condition | Result |
| --- | --- |
| Emergency Stop | Deny operations; retain status/audit/revoke management |
| Device/OS user mismatch | Deny; do not inherit copied permission state |
| Full Trust + matching resource/account/adapter | Allow; ignore legacy approval restrictions |
| Full Trust + resource/account/profile outside grant | Explicit scope/identity error; no Restricted approval fallback |
| Restricted | Central workspace access plus existing one-off approval behavior |

Full Trust is a deliberate new grant, not an automatic migration from a legacy Always Allow. Legacy workspace metadata may initially migrate into the central Restricted state. Selecting Full Trust/Restricted, revoking or stopping disables future imports of legacy routine-trust flags and clears central routine-trust flags. Old Postman permission files are not consulted. Old pending approval IDs, patch/change-set approvals and active sessions become stale when the central revision changes.

## Trusted local management

From the installed package directory:

```sh
node scripts/codepilot.mjs cli trust ui
node scripts/codepilot.mjs cli trust status
node scripts/codepilot.mjs cli trust revoke
node scripts/codepilot.mjs cli trust stop
```

The UI opens on a random IPv4 loopback port in the dynamic/private range and expires after 15 minutes. The grant has no chat/session expiration. The owner selects a global or exact scope, reviews it, then confirms once on the local operating system. Scope changes require a new review and activation. Remote MCP exposes `trust_manage` status/audit/revoke/emergency_stop/local_ui; it cannot enable, expand or resume authority. Emergency Stop is sticky until the local owner explicitly selects a mode again.

The UI protects its mutation APIs using a short-lived in-memory bearer token, exact host/origin/loopback checks, JSON requests, a scope review digest and a native owner-presence proof. The launcher passes the token in the loopback URL and the page strips it from the URL after reading it. The token is never returned to MCP. Reopen the local UI to start a new session if the browser drops the token. There are no remote assets or frame embedding. Browser automation alone cannot replace the native owner check. Production has no environment-variable or MCP switch to simulate owner presence. Tests inject a verifier only into their own disposable controller.

The native helper uses Apple's `LocalAuthentication` policy on macOS. Windows supports Windows Hello and, when Hello is unavailable, a Windows credential dialog that verifies the current account. For global Full Trust, an administrator on an interactive Windows desktop can also select **使用 Windows UAC 啟用**. Eligible UAC policies require secure desktop consent. The prompt identifies Microsoft Windows' TCP/IP Ping command, which CodePilot launches only with a fixed loopback check. The helper verifies the elevated process belongs to the current user and session. The Gateway keeps its original process privileges. See the [Windows incident and live acceptance record](validation/WINDOWS_FULL_TRUST_INCIDENT_2026-12-05.md). If verification is unavailable or rejected, activation fails closed. OS and service credential prompts continue to apply.

## Scope and persistence

One owner-protected SQLite database lives at `<CODEPILOT_DATA_DIR>/trust/trust.sqlite3`. It stores authority, central workspace permissions, monotonically increasing revision and metadata-only audit. It contains no service token, shell argument, screenshot or raw tool payload. Hardware identity and OS user are hashed; changing either invalidates the authority. Corrupt or inconsistent state fails closed.

A grant binds canonical project root + project ID + approval ID, verified Postman account IDs, adapter definition/environment-value fingerprints, Terminal capability and browser/App scopes. Default local UI grants all browser origins and Apps, with each ephemeral Computer Use session narrowing its working scope. New chats/processes use the same data directory and grant. Existing chats need the new Gateway build/tool catalog before they can use it; this feature does not change ChatGPT's own connection settings or permission policies.

Native Terminal commands use the current OS user's rights. The working directory is **not a filesystem sandbox**. Registered commands remain available when native commands are omitted from the grant. Git's structured API keeps proposal hashes, repository-state and remote-destination checks; Full Trust removes consent prompts, not stale-state checks. Adapter configuration/capability/schema validation and existing outbound privacy filters remain in effect.

For a user-requested write outside a granted project, query `trust_manage` status and verify active Full Trust with `terminal: native_commands`. Start `computer_session` with an existing granted project ID, `mode: interactive`, and `scope: {}`. Call `computer_shell` with that project and session and the destination's absolute path. The selected project sets the working directory. The destination can be any directory the operating system lets the runtime user write, without registering the destination or asking for another CodePilot approval. Use `workspace_register` when the user needs CodePilot project features at that root. Structured patch and change-set tools still use project-relative paths and hash checks.

Postman identity is verified through the connected provider, rather than trusted from agent arguments. Arbitrary websites and native Git credential helpers do not expose a universal authenticated-account identity interface. Their boundary is the explicitly selected local OS/profile/adapter context and their native authentication, not a claim that CodePilot can infer every SaaS account from pixels. Adding general per-service account enforcement would require service-specific identity probes and scopes. A Full Trust native shell also has the rights of that local user; it cannot simultaneously be described as an account-isolating sandbox.

## Revoke, stop and audit

Every public/App tool callback shares central audit and a revision lease. A revision change invalidates pending approvals and suppresses stale results. Active owned Terminal/Git process groups receive cancellation; sessions and idle/in-flight adapter transports are retired across processes. New calls cannot reuse the removed grant. The audit records operation, project/domain, revision, decision and safe error codes; it deliberately omits operation arguments.

Cancellation cannot undo an already accepted provider write, an IDE action already dispatched, or an intentionally daemonized external process. Inspect external state before retrying an ambiguous write. Native command execution is not a container boundary. Docker cancellation stops/removes the owned container, but real Docker cancellation was not part of this Mac acceptance run.

## Verification

Automated regression: `npm run test:all`; launcher: `npm run test:launcher`. Focused tests cover precedence over legacy read-only flags, persistence in a fresh Node process, foreign device/user/account/profile rejection, corrupt state, single-use owner proof, stale approvals, active-operation cancellation and idle upstream retirement. UI API tests use explicitly simulated owner presence and are not real owner acceptance.

Real acceptance runner:

```sh
npm run build
node scripts/accept-unified-trust.mjs /tmp/codepilot-unified-trust-real-e2e
```

It prepares a disposable read-only/untrusted project and asks the real local owner to activate Full Trust. No elicitation auto-approval handler is installed. It uses actual Postman create/read/rename/delete of an empty fixture collection, native Terminal, real Git stage/commit, isolated Chrome interactions/network/console/image and a fixture TextEdit window. A second Gateway process must reuse the same grant; Emergency Stop cancels an active Terminal operation and remains effective in a third process. The production data directory is not modified.

Inspect `pending-owner.json`, `observations.json`, `acceptance.json` or `failure.json` in the artifact directory for the actual outcome. If a remote write may have occurred, inspect `remote-fixture.json` before cleanup. Never blindly retry collection creation. `--resume` reuses the saved project/grant and a known collection UID after exact fixture-name/workspace checks and provider readback. It skips a previously verified fixture Git commit. It must not be used after an ambiguous create without an identified UID; it is not a general remote-write retry mechanism. Secure Tunnel/actual ChatGPT-chat acceptance must be recorded separately from SDK process-restart evidence.

Observed real result on 2026-11-06: **PASS**, actual native owner activation count **1**, five real backend paths, process restart with identical grant, zero legacy approval cards, Emergency Stop cancellation/persistence, revoke, and provider-confirmed deletion. See [committed acceptance evidence](validation/UNIFIED_TRUST_E2E_2026-11-06.json). The harness required two corrections (Git preview response shape and fixture HTML quoting); the existing authorization and identified cloud fixture were reused. This was a direct SDK/Gateway test, not an actual ChatGPT/Secure Tunnel Full Trust test.

## New-chat Terminal troubleshooting

On 2026-11-06, the generic `CodePilot MCP` connection reproduced `MCP SSE probe returned 429`, while **CodePilot MCP - Mac** successfully returned the central trust status. These are different Tunnel connections. A 429 on the former does not establish that the Mac lacks native Terminal. Select the Mac connection, query `trust_manage` status, and use `computer_session` + `computer_shell`, not `dev_run`.

The production data directory initially remains Restricted (`grant: null`); the isolated acceptance grant was intentionally revoked. Activate a production grant through `npm run trust:ui`, select projects and native Terminal, review scope, and complete native owner authentication. Then new chats using that Mac connection and data directory reuse the grant. Refresh the connection catalog if updated tool descriptions are missing. The older description mixed Restricted restrictions with Full capabilities; it has been replaced with explicit mode-specific instructions.

Production follow-up on 2026-11-06: the local owner enabled the production grant (Full, revision1, native_commands). Actual Mac connector/Secure Tunnel `computer_shell` ran an explicit `/bin/sh -c` with `git --version` and `pwd`, exit0, without command registration or another approval card. The operation session was stopped; the persistent grant was retained. The local UI now distinguishes loaded/previewed/activated states and disables unavailable registered roots, rather than showing generic “completed” on load.
