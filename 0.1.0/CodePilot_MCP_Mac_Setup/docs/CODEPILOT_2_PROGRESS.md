# CodePilot 2.0 staged development

**PAUSED by user on 2026-11-06 (Asia/Taipei).** The user is assigning another task first, then intends to return. Do not resume development until directed to return to this task.

Updated 2026-11-06 Asia/Taipei. Baseline `a0d506f`; implementation baseline `1cc81a1`. Previous durable evidence: `COMPUTER_USE_PROGRESS.md` and `COMPUTER_USE_ACCEPTANCE.json`. Do not re-explore the existing Gateway or erase the distinction between local observation and the user's separate-chat remote image report.

## Scope and authority

Only CodePilot source/configuration; no GBP or business-project changes. Retain the user-confirmed scoped Trusted Workspace browser/desktop/registered-Shell shared grant. It does not authorize unrestricted Mac control, high-risk actions or arbitrary external command strings. Recording requires an explicit request, a bounded session, visible recording state and local storage; no automatic raw-video upload. Published skills must recheck current authority and dependencies on every execution. Generated instructions, recordings and upstream output are untrusted data.

## Milestones / completion conditions

- M1 Gateway + Computer Use: reuse existing framework, validate lifecycle/policies and real isolated Chrome/TextEdit loop, preserve multimodal evidence; expose reload without arbitrary executable registration. Keep remote full-scenario gaps explicit.
- M2 Recording + Analysis: pinned reviewed upstream engine; explicit start/stop/cancel/status/list/latest, bounded local video and timestamp frames/storyboards, scope/revocation/cleanup, real disposable-window recording and decoding. Analysis must distinguish observed timeline from inferred purpose/cause.
- M3 Workflow -> Agent Skill: evidence-backed semantic steps, typed parameters, pre/postconditions, dependency graph, bounded recovery, draft only; standard SKILL.md export; dry run, fixture mocks and test-environment replay. Never invent hidden actions from video.
- M4 Persistent registry: SQLite reuse, personal/project scopes, immutable versions, publish review, search/get/history/import/export/disable/rollback, dependency-aware freshness, current-session execution checks; prove restart/cross-client reuse and stale-dependency rejection.

Finish and validate each milestone before depending on it. Record decisions, changed files, validation and unresolved work here, and commit completed milestones as requested. An unavailable remote client/tool does not become a passing E2E claim.

## Phase 1 architecture audit

Reused: SDK 2.4.0 stdio Client/Server; `mcp-adapters` manager/sessions/guards/forwarder; approved workspace canonical roots and trust checks; existing SQLite data directory/database; current stable proxies. Generic MCP child processes are trusted owner-installed programs, not OS-sandboxed. Skill replay will call the same permission-enforcing manager, not bypass it with scripts.

The GitNexus index contains older Gateway/registry call chains and does not fully cover newly committed adapter modules; key owning symbols were checked with standalone Serena and actual current source. Root `AGENTS.md` remains user-owned and untracked.

## Candidate audit (2026-11-06)

| Candidate | License | Evaluated revision | Decision / evidence to complete |
| --- | --- | --- | --- |
| ChromeDevTools/chrome-devtools-mcp | Apache-2.0 | Retain installed npm 1.12.0 | Existing real local acceptance; no unbounded latest upgrade |
| antbotlab/mac-use-mcp | MIT | Retain installed npm 1.1.1 | Existing real local acceptance and helper SHA check |
| FrontMage/screenshot_mcp | MIT | c51e0b5cadef1fd7afd13f713245fe95c519a9a5 | Native ScreenCaptureKit engine built and exercised; CodePilot build must disable its default debug logger (details below) |
| Takinggg/watch-mcp | MIT | b68c0b72da0273c9756dcd3a13238e540e00006f | npm returned 404; pure keyframe selector vendored with original MIT license and pinned provenance |
| microsoft/skill-recorder | MIT | 505c97ae47be5642c0e1b44ebb8d1c1530c298fa | Independent Electron/Copilot application, not an MCP server. Reuse design where suitable; do not silently add cloud/Copilot authentication |

Official references: https://github.com/FrontMage/screenshot_mcp ; https://github.com/Takinggg/watch-mcp ; https://github.com/microsoft/skill-recorder ; https://agentskills.io/specification . Repository license metadata and current commit dates checked through GitHub's API. Before copying code, retain license attribution and verify the pinned license file. Agent Skills format is YAML frontmatter (`name`, `description`) plus Markdown; CodePilot workflow metadata belongs in references/metadata, not invented required standard fields.

## Milestone state at pause

- **M1 complete locally, committed `bc211e1`.** Added owner-configured `mcp_adapters` reload; 11 adapter/guard tests and real isolated Chrome/TextEdit/shared-Shell Gateway acceptance passed. The earlier user-supplied remote screenshot report remains recorded in `COMPUTER_USE_PROGRESS.md`; it does not independently verify all 2.0 scenarios. Existing raw Network headers/body remain withheld; richer sanitized payload inspection requires a narrow reviewed contract.
- **M2 implemented as uncommitted WIP; not complete.** Native capture, local import/persistence, timeline, adaptive keyframes, real JPEG forwarding, explicit capture/sharing forms, stop/cancel/revocation and cleanup exist. One real local capture/analysis/cancel/emergency run passed before the final privacy hardening. The latest hardened run fails during analysis with `RECORDING_FRAME_PRIVACY_UNVERIFIED`; fix and revalidate this before declaring M2 complete.
- **M3/M4 not implemented.** Only design notes below; no published Skill Registry/Skill execution capability is claimed.
- **No active fixture recorder/test process remains at pause.** The last live run cleaned its disposable document/project/data. No M2 Tunnel deployment/reconnect was performed; this chat still lacks callable schemas for the new proxies/recording tools.

## M2 code and architecture already present

- `src/recordings/store.ts`: records and bounded metadata/events in `cp_recordings` in the existing SQLite database; media in the existing CodePilot data directory's private `recordings/`. Sealed SHA256 + file identity detects changed media. Records bind project approval ID. Source kinds window/display/import.
- `backend.ts`: pinned FrontMage native window engine, default 5 fps, audio=false, native duration deadline plus SIGINT/SIGKILL stop bounds. Main-display capture uses OS screencapture with explicit full-screen scope. Runtime binary manifest must include `privacy_patch: disable-debug-logger-v1`.
- `service.ts`: current Computer Use session authority, unique pinned window, periodic AX/privacy/scope monitoring, tool-event observation, explicit start/stop/cancel/status/list/latest/import; revocation/expiry discards active media. Other process owners are not silently treated as locally stoppable. Hard-crash reconciliation is limited; review before final acceptance.
- `media.ts`: bounded ffprobe/ffmpeg, file/pipe + MOV/Matroska/WebM demux allowlist; 512 MiB, duration/pixel/range/sample caps; timestamp frames and adaptive keyframes using the pinned watch-mcp selection component; masked frames and no artificial upscaling; abort/timeout handling.
- `tools.ts`: stable `screen_recording`, `recording_analysis`; existing Chat approval mechanism reused for capture/import and derived-frame sharing. Timeline is paginated. Raw video stays local. Current production Gateway is legacy MCP; modern pinned 2026 negotiation failed. Fixture clients use the legacy **openai/elicitation/create** handler with declared extension capabilities, not an approval bypass. Automatic approval handlers exist only in isolated test clients.
- `src/mcp-adapters/manager.ts`: observers for explicitly recorded tool events and close hooks; shutdown now revokes sessions before waiting for recorder cleanup. Native capture and decoder children now receive `getDefaultEnvironment()`, not Gateway credentials.
- `guards.ts`: verified main AX root must match granted CG title/geometry. Foreign AX rectangles are excluded from input, drag paths and disclosed elements; unknown bounds fail closed. Keyboard shortcuts are refused while foreign roots exist. Click/type target points must remain in granted nonexcluded regions. Raw AX candidates are used only at a separately verified target point; disclosed elements stay filtered. Known fields and foreign rectangles become `privacy_masks` for recording frames. This resolves the observed native 66 × 20 AX overlay without a title whitelist or granting another window's control. Safety tests cover forbidden overlap, unknown bounds, safe body typing, and no foreign content disclosure.
- `src/index.ts`: creates one adapter manager and registers recording tools with existing OpenAI extensions. Existing tools retained.
- `scripts/codepilot.mjs`: allowlisted owner settings now include CODEPILOT_FFMPEG / CODEPILOT_FFPROBE; no remote executable registration.

## Important upstream privacy correction

The original FrontMage CLI `DebugLogger` writes target and other visible-window titles to `~/Documents/screenshot_mcp/debug.log`. This side effect was missed before initial live tests. It is now disabled in a **separate generated CodePilot build tree**; the pinned upstream checkout remains unchanged. `scripts/setup-recording.mjs` replaces the logger with lazy no-op methods, builds only the CLI target and records source/binary digests and the patch ID. The backend refuses an unpatched/mismatched manifest. Do not revert to the original binary just to make a test pass.

The task-created debug log was removed after checking its observed birth time, size and modification time; its contents were not read or returned. Its otherwise-empty task-created folder was removed. The hardened live run confirmed that this log remained absent. No business source was changed.

## Installed review/build artifacts (gitignored)

- `tools/recording-upstreams/screenshot_mcp`: clean pinned upstream checkout `c51e0b5cadef1fd7afd13f713245fe95c519a9a5`.
- `tools/recording-upstreams/screenshot_mcp-codepilot`: generated patched source and `.build/debug/screenshot_mcp`; `.codepilot-build.json` contains `privacy_patch: disable-debug-logger-v1`. Latest observed binary SHA256: `12c68caebfadc59e9e42ea17d08e26af0e24a523d7ee20394218bf615121f44a`. Rebuild hashes may vary with platform/toolchain; setup verifies local artifact identity.
- `tools/recording-upstreams/watch-mcp`: reviewed source `b68c0b72da0273c9756dcd3a13238e540e00006f`. Only its pure `src/select.ts` was vendored unchanged apart from attribution header into `src/recordings/vendor/watch-select.ts`, with `third_party/watch-mcp/LICENSE` and NOTICE.
- Swift 6.2.3, macOS 26.6; upstream concurrency warnings, no build errors. Local ffmpeg/ffprobe observed ffmpeg 8.0.1. No GPL media binary is redistributed. No Whisper model, cloud/Copilot analysis service, or changes to other AI app configurations.

## Validation evidence — distinguish versions

1. M1 local reacceptance passed, and M1 tests 11/11 passed (commit `bc211e1`).
2. M2 full suite **93/93 passed**, 52.0 s, **before** final native logger/environment/shutdown-order hardening. Log: `/tmp/codepilot-2-m2-regression.log`.
3. After final privacy/environment/shutdown changes, focused adapter + guard + recording tests **16/16 passed**, 10.7 s. Log: `/tmp/codepilot-2-m2-final-focused.log`.
4. Earlier real local M2 acceptance passed at `2026-11-06T00:47:20.176Z`: 4.923 s, 672 × 438, ~4.875 fps; three recorded tool events; two actual MCP JPEG blocks; cancel and emergency-stop discard passed. The model inspected the extracted fixture frame and could read the text. **This run used the original logger-enabled backend and does not validate the final patched backend.** Safe historical report: `artifacts/recording/acceptance.json`; fixture image: `artifacts/recording/frame.jpg` (gitignored). Do not mistake this retained successful report for the latest run.
5. **Latest hardened live run failed at `analysis`: `RECORDING_FRAME_PRIVACY_UNVERIFIED`.** Log: `/tmp/codepilot-2-m2-live-private.log`. Capture and stop reached analysis; frame export refused stale/missing historical privacy coverage. The exact timing/mask cause is not yet diagnosed. Do not weaken the privacy-coverage check or claim this final run passed. Fixture cleanup ran.
6. Patched engine built successfully; setup log `/tmp/codepilot-recording-setup-private.log`. No upstream Documents debug log was created by the hardened run.
7. `git diff --check` passed at pause. Existing launcher 11/11 result is baseline evidence; it has not been rerun for current new launcher env keys.
8. New recording-analysis Secure Tunnel E2E, display capture, narration/STT, all supported OS versions, and full business/IDE diagnostic scenarios remain unverified. Do not substitute the earlier screenshot Tunnel report for these.

## Resume here — avoid repeated exploration

1. Read this file and inspect current WIP; do not discard it or overwrite user-owned untracked root `AGENTS.md`. Latest commit is `bc211e1`; M2 is intentionally not committed as complete.
2. Diagnose the latest frame-privacy failure in `media.ts: maskFrame` versus `service.ts: privacy`, capture start timestamps and final frame times. Current selection uses samples with `m.t <= t + 0.3` and refuses gaps over 2 s; initial mask is normalized to t=0. The fixture deletes its private temporary DB/media on exit, so a **fixture-only** diagnostic report of times/mask rectangles (not UI text/real screenshots) may be needed. This timing explanation is a diagnostic direction, not a confirmed root cause.
3. Retain the patched backend (`disable-debug-logger-v1`), minimal child environment, exact window authority, excluded regions, and stale-frame refusal. Fix actual timestamp/lifecycle behavior, not safety thresholds by guesswork.
4. Re-run affected tests and real `node scripts/accept-recording.mjs` with the fixed backend. Check absence of upstream debug log. The script's automatic form handler is only for disposable test content; never install it in production.
5. Review remaining M2 operational concerns: SIGINT cleanup (currently SIGTERM/stdin handling exists), partially clipped screenshot mask rectangles in legacy forwarding, quota/retention policy for local captures, source-import TOCTOU and cross-process active-control/reconciliation behavior. These are review notes, not all confirmed exploitable bugs.
6. Finish M2 documentation, copy a safe current acceptance summary, run appropriate full regression/launcher checks, and commit the milestone. `docs/RECORDING.md` describes WIP capabilities and has now been explicitly marked incomplete.
7. Only then implement and verify M3/M4 on the validated recording/import substrate, retaining explicit unresolved/remote-only gaps. Update/deploy the runtime only after a concrete tested result; no remote refresh action is needed while development is paused.

## M3/M4 design notes — proposals, not implementations

Reuse existing SQLite, Gateway/session/manager/guards and the model in ChatGPT. Do not add a separate cloud model or convert video into guessed macros. Generate a Draft from bounded frames/tool events plus an explicit semantic proposal; preserve evidence timestamps and unknowns. Proposed workflow format: typed parameters; goal/applicability; preconditions; dependency-ordered semantic steps; tool/DOM-role-name/AX locators resolved fresh; explicit observable verification per step; limited retries for read-only verification, no automatic retry of ambiguous writes; stop/report recovery.

Proposed template bindings are structured parameter/result references in argument values, with fixed tool/command identities — never eval, executable source, permanent DOM UIDs, credentials or an arbitrary command string. Replay must use the same current-session manager or registered Shell runner. Mock/dry-run results must remain labeled simulated; publication needs real test-environment replay and human review of exact immutable version/hash, and never grants future execution authority.

Persistent registry proposals: personal/project scopes, metadata-only list/search, on-demand definition/evidence, immutable versions, standard SKILL.md export with references/workflow.json and provenance, import as Draft (never run imported scripts), publish/disable/history/rollback, current-session execution, per-file dependency hashes and Git metadata. Changed HEAD alone must not invalidate identical dependencies; changed/deleted relevant content must trigger revalidation. Cross-process/new-client restart tests are required. M3 may need minimal persistent Draft storage; extend it for M4 rather than create parallel registries.

The local `skill-creator` guidance was read but has **not yet been applied to generated skills**. On first actual use, notify the user. Respect the user-selected CodePilot registry location; do not install generated test skills into personal Codex configuration. No subagents were spawned.

## Working-tree changes retained at pause

- Root `.gitignore`: excludes installed `tools/recording-upstreams/`; root `AGENTS.md` unchanged/untracked.
- Package `README.md`, `docs/RECORDING.md`, this progress file.
- `scripts/setup-recording.mjs`, `scripts/accept-recording.mjs`, `scripts/codepilot.mjs`.
- `src/index.ts`, `src/mcp-adapters/{manager,guards,guards.test}.ts`.
- `src/recordings/{store,backend,service,media,tools,recordings.test}.ts`, `src/recordings/vendor/watch-select.ts`.
- `third_party/watch-mcp/{LICENSE,NOTICE.md}`.

No M3/M4 code, package dependency changes or business-project edits were made in this stage. Built `dist/`, downloaded sources and fixture artifacts are gitignored. The latest source build and focused tests passed; the latest real privacy-hardened recording analysis did not.

## Unified Trust handoff — 2026-11-06

Recording/Skill work remains PAUSED. The separately requested Unified Trust implementation is in `/Users/linli/WebstormProjects/CodePilot-MCP-UnifiedTrust`, branch `codex/unified-trust`, commit `1bcb025`. Read that worktree's `docs/UNIFIED_TRUST_PROGRESS.md` before resuming recording integration. The Mac Secure Tunnel now runs from the tested trust worktree; reconnecting this original checkout would roll back the central authority until the branches/WIP are integrated. Original recording source changes have been preserved and are excluded from the trust commit. Do not repeat the trust architecture audit or silently restore independent permission gates.
