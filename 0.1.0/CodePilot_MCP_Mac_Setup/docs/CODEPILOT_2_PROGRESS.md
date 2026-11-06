# CodePilot 2.0 staged development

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
| FrontMage/screenshot_mcp | MIT | c51e0b5cadef1fd7afd13f713245fe95c519a9a5 | Evaluate Swift window recorder; source/API/build review pending |
| Takinggg/watch-mcp | MIT | b68c0b72da0273c9756dcd3a13238e540e00006f | Evaluate local frame/timeline pipeline; actual npm/schema review pending |
| microsoft/skill-recorder | MIT | 505c97ae47be5642c0e1b44ebb8d1c1530c298fa | Independent Electron/Copilot application, not an MCP server. Reuse design where suitable; do not silently add cloud/Copilot authentication |

Official references: https://github.com/FrontMage/screenshot_mcp ; https://github.com/Takinggg/watch-mcp ; https://github.com/microsoft/skill-recorder ; https://agentskills.io/specification . Repository license metadata and current commit dates checked through GitHub's API. Before copying code, retain license attribution and verify the pinned license file. Agent Skills format is YAML frontmatter (`name`, `description`) plus Markdown; CodePilot workflow metadata belongs in references/metadata, not invented required standard fields.

## Current status

Architecture audit and M1 local acceptance complete. Added `mcp_adapters` reload action, which revalidates local owner config and restarts only registered adapters; no command registration from callers. 11 adapter/guard tests passed, including reload; the real Chrome/TextEdit/shared-Shell Gateway acceptance reran successfully. Remote image evidence from the separate-chat report remains valid but is not an independent 2.0 full-scenario replay. Existing raw Network headers/body remain withheld under the original privacy policy; richer sanitized payload inspection needs a narrow, reviewed contract, not a silent policy weakening.

M2 starts next. Pinned FrontMage recorder built successfully using Swift 6.2.3 on macOS 26.6 (upstream concurrency warnings, no build errors). Its actual recorder uses ScreenCaptureKit on modern macOS; README sampling description is incomplete. Use its native CLI behind CodePilot lifecycle/scope management because the upstream MCP wrapper returns paths and does not provide the required revocation/privacy lifecycle. System audio stays off.

watch-mcp npm lookup returned 404 despite README installation claims. Reuse its reviewed pure adaptive selection component from the pinned Git commit, with the original MIT license retained, rather than execute its configuration-mutating installer. Media decoding will use the existing local ffmpeg/ffprobe (observed ffmpeg 8.0.1); runtime compatibility is validated and reported, no bundled GPL binary redistribution. ChatGPT performs semantic interpretation from bounded frames/events; no new cloud/Copilot service or hidden model inference is introduced. Unknown intent/cause remains unknown.

No new recording/skill capability is claimed complete yet. Full-suite 88 + launcher 11 remain baseline evidence, not a 2.0 full-suite rerun. Required remote additions may need a connection refresh after deployment.
