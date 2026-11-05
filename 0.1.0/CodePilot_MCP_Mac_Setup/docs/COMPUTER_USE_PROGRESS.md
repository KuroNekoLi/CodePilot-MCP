# Pluggable MCP / Computer Use development handoff

Updated 2026-11-06 (Asia/Taipei). This work starts after PPI commit `fa0a27e`.

## Confirmed requirements and steering

Implement real browser and macOS interaction, not screenshot-only wrappers. No GBP/business-project edits. The user's later instructions override the original attachment's separate desktop/browser consent: **Trusted Workspace automatically authorizes a shared browser/desktop Computer Use session; ordinary registered Shell commands share that authorization too.** Observe mode remains read-only. Exact origin/App/window scope, expiry, revocation, emergency stop and high-risk/credential blocking remain. No per-click prompts. OS permissions are never bypassed.

## Audit decisions

- Existing MCP SDK v2.4.0 Client/Server and stdio transports are reused; old `ScopedMcpAdapter`, Postman, JetBrains, Serena and PPI remain intact.
- The existing local project registry and `requireProjectTrustedMode` are the authority. Session binds canonical root + approval ID; trust loss/reapproval blocks reuse. Grants are ephemeral and revoked on process restart.
- New stable tools: `mcp_adapters`, `computer_session`, `mcp_adapter_call`, `computer_shell`; additional upstream tools do not require more Gateway tool registrations. New Gateway tool names require installed-runtime update / connector schema refresh.
- Registry is owner-local `CODEPILOT_MCP_ADAPTERS_FILE` or `getDataDirectory()/mcp-adapters.json`; no remote executable/command registration. Builtins are lazy, isolated Chrome and scoped macOS. Per-tool rules/JSON schemas are authoritative, not upstream read-only annotations or descriptions.
- User-owned root `AGENTS.md` is not changed. Current checkout runtime was updated through the existing launcher; owner settings/keys were retained. Only this repository was edited.

## Modules implemented

- `src/mcp-adapters/config.ts`: strict registry, builtin policies, aliases, environment references, Shell command definitions.
- `sessions.ts`: shared Trusted Workspace sessions, observe/interactive, exact scope, TTL abort, revocation.
- `manager.ts`: Client lifecycle, paginated discovery, JSON-schema validation/defaults, pools, call queues, cancellation/timeout, disable/stop, live health, metadata-only audit.
- `guards.ts`: browser origin/element checks; desktop App/window/coordinate checks; high-risk keys/targets denied; screenshot privacy and Network body withholding.
- `forward.ts`: preserves MCP text/image/structured/isError, bounded JPEG normalization, coordinate scale notice, recursive redaction; no temporary Gateway image files.
- `shell.ts`: locally registered executable + argument-schema invocation, approved cwd, no arbitrary external command strings, bounded/redacted output, same session abort/revocation.
- `tools.ts`: stable proxies and lifecycle; `src/index.ts` registers them.
- Fixture upstream and unit tests; real `scripts/accept-computer-use.mjs` via the actual CodePilot stdio process.

## Pinned upstreams / evidence

`tools/computer-use/package.json` + lock: Chrome DevTools MCP **1.12.0**, mac-use-mcp **1.1.1** (installed with scripts disabled). Core adds Ajv **8.20.0** and sharp **0.35.5** with lockfile integrity. Source docs checked at the requested official GitHub repositories, then **actual installed tools/list schemas** inspected. mac-use-mcp has no separate double_click; alias maps to click_count=2. Chrome scroll alias maps to a verified PageDown key action. Browser evaluation is not exposed to callers; only fixed internal read-only guards use it. Clipboard read/write, file upload, arbitrary evaluation and system-security controls are not exposed.

Actual mac-use-mcp `check_permissions` reported Accessibility=true and ScreenRecording=true. This probe alone does not verify interaction or tunnel image delivery.

## Validation so far

Build passed. Final `npm run test:all`: **88 passed / 0 failed**, including 11 new adapter/guard cases. `npm run test:launcher`: **11 passed / 0 failed**. Script syntax and `git diff --check` passed. An intermediate run overlapped launcher dependency installation and failed with a transient missing `zod` module; after installation finished, the entire suite was rerun in isolation and passed. Do not repeat dependency mutations concurrently with tests.

Real Chrome/mac acceptance passed on 2026-11-05T23:41:19.594Z (Nov 6 Taipei), through actual upstreams and the actual CodePilot stdio Gateway. Chrome DOM fill/click/verify/scroll, Console and fixture HTTP 418 Network data, screenshot; macOS scoped-window list/focus/click/type/scroll/find/UI verification and before/after image blocks; the same session's registered Shell command; emergency stop and rejection after revoke. The model inspected a fixture TextEdit image via the local image viewer. This is local acceptance, **not** Tunnel screenshot proof. Safe result fields are in `COMPUTER_USE_ACCEPTANCE.json`; UI dumps/screenshots stay gitignored under `artifacts/computer-use`.

The existing launcher updated/restarted the current Tunnel runtime without changing stored credentials. Tunnel status: process_running/healthy/ready=true. First post-restart remote hello timed out; the subsequent real `CodePilot MCP - Mac` hello succeeded, and local same-child MCP health reported initialization OK. Current chat still has no callable registrations for the four new proxies.

## Milestones and next work

| Milestone | Status | Confirmed result |
| --- | --- | --- |
| Architecture / authority audit | Complete | Existing registry and SDK reused; user steering recorded above |
| Generic adapter / lifecycle / Shell | Complete | Real stdio fixtures, schema validation, timeout/cancel/revoke, symlink escape checks |
| Chrome / Mac interaction | Complete locally | Actual pinned upstreams, isolated test page and disposable TextEdit window |
| Image forwarding / privacy | Complete locally | Real MCP image blocks, bounds/masking, multiple blocks/structured/isError tests |
| Documentation / regression | Complete | `COMPUTER_USE.md`, pinned setup, third-adapter/Shell examples, 88 + 11 passing tests |
| Secure Tunnel image -> ChatGPT | **Pending host refresh** | Remote hello succeeds; new proxy schemas remain unavailable in this chat |

Next step must reuse these results. Refresh **CodePilot MCP - Mac** in ChatGPT connection settings and start a new conversation if metadata stays cached. Then discover the new proxies, grant an exact disposable TextEdit fixture scope under an already trusted test workspace, request `mac` screenshot through `mcp_adapter_call`, and inspect the returned image in ChatGPT. Only then set `secure_tunnel_chatgpt_e2e` to true. The available plugin APIs do not expose Refresh, and computer-use access to the host application was explicitly denied by the environment; do not bypass that restriction or piggyback new authority on old tools. The user has been asked to refresh. No new browser/desktop authorization prompt is required beyond existing Workspace trust.

Live external JetBrains/Postman/Serena/Code Graph readiness, existing Chrome-profile attachment, Windows Chrome behavior, Performance Trace, full-screen/region capture, and every optional drag/switch scenario have **not** been exercised in this acceptance. Automated tests verify existing integrations' protocol/permission behavior, not those external services' live availability. No business project was changed.

## Changed files

- `src/index.ts`: proxy registration and updated Trusted Workspace disclosure.
- `src/mcp-adapters/{config,sessions,manager,native-scope,guards,forward,shell,tools}.ts`: new framework and policies.
- `src/mcp-adapters/{fixture-upstream,adapters.test,guards.test}.ts`: fixture and tests.
- `scripts/{setup-computer-use,accept-computer-use}.mjs`: pinned setup and real acceptance.
- `scripts/codepilot.mjs`: owner registry path override allowed in local launcher settings.
- Core `package.json` / lockfile; repository `tools/computer-use/package.json` / lockfile.
- `README.md`, `docs/COMPUTER_USE.md`, this progress file and `docs/COMPUTER_USE_ACCEPTANCE.json`.

## Known implementation constraints to review

- mac-use-mcp type_text uses temporary clipboard paste and only best-effort text restore; non-text clipboard content is an upstream limitation.
- Coordinate/AX checks and focus are cooperative OS operations, not an atomic OS sandbox. Already-dispatched events cannot be undone by stop.
- Browser Network raw headers/bodies are withheld; generic redaction cannot recognize a secret deliberately disguised as an unlabelled value.
- `computer_shell` is an owner-configured executable registry, not a host sandbox; cwd alone does not constrain arbitrary configured programs' filesystem/network effects. Default commands are harmless fixed diagnostics; owners must constrain added programs' args. High-risk operations are not inferred safe from Trusted Mode.
