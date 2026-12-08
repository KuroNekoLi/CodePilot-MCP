# BBC Pipeline V3 — Phase 7.1 Windows canary
Date: 2026-12-08 (Asia/Taipei). Base revision: 1669dfc. Development candidate, not production deployment.

## Real model and caption checks
- Used an isolated 19-second AAC/M4A clip derived from the already verified cached NgjMD7inauA audio (586–605 s). Original artifact was not modified.
- Clip SHA-256: 209dcb81c5ae54c5fbcbfd4d13003a42936cfa2c022e97db88c631f92b098483.
- Preflight: READY, 19,000 ms, 307,625 bytes. Decoded 18,977 ms (23 ms within the implemented tolerance).
- Whisper Turbo primary: 7.328 s, 7 segments, model SHA-256 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2. Misrecognized SpaceX as basics.
- Qwen3-ASR-1.7B: 26.875 s, Qwen ASR 0.0.6, torch 2.15.0+cpu, correctly recognized SpaceX. No forced alignment.
- Live source caption operation on the original video: AVAILABLE, automatic en-orig JSON3, 1340 events, raw SHA-256 c522c1a5740f1338620b9b9d4fa8e6f95155a6c42ad552e252fdbca2160b7ded, same as previously saved source. Raw bytes/hash verified.
- These are one short clip and one source, not a comparative accuracy benchmark.

## Isolated Worker + Coordinator
A loopback-only Coordinator with a temporary SQLite and artifact root, fixture worker, dummy publisher target and credential provider that always throws. No production credentials or writes. A synthetic job used the real clipped audio and an explicitly synthetic unavailable-caption artifact.
- Actual runBbcQualityV3 preflight, artifact upload/download, full-window real Turbo (~7.11 s), same-hash reuse, full-summary, compare (3 fixture cues), negative unresolved P1 freeze, positive synthetic freeze, rejection of downstream changed subtitle, and rewind to SUBTITLE_REVIEW/PENDING passed.
- Positive freeze only tests the contract; it is not a semantic/L5 receipt for real material. No publication requested.
- Final-preflight positive/negative sizes tested by unit tests; not live end-to-end publication.
- No long multi-window, lease loss child cancellation, alternate model availability routing through real MCP, Mac, or production test performed yet. Qwen real invocation was the Python runner, not the full adapter targeted action. Large-v3 is pending in this round.

## Isolated release candidate
Copied only V3 modifications onto a detached worktree at 1669dfc; separated shared publisher limit import from unrelated category-folder edits in the original workspace. The unrelated Firebase sync test and category implementation remained at HEAD in the candidate. No staging, commit, push, deployment, or production job state changes.
- TypeScript compile passed; Python 5/5; Node 81/81 including existing Firebase sync regression; git diff --check passed.
- Earlier runs included an ffmpeg ENOENT in a pre-existing test and an intermittent failure; the final pass used configured FFmpeg executable directory in PATH. No production effect.
- The test scratch includes a local-only canary script and generated outputs; they are not release artifacts.

## Next acceptance
Authorize isolated commit/push and safe deployment; verify deployed version, then refresh both Worker runtimes and connector schema. Test one real V3 job spanning multiple windows and actual targeted/final-preflight actions; retain V2 compatibility for already-started jobs. Resolve the existing Zelensky FAILED publication separately using existing hashes and receipt evidence, not by rebuilding or forcing V3 adoption. Preserve deferred queue, no bulk processing until pilot passes. Verify Firebase readback, Coordinator COMPLETED and CSV before expanding to remaining abnormal jobs.
