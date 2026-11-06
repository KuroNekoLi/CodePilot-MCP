# Pluggable MCP / Computer Use development handoff

Updated 2026-11-06 (Asia/Taipei). Implementation commit: `1cc81a1`, following PPI commit `fa0a27e`.

Full path on this Mac: `/Users/linli/WebstormProjects/CodePilot-MCP/0.1.0/CodePilot_MCP_Mac_Setup/docs/COMPUTER_USE_PROGRESS.md`. The repository root is two levels above the package; searching only the root `docs/` misses this file.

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

The existing launcher updated/restarted the current Tunnel runtime without changing stored credentials. Tunnel status: process_running/healthy/ready=true. First post-restart remote hello timed out; the subsequent real `CodePilot MCP - Mac` hello succeeded, and local same-child MCP health reported initialization OK. At that checkpoint, this chat had no callable registrations for the four new proxies. The user subsequently refreshed the connection and supplied the separate-chat acceptance report recorded below.

## Milestones and next work

| Milestone | Status | Confirmed result |
| --- | --- | --- |
| Architecture / authority audit | Complete | Existing registry and SDK reused; user steering recorded above |
| Generic adapter / lifecycle / Shell | Complete | Real stdio fixtures, schema validation, timeout/cancel/revoke, symlink escape checks |
| Chrome / Mac interaction | Complete locally | Actual pinned upstreams, isolated test page and disposable TextEdit window |
| Image forwarding / privacy | Complete locally | Real MCP image blocks, bounds/masking, multiple blocks/structured/isError tests |
| Documentation / regression | Complete | `COMPUTER_USE.md`, pinned setup, third-adapter/Shell examples, 88 + 11 passing tests |
| Secure Tunnel image -> ChatGPT | **Passed — user-supplied separate-chat report** | `mac.screenshot` returned a real JPEG image block that ChatGPT decoded; 116 × 136 pixels |

## Separate-chat remote acceptance report

On 2026-11-06 the user supplied results from a refreshed **CodePilot MCP - Mac** conversation: the Desktop adapter was ready, Screen Recording and Accessibility were authorized, an Observe session was created, and `mac.screenshot` captured the Google Chrome **Bridge Base Online** window. A genuine MCP `image/jpeg` content block (116 × 136 pixels) reached ChatGPT and was decoded. The report says the session ended, no additional workspace was trusted, and no code was changed.

This closes the Secure Tunnel image-transport criterion **on the evidence of the supplied report**. This conversation did not receive the underlying image or raw remote tool transcript, so it is not an independent replay. The small dimensions establish transmission/decoding, not readable IDE error analysis or a full-resolution window capture. The historical local fixture observation timestamp remains unchanged in the JSON; remote evidence is stored separately with its source and reporting date.

The same report confirms expected refusal codes `MCP_APP_SCOPE_UNVERIFIED` (unverified App/window scope) and `MCP_FOCUSED_INPUT_NOT_VERIFIED` (unverified input focus). These are passing negative checks, not failures. Its JetBrains search attempt returned `JETBRAINS_UPSTREAM_ERROR`; that live integration attempt failed and its cause is unresolved. The source path above resolves the reported progress-file lookup issue without depending on IDE search or ChatGPT Library.

## Acceptance checklist and remaining work

| Criterion | Status | Evidence / limit |
| --- | --- | --- |
| Adapter registration, initialization, discovery, invocation and schemas | Passed | Real stdio fixture tests |
| Shutdown, timeout/cancellation, errors, denied authority and multiple adapters | Passed | Automated adapter tests; failures isolated from Gateway |
| Chrome isolated page open, fill, click, scroll, Network, Console and screenshot | Passed locally | Real pinned upstream / actual Gateway fixture; HTTP 418 observed |
| macOS scoped window list, screenshot, click, type, scroll, shortcut and verify | Passed locally | Real disposable TextEdit fixture / actual Gateway |
| Shared browser/desktop/Shell Trusted grant, observe denial, stop/revocation | Passed locally | Automated and live fixture acceptance |
| Actual image blocks, multiple blocks, structured content, isError, privacy/size bounds | Passed locally | Forwarding tests and real screenshots |
| Secure Tunnel JPEG content received and decoded by ChatGPT | Passed, reported | Separate-chat user report; original image/transcript not attached here |
| Invalid App/window scope and unverified typing focus rejected remotely | Passed, reported | Expected refusal codes in supplied report |
| Existing integration regressions | Passed automated | Historical full suite 88/88 and launcher 11/11; not rerun for this documentation update |
| Live JetBrains search | Failed, reported | `JETBRAINS_UPSTREAM_ERROR`; source/runtime cause not diagnosed |
| Readable full-size IDE screenshot and error analysis (scenario A) | Pending | 116 × 136 remote screenshot does not verify readability |
| End-to-end Angular diagnosis linked to source (scenario B) | Pending | Chrome fixture passed; full application/source-trace scenario not exercised |
| Remote interactive observe-act-verify (scenario C) | Pending | Local interactive loop passed; remote report used Observe mode |
| Remote adapter/tool listing and explicit emergency-stop assertions (D/E) | Pending | Supplied report establishes ready/session end, not these exact assertions |
| Optional existing Chrome profile, Windows, Performance Trace, full-screen/region, all drag/switch cases | Not verified live | Capability/configuration support is not acceptance evidence |
| Live Postman/Serena/Code Graph availability | Not verified live | Automated regression does not establish external service readiness |

Next phase must reuse implementation commit `1cc81a1`, the local acceptance and the supplied remote report. Do not repeat connection refresh or framework discovery solely to locate this document. For complete scenario acceptance, capture a readable exact IDE/test-window image, run the remaining remote interactive/list/stop assertions, and diagnose the live IDE upstream error only if that integration is needed. Keep all work on disposable test content; no business project has been changed. No new browser/desktop authorization prompt is required beyond the existing Workspace trust.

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
