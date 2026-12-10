# Muse Autonomous Worker — Phase 3 development handoff

Baseline 7193ff4; same isolated feat/muse-autonomous-worker worktree.
Phase 3 is not production acceptance. No remote credentials, deployment, scheduler, or production publication.

## Pinned distribution

yt_skill_manifest returns the exact Pipeline/quality instructions and canonical ELP Kit v1.2 files, per-file SHA-256/size, manifest digest and short-lived HTTPS links. The existing Kit BUILD-MANIFEST distribution hashes are checked at startup. The agent must download all files with their relative paths, independently check SHA-256, and pin the returned manifest version for the run. The original Pipeline instructions use the local BBC tool; they are not yet a complete Muse execution recipe.

## Transfer

Signed capabilities bind method, job id, fencing token, slot, SHA-256, size and expiry (five minutes or lease end, whichever is earlier). The Gateway uses the existing fenced binary Coordinator API and does not buffer audio as MCP JSON. Upload must have exact Content-Length, and Coordinator verifies SHA-256 before committing the blob. Register the candidate in a separate tool after successful upload; list registered artifacts and reconcile uncertain outcomes before retrying. URLs are bearer capabilities: do not log, paste or persist them. Gateway rechecks worker authorization and current lease. The underlying Coordinator remains the sole state authority. Each JSON upstream request is limited to 12 seconds (at most three sequential requests for the transfer-ticket tool). Artifact metadata does not yet include independently validated duration; obtain media duration through the existing media validation path before advancing.

Pipeline tools require BOTH enable flags. Lease claims/recovery are limited to supported stages, today and the enabled channels; older Coordinator revisions fail closed. Checkpoint accepts bounded progress or non-success statuses only; no stage advance. The adapter intentionally forbids arbitrary receipt creation, finalized artifacts, native claims and publication. This is a candidate-transfer acceptance slice, not yet an autonomous production worker. Existing Windows/Mac callers retain their prior defaults.

## Native engine

Current ELP main b55641b differs from the Kit manifest (subtitle_models.dart). Do not silently mix sources. The matching committed ELP revision is 09524e433724a95450dc80635a8ee6cdfddb6364. scripts/muse-native-export.py verifies each of ten original Dart source hashes against the existing Kit manifest before export. It produces a minimal Dart package using the original package name with pinned crypto/collection/typed_data dependencies; no Flutter, Android/iOS or Firebase dependencies.

Example owner-local test:
    python3 scripts/muse-native-export.py --elp-repo /path/to/english_learning_player --revision 09524e433724a95450dc80635a8ee6cdfddb6364 --out /tmp/new-native-bundle
    cd /tmp/new-native-bundle
    dart pub get
    # run scripts/muse-native-validate.py from CodePilot with --bundle, --expected-manifest-sha256 (pinned by owner), --srt and --learning
Use the exact original ELP engine to produce hash-bound validation results. The pinned bundle validated the known-good synthetic fixture on macOS Dart 3.14.0. This is not Linux acceptance, not an ELP UI acceptance, and not a Coordinator quality receipt. The standalone wrapper also rejects invalid source input and verifies exact document and SRT hashes. The matching synthetic fixture has SRT hash 1d40da4a40cd9fafc02106594042704f9ee31a215732eaa9b311f45ae1f231cd and learning hash e33df0caa8869ee72c015f736ba60da201faf764688c8ab7943e60ef73dd3925. Before production use, reconcile the latest ELP source mismatch and run parity/negative tests on a pinned Linux runtime. Trusted server-side validator execution and receipt admission are still required.

## Remaining P0 for Phase 3
- Central discovery and verified official-caption source probe, publisher fast path / ASR fallback.
- Muse-specific Skill/tool mapping and actual stage completion contracts using existing quality gates, including asynchronous trusted validation; do not accept agent-supplied native or readback claims.
- Linux native validator container/runner and exact-hash receipt integration, trusted server publication prepare/status.
- Staging Docker build, HTTPS, actual Muse Connector read/transfer, then Cron and subagent acceptance.
