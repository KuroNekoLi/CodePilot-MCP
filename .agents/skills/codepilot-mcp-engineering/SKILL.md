---
name: codepilot-mcp-engineering
description: Build, debug, operate, deploy, or review CodePilot-MCP across Windows, macOS, and VPS Coordinator under Single Owner Architecture. Load at the start of any task or Orchestrator handoff in this repo to ramp up on Unified Owner Authorization, CI/CD runtime-approved-v2 releases, Windows Auto Update self-healing/recovery, Managed Serena, Managed GitNexus, Engineering Memory, and Engineering Skills.
---

# CodePilot-MCP — Project Engineering & Orchestrator Skill

## 1. Quick Orientation (First 60 Seconds)
1. **Main package root**: `0.1.0/CodePilot_MCP_Mac_Setup/` (`src/`, `scripts/`, `dist/`, `skills/superpowers/`).
2. **Core registered Windows project IDs** (query `workspace_list` if unsure):
   - `CodePilot-MCP`: `p_3c7aac35a5ff42b6a34de4c047daf9d0`
   - `english_learning_player` (ELP): `p_e99c743910c74423b4de37a2d3df51c9`
3. **Standard startup calls for engineering tasks**:
   - Call `agent_prepare_task` with the user's goal verbatim + `project_id` to get the workflow profile (`fast` / `standard` / `deep` / `research`) and required pinned skills, then load them via `agent_skill_read`.
   - Search prior history first via `engineering_memory_search` / `memory_query(mode="auto")`.
   - For VPS, maintenance, schedule, or deployment tasks, call `owner_authority_status` first.

## 2. Single Owner Architecture & Unified Owner Authorization (`8c357d6`)
- Windows, macOS, VPS Coordinator, and CodePilot MCP are all operated by the same single Owner.
- Reuse persistent Global Full Trust + persisted SSH profile (`%APPDATA%\CodePilotMCP\owner-authorization.json` or `automatic-runtime-update.json`). **Do NOT** ask the Owner to manually SSH into the VPS, copy tokens, or run setup scripts for operations within authorized scope.
- Privileged helpers keep strict domain & path isolation while sharing unified provisioning/upgrade/verification:
  - Helpers: `maintenance-v2` (`/usr/local/sbin/codepilot-coordinator-maintenance-v2`) and `schedule-admin` (`/usr/local/sbin/codepilot-coordinator-schedule-admin`).
  - MCP tools: `owner_authority_status`, `owner_helper_manage`, `vps_maintenance_admin`, `autonomous_schedule_*`.
  - Auto-bootstrap hook: `scripts/owner-helper-bootstrap.mjs` runs automatically after runtime auto-updates.
- Reference docs & source: `0.1.0/CodePilot_MCP_Mac_Setup/docs/UNIFIED_OWNER_AUTHORIZATION.md`, `src/trust/owner-authority.ts`, `src/trust/owner-provisioning.ts`, `src/vps/owner-tools.ts`.

## 3. Build, Test & Git Conventions (Windows PowerShell 5.1)
- **PowerShell 5.1 rules**:
  - Always use `npm.cmd` (never `npm`, because `npm.ps1` can hit execution policy).
  - Never use `&&` or `||`; separate commands with `;` and check `$LASTEXITCODE`.
- **Build & typecheck** (from `0.1.0/CodePilot_MCP_Mac_Setup`):
  - `npm.cmd run build` (enforces `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`).
- **Fast targeted test suites**:
  - `node --test scripts/runtime-auto-update.test.mjs`
  - `node --test scripts/windows-owner-recovery.test.mjs`
  - `node --test dist/trust/local-ui.test.js`
  - `node --test dist/trust/owner-provisioning.test.js`
- **Git & commits**:
  - Upstream GitHub remote in this checkout: `github-intelligence` (`https://github.com/KuroNekoLi/CodePilot-MCP.git`), target branch `main`.
  - All commits must follow Conventional Commits with a Traditional Chinese summary (`fix: 修正某某問題`, `feat: 新增某某功能`, `docs: 更新某某文件`). Never push without explicit Owner authorization.

## 4. CI/CD & Approved Runtime Releases
- Pushing to `main` triggers `Coordinator CI/CD` (`.github/workflows/coordinator-cicd.yml`: `verify`, `plan-runtime`, `verify-runtime` macOS & Windows, `runtime-verification-gate`, `publish`, `publisher`, `deploy`, `approve-runtime`).
- Production runtimes only execute immutable checkouts pointed to by `refs/heads/runtime-approved-v2`, stored at `%USERPROFILE%\Documents\CodePilot-Releases\<sha7>\0.1.0\CodePilot_MCP_Mac_Setup`.
- Status checks:
  - `node scripts/codepilot.mjs status` (from the pinned release root)
  - Local pins: `%APPDATA%\CodePilotMCP\runtime-auto-pin.json` and `%APPDATA%\CodePilotMCP\approved-windows-release.json`.

## 5. Windows Auto Update, Self-Healing & Owner Recovery (`394f389`)
- Scheduled task `CodePilotMCP-AutoRuntimeV2` runs every 60s under interactive least privilege via `scripts/runtime-supervisor-bootstrap.mjs`.
- **Terminal rollback self-healing**:
  - When `update-v2-auto` rolls back cleanly (`ROLLED_BACK` / `CANCELLED` matching both local pins, `pending_request == null`, dead lock PID), `scripts/runtime-auto-update.mjs` (`readTerminalDeploymentJournal`) automatically archives the terminal journal/lock into `.stale.<id>` or `owner-recovery-auto-<uuid>` and records `UPDATE_ROLLED_BACK` with backoff.
  - Only genuinely ambiguous or non-terminal states fail closed with `AUTO_UPDATE_INTERRUPTED_MUTATION_REVIEW_REQUIRED`.
- **Owner Recovery CLI & UI**:
  - Read-only preflight: `node scripts/windows-owner-recovery.mjs --check`
  - Non-interactive archive for verified `ARCHIVE_TERMINAL_ARTIFACTS` under active Global Full Trust (no browser UI or password prompt needed):
    `node scripts/windows-owner-recovery.mjs --execute --plan ARCHIVE_TERMINAL_ARTIFACTS --plan-digest <SHA256> --owner-authority`
  - Local Trust UI (`node scripts/codepilot.mjs cli trust ui`) supports Windows UAC (`windows_uac`) for both Full Trust and Owner Recovery. Note: sandboxed non-GUI shells (`run_command`) cannot display Chrome tabs on the interactive desktop; use an interactive desktop session if launching Local Trust UI.
  - **Never** manually delete `automatic-runtime-update.lock` or `maintenance-deployment-v2.json`.

## 6. Code Intelligence, Engineering Memory & Skills
- **Standalone Persistent `serena` & `gitnexus` MCP Servers (High-Performance Path)**:
  - `~/.gemini/config/mcp_config.json` (Antigravity) and `~/.codex/config.toml` (Codex) configure persistent standalone `serena` (`1.5.3`, 27 tools, LSP backend) and standalone `gitnexus` (`1.6.12`, 17 tools) alongside `codepilot` (`394f389`, 141 tools).
  - Persistent standalone `serena` keeps language servers warm in memory across calls (avoiding repeated ~17–41s per-invocation Dart LSP cold starts on ELP). Use standalone `gitnexus` (`context`/`impact` with exact file & symbol anchors; pass full repo path when multiple `CodePilot-MCP` checkouts are registered) + standalone `serena` (`activate_project`, `find_symbol`, `find_referencing_symbols`) for cross-module refactors, shared interface changes, or complex call chains; skip both for simple single-file or docs edits per `AGENTS.md`.
- **Managed Serena** (`1.5.3` + `uv 0.9.18` under `%USERPROFILE%\.codepilot-mcp\providers\serena\1.5.3`, fallback when standalone MCP is unavailable):
  - Automatically wired when launching via `scripts/codepilot.mjs start` (`applySerenaEnvironment`).
  - TypeScript probes on `CodePilot-MCP` run in ~3s (`read_probe_pass`).
  - Known boundary on ELP (Dart/Flutter): Dart SDK LSP cold-start takes ~17–41s per ephemeral spawn, so the fixed 8s timeout inside `code_intelligence_health` / `code_intelligence_lookup` can report `SERENA_SYMBOL_TIMEOUT` even though Managed Serena Dart LSP succeeds when given full warm-up time; prefer standalone persistent `serena` on ELP.
- **Managed GitNexus** (`CodePilotMCP-GitNexusWatch` + `D:\CodePilot-Tools\gitnexus-runtime`, fallback when standalone MCP is unavailable):
  - Owner routing config lives at `%USERPROFILE%\.codepilot-mcp\graph-routing.json` (`ELP` + `CodePilot-MCP`).
  - Prefer anchor-based `code_intelligence_route` / `gitnexus context` (exact graph traversal). Note: upstream LadybugDB `v0.18.1/win_amd64/fts` currently returns HTTP 404, so pure-keyword `gitnexus query` runs with FTS degraded while `context` / `code_intelligence_route` graph lookups pass.
- **Engineering Memory**:
  - Search before work (`memory_query` / `engineering_memory_search`); persist substantive decisions, incidents, and release verifications with `engineering_memory_capture` + `memory_manage(action="review")` + readback check.
- **Engineering Skills (`Superpowers`)**:
  - Pinned under `0.1.0/CodePilot_MCP_Mac_Setup/skills/superpowers/` and served via `agent_prepare_task` + `agent_skill_read`.
  - If an IDE/Codex session still caches an older tool list after a runtime upgrade, check `~/.gemini/config/mcp_config.json` and `~/.codex/config.toml` point to the approved release `scripts/codepilot.mjs start` and refresh/restart the MCP client.
