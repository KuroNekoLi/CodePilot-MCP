# CodePilot Agent Intelligence V1 — Release Candidate Report

- **Branch:** `feat/agent-intelligence-v1`
- **Base SHA (`github/main`):** `82003e004c4540e514df39de2df85c09daf66fc8`
- **Candidate Commits:**
  - `4f9fb22aa34c024839e910edc719d3043849548e` — `chore(skills): 固定版本納入 Superpowers 工程技能`
  - `e9236b74a8696007995db432f0090a8a380cb6d8` — `feat(agent): 新增任務準備與技能按需載入工具`
  - `c02f7ad3c04d664002c23c8f83e6ec7d3635b8f2` — `test(agent): 新增黃金提示集與路由基準測試`
  - Docs/checkpoint commit + local tag `agent-intelligence-v1-rc1` follow this file.

## Workspace & Provenance Notes

- **Original handoff worktree missing:** `C:\Users\user05\.codex\worktrees\unified-content-phase2\codepilot-agent-intelligence-v1` no longer existed at handoff pickup.
- **Lost spike test disclosure:** The previously untracked `0.1.0/CodePilot_MCP_Mac_Setup/scripts/agent-intelligence-spike.test.mjs` could not be located anywhere on disk and was rebuilt as TypeScript unit and MCP protocol tests (`src/agent-intelligence/agent-intelligence.test.ts` and `protocol.test.ts`).
- **Branch relocation:** The old bare store `C:\Users\user05\.codex\worktrees\autonomous-agent-v1-p1\git-store.git` retains `feat/agent-intelligence-v1` untouched at `dbe16ae`. Active RC1 work was created cleanly in `C:\Users\user05\.gemini\antigravity\worktrees\CodePilot-MCP\agent_intelligence_v1` off latest GitHub `main` (`82003e0`).
- **Superpowers upstream:** Vendored verbatim from `C:\Users\user05\.codex\worktrees\unified-content-phase2\codepilot-agent-intelligence-superpowers` at commit `522986dabe61efd8bee711a6ffe30df679cf6195` (`v7.1.0`, MIT). Verified via `node scripts/vendor-superpowers.mjs --check` (6 skills, 13 files).

## Verification Evidence (Windows)

- **Build (`npm.cmd run build`):** Passed (`tsc`, `muse-build-metadata`, `esbuild` bundles, UI/desktop build scripts).
- **Focused suite (`npm.cmd run test:agent-intelligence`):** 6/6 passed (`agent-intelligence.test.js` + `protocol.test.js`), 0 failed.
- **Provenance integrity (`node scripts/vendor-superpowers.mjs --check`):** Passed (`6 skills, 13 files @ 522986dabe61efd8bee711a6ffe30df679cf6195`).
- **Full `npm.cmd test` comparison:**
  - **Baseline (`82003e0`):** 160 tests — 143 pass, 11 pre-existing Windows-environment failures (`EPERM` on `symlink()` without Windows Developer Mode or POSIX path `/cache/lib.jar` assertions), 6 skipped.
  - **Candidate (`c02f7ad`):** 166 tests — 149 pass (+6), 11 fail (+0 net regressions), 6 skipped (+0). One Windows `EBUSY` temp-dir cleanup flake occurred in `dist/knowledge/engine.test.js` during the sequential run while `remote drift...` passed; running `node --test dist/knowledge/engine.test.js` standalone passed 9/9.
- **Offline benchmark (`npm.cmd run benchmark:agent-intelligence`):**
  - 36 golden prompts (23 dev / 13 holdout) across 16 categories.
  - Arm B Skill Activation Accuracy: 100% (dev), 100% (holdout); False Activation: 0; Profile/Tool/Workflow/Degradation Accuracy: 100%.
  - Live client metrics (`Task Success`, `First-pass`, `Regression`, `Time`, `Human Intervention`, `Real Tokens`) remain `unavailable — requires live client run`.

## Cross-Platform & Packaging Status

- **Windows:** Verified (`node v22.23.3`, build, `test:agent-intelligence`, `npm test`, `benchmark:agent-intelligence`, `vendor-superpowers.mjs --check`).
- **macOS:** **PENDING** (no macOS runner in this session). Run on macOS before production release:
  ```bash
  cd 0.1.0/CodePilot_MCP_Mac_Setup
  npm ci
  node scripts/vendor-superpowers.mjs --check
  npm run test:agent-intelligence
  npm run benchmark:agent-intelligence
  ```
- **Runtime Packaging:** Local CodePilot gateway runtime ships `0.1.0/CodePilot_MCP_Mac_Setup/skills/` directly from the repository checkout, and `Catalog` resolves `../../skills/superpowers/` relative to `dist/agent-intelligence/catalog.js`. Coordinator, Publisher, and Muse Gateway Dockerfiles were intentionally left untouched; Agent Intelligence tools are absent from those specialized containers by design.

## Isolation & Integration Impact Report

- **Forbidden paths touched:** None (`src/coordinator`, `src/publisher`, `src/muse`, scheduler core, Firebase/ELP, `deploy/`, `Dockerfile.*`, `docker-compose*`, `.github/workflows/` all untouched).
- **Shared files modified (minimal diff):**
  - `.gitattributes`: +1 line (`skills/superpowers/** -text`).
  - `0.1.0/CodePilot_MCP_Mac_Setup/src/index.ts`: +8/-1 lines (import, conditional instructions suffix, conditional `registerAgentIntelligenceTools`).
  - `0.1.0/CodePilot_MCP_Mac_Setup/package.json`: +3/-1 lines (`test` append + `test:agent-intelligence` and `benchmark:agent-intelligence` scripts).
- **Merge coordination:** Rebase `feat/agent-intelligence-v1` onto `main` after Autonomous Agent V1 merges, resolve any `index.ts` / `package.json` context overlap, and re-run `npm run test:agent-intelligence`, `npm test`, and `node scripts/vendor-superpowers.mjs --check`.

## Deployment & Rollback Plan

- **Deploy (requires Product Owner gate):** After Fresh Chat Acceptance and macOS verification pass, merge `feat/agent-intelligence-v1` to `main` and deploy via the existing local CodePilot runtime update flow (`npm run build` / runtime lifecycle updater).
- **Immediate Runtime Rollback:** Set `CODEPILOT_AGENT_INTELLIGENCE=0` in the MCP server environment and restart the local gateway to disable both tools and server instructions with zero code revert.
- **Git Rollback:** `git revert <candidate-commits>` or re-pin previous release SHA.

## Known Issues & Pending Gates

1. **Fresh Chat Acceptance (`FRESH_CHAT_ACCEPTANCE_SOP.md`):** Pending live ChatGPT/Muse verification.
2. **macOS Verification:** Pending execution on macOS host.
3. **Engineering Memory Approval:** Candidates proposed to `p_3c7aac35a5ff42b6a34de4c047daf9d0`; requires human review/approval unless auto-approved.
4. **Push / Merge / Deployment:** Held pending Product Owner authorization.
5. **Pre-existing Windows Test Failures:** 11 unrelated baseline tests fail under unprivileged Windows due to `symlink()` `EPERM` and POSIX path expectations.
