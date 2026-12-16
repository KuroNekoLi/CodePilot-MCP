# obra/superpowers component provenance

`skills/superpowers/skills/` contains unmodified skill files vendored from `obra/superpowers` (`https://github.com/obra/superpowers`), Release `v7.1.0`, commit `522986dabe61efd8bee711a6ffe30df679cf6195`. Original MIT license and copyright (Jesse Vincent) are in `LICENSE` beside this notice, and per-file SHA-256 checksums are recorded in `PROVENANCE.json`.

## Vendored skills

- `systematic-debugging`
- `test-driven-development`
- `verification-before-completion`
- `writing-plans`
- `requesting-code-review`
- `receiving-code-review`

`using-superpowers` is intentionally replaced by CodePilot's `agent_prepare_task` router and server instructions. Other upstream skills (`brainstorming`, `executing-plans`, `subagent-driven-development`, `dispatching-parallel-agents`, `using-git-worktrees`, `finishing-a-development-branch`, `writing-skills`, `diagnosing-superpowers`) are deferred and documented in `PROVENANCE.json`.

## Adaptation & safety boundaries

Upstream skill files are kept verbatim. CodePilot-specific adaptations (no-native-subagent chat fallback, authorized command execution requirements, and plan storage rules) live in `src/agent-intelligence/overlays.ts` rather than editing upstream Markdown. Skill content is advisory engineering methodology only and never grants permissions or overrides CodePilot approval, trust, or safety policies.

## Update & rollback

- **Update**: fetch the target upstream commit in a local checkout, run `node scripts/vendor-superpowers.mjs --upstream <path> --commit <sha>`, inspect `git diff skills/superpowers`, run `node scripts/vendor-superpowers.mjs --check`, and run `npm run test:agent-intelligence`.
- **Rollback**: `git revert <commit>` (or set `CODEPILOT_AGENT_INTELLIGENCE=0` at runtime to disable the tools without removing assets).
