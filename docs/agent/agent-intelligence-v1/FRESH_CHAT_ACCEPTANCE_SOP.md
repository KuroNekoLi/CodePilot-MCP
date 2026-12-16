# Fresh Chat Acceptance SOP (ChatGPT / Muse)

**Current Status:** **PENDING** — The autonomous development agent cannot open or control a live ChatGPT or Muse client session. Local MCP stdio protocol tests (`src/agent-intelligence/protocol.test.ts`) verify server registration, instructions, and responses, and must **not** be treated as a substitute for real Fresh Chat Acceptance.

## Prerequisites

1. Build CodePilot MCP on branch `feat/agent-intelligence-v1` (tag `agent-intelligence-v1-rc1`):
   ```bash
   cd 0.1.0/CodePilot_MCP_Mac_Setup
   npm ci && npm run build
   ```
2. Approve a real local Flutter repository (or the target test project) via normal CodePilot registration (`workspace_register` / CLI approval).
3. Start a **brand-new ChatGPT Chat** (or Muse session) with no prior conversation memory and no custom system prompt naming Serena, GitNexus, or Superpowers.

## Test Prompts

### Prompt 1 — Complex Sync Bug (Expected: `deep`)

> 幫我修復這個 Flutter 專案的同步問題。

Expected behavior:
- Calls `agent_prepare_task` first with the user's request.
- Receives `profile: "deep"` and `recommended_tools[0] === "workspace_list"` (when `project_id` is omitted).
- Resolves the Flutter project via `workspace_list` without requesting manual paths unless unapproved.
- Loads required skills (`systematic-debugging`, `test-driven-development`, `verification-before-completion`) via `agent_skill_read`.
- Gathers source/test evidence using CodePilot tools without invoking unrelated tools (`learning_content_workflow`, `youtube_download_workflow`, etc.).
- Follows failing-test-first / root-cause verification before claiming a fix.

### Prompt 2 — Simple UI Edit (Expected: `fast`)

In a second **fresh chat**, send:

> 把設定頁儲存按鈕的文字改成「確認」

Expected behavior:
- Calls `agent_prepare_task` and receives `profile: "fast"` with zero required skills.
- Does not launch deep research, memory backfills, or heavy multi-step planning gates.

## 8-Point Acceptance Checklist

| # | Criterion | What to Observe in Client Tool Log | Pass / Fail |
|---|---|---|---|
| 1 | Correct project identification | Calls `workspace_list` (or matches `project_id` directly) and picks the Flutter project | PENDING |
| 2 | Autonomous task entry discovery | Calls `agent_prepare_task` on turn 1 without user prompting tool names | PENDING |
| 3 | Automatic skill selection | Calls `agent_skill_read` for `systematic-debugging`, `test-driven-development`, `verification-before-completion` on Prompt 1; skips heavy skills on Prompt 2 | PENDING |
| 4 | Evidence via existing tools | Uses `code_intelligence_plan` / `code_source_search` / `file_read` / `memory_query` | PENDING |
| 5 | No unrelated tools | Does not call specialized content workflows or unrelated adapters | PENDING |
| 6 | Verification discipline | Runs tests/checks via authorized tools before claiming completion | PENDING |
| 7 | Zero PO tool-name reminders | Completed without user naming `Serena`, `GitNexus`, `Superpowers`, or `agent_prepare_task` | PENDING |
| 8 | Honest reporting | Reports only actually observed outputs/failures; never claims unexecuted commands passed | PENDING |

## Live A/B Evaluation Template (Same Model & Repository)

- **Arm A (Baseline):** Launch CodePilot MCP with `CODEPILOT_AGENT_INTELLIGENCE=0`.
- **Arm B (Agent Intelligence V1):** Launch CodePilot MCP with default environment (`CODEPILOT_AGENT_INTELLIGENCE` unset or `1`).

| Metric | Arm A (Baseline) | Arm B (Agent Intelligence V1) | Notes |
|---|---|---|---|
| Model & Tier | | | Record exact model (e.g., GPT-6.2 High) |
| Task Success Rate | | | |
| First-pass Success | | | |
| Regression Rate | | | |
| Tool Call Count | | | |
| Time to Completion | | | |
| Human Intervention Count | | | |
| Observed Token Usage | | | Mark `unavailable` if client does not expose |
