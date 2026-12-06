# BBC Branch Consolidation — 2026-12-06

## Baseline and decisions

Main baseline: 4954741 (local and origin/main verified). Selective consolidation retains the current production Coordinator/Publisher, historical migration, generation fencing, maintenance, Git governance, Launcher and Windows support rather than replacing them with the earlier Phase 4–6 alternative implementation.

| Historical branch | Tip | Disposition |
|---|---|---|
| codex/workflow-coordinator-v1 | dcd871d | Patch equivalent to e95017a (stable patch ID 1d12083b76a10d9c62382002e8d41fd6611f1e77); do not reapply. |
| feat/bbc-coordinator-final-guard | 1f84f45 | Preserve historical commits; current main owns central Publisher and final gates. |
| feat/bbc-versioned-publication | 538792a | Preserve versioned publication/recovery prototype; current generation-fenced Publisher is authoritative. The prototype admin request-revision / recover-publication endpoints are not asserted to exist on main or deployed as part of consolidation. |
| feat/bbc-vps-staging-v6 | 16c2b88 | Preserve historical staging and acceptance results; old Docker/backup scripts are not substituted for the current production setup. |
| feat/bbc-streaming-artifacts | 7e8ee6e | Selectively integrate missing worker streaming uploads, upload concurrency bounds, correct active temporary-file quota accounting, duplicate payload digest checks and pre-commit lease fencing. Keep current 256 MiB worker limit aligned with server/store hard bound; configured server limits still apply. |

The last four branches form one ancestral chain. Retain their original commits via an explicitly documented history-only merge after the selective integration, not a content merge of obsolete prototypes. The earlier scripts, experiments and tests remain available through historical commits; their old interfaces are not production entry points. Three contemporaneous reports are copied unmodified into [archive](archive/) as historical evidence, not current acceptance claims.

## Regression evidence

- TypeScript and complete npm build: PASS.
- Current BBC and Coordinator suites: 45/45 PASS, including real loopback 96 MiB worker upload/register/download, digest, retryable concurrency rejection, disconnect cleanup, mismatched duplicate bytes, and lease loss before final artifact commit.
- Launcher: 20/20 PASS.
- Git governance: 15/15 PASS after building the required UI bundles.
- No real Firebase publication or production service restart is part of this consolidation.

Uncommitted Launcher changes and untracked BBC artifacts in the primary worktree, and the separate dirty detached CSV-Guard worktree, are not incorporated into this commit or destroyed. Historical branches are cleaned only after preservation, and remaining worktree contents must not be forcibly removed.
