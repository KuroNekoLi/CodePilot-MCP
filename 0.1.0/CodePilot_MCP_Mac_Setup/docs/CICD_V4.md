# CI/CD V4 — initial integration candidate
Baseline: 77590a99cbdbbdceacce6c5cc2a6fde8713ede20.

The V4 shadow impact plan executes before npm installation and records a JSON receipt. It is advisory only: it must not authorize a skipped required check or a deployment. Full immutable commit SHAs are required; malformed, missing, non-ancestor and unknown inputs conservatively select all domains. CI-Scope and CI-Level trailers may widen, never narrow, the recommendation. No LLM call is required. Example:

    fix(agent): 改善任務分類

    CI-Scope: agent-intelligence, mcp-runtime
    CI-Level: targeted

The delegated Publisher job reuses seven Coordinator test invocations/fixtures already required by its successful same-commit caller on Ubuntu 24.04. Standalone/manual Publisher retains these fixtures and explicit FFmpeg paths. Publisher-specific compilation and image, activation and deployment checks remain. Fresh runtime verification includes Intelligence tests, pinned skill integrity and GitNexus synthetic fixtures; evidence reuse requires the new step.

## Active routing and commit metadata

The service verification step may reuse a fresh (72-hour maximum) successful main-push Coordinator source/regression job only when the historical job actually executed that exact suite, its commit is an ancestor, all net changes are explicitly reviewed non-service paths, CI trailers do not widen service scope, and both Coordinator and Publisher build fingerprints match. No reuse chains, no manual or weekly skips. Missing evidence falls back to the full source suite. The deployment planner, native platform gate and release approval remain unchanged. The Publisher-specific suite and image/deployment steps still run.

The CodePilot Git commit tool adds advisory trailers to direct and preview commits for the exact CodePilot origin when absent, based on staged paths. Existing user-provided trailers are preserved; unknown paths widen to full. The CI planner does not trust trailers to narrow scope. Other repositories remain unchanged.

The two Memory workflows retain their names and job identities. History coverage moves to the dedicated workflow for overlapping macOS/Linux automatic runs; Windows 2022 stays in Memory V3 because the standalone workflow uses Windows latest. Manual Memory V3 still runs its full history suite. Package lock changes now trigger both.

Outstanding: independent Runtime approval with service compatibility and live state evidence, expansion of reviewed transitive dependency coverage, obsolete validation cancellation and a full CI benchmark. No existing production deployment gates, protected environments, immutable image checks or rollback contracts are removed. Verify branch protection before altering required checks. This candidate does not yet decouple release or change deployment decisions.
