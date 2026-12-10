# Phase 4 — End-to-End Production Canary preparation
- Latest remote CodePilot main 7193ff4; isolated feat/muse-autonomous-worker only.
- Latest ELP main 15b44cb7c55ec8c44ce40243bb5936f6dc2c1183 (committed tree, no changes to dirty ELP worktree).
- Canonical Kit build on Dart 3.14.0 produces byte-identical distribution files apart from BUILD-MANIFEST source hash. PROVENANCE points to the rebuilt archive. Native manifest: 5e4557ca123ad71c3c90d052ce0d14ee73c44360352f261f62a8e88c404ee80b.
- native/muse-elp contains only the exact pinned sources and synthetic fixtures; no private media or credentials. Dart pub lockfile includes package checksums. Native image layers over Coordinator and uses exact Dart SDK 3.14.0. Base production Dockerfile remains independently usable.
- Gateway image installs pinned yt-dlp 2026.12.06 and whisper.cpp v1.9.5 (commit d1be6fde11ac6e0407606b4e42fe72d34add8037). Actual model is not bundled; a verified owner-managed model and resource sizing are mandatory for publisher sampling.
- Independent branch-only GitHub CI builds Linux images and exercises the native engine, positive and negative fixtures. No GHCR push, production deployment, enrollment or Firebase writes in this workflow. Local Mac Docker daemon unavailable; Windows Docker CLI absent.
- Live canary requires owner-managed staging hostname/TLS, exact dedicated Worker authorization, connector registration by Muse, real model/runtime checks, source discovery/audio/translation evidence and central quality receipts. Keep all write flags off until staging acceptance.
