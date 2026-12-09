# Maintenance V2 - Phase 5 Integration & Failure Injection

Branch feat/maintenance-v2. Isolated Windows worktree only. Status: local integration accepted; native host acceptance remains a release gate.

## Changes and evidence
- Seven fault-injection cases: 12 rounds of independent OS-process begin/claim races, competing GLOBAL begin, actual owner test process kill and SQLite restart, V3 ON/OFF fixture migration, existing native mutex rejection, subordinate GLOBAL worker cutover success and interruption.
- Migration compares hashes of jobs, workers, artifacts, artifact references, quality receipts and publications; verifies artifact bytes, SQLite integrity and FK consistency. No production database copied or changed.
- Added cutover-v2-install owner-terminal path, requiring old process stopped, matching imported GLOBAL CUTOVER session/generation, registered device, worker and admin status, drain, immutable target and native health. Writes per-device evidence/journal, never releases GLOBAL. Old Windows updater must be retired at cutover.
- VPS status now obtains one V2 snapshot and derives legacy maintenance display from it. API unavailable is unknown, never OPEN. CI no longer propagates historical-only no-op receipts. Existing fingerprint image reuse still avoids redundant Docker build; real deployment supervisor must verify actual target before no-op.
- Real HTTP assertions reject missing/old protocol and stale claim replay after lease release. Valid existing live replay remains valid.
- Final selected Node regression 174/174 PASS, zero failed or skipped; full, coordinator test and coordinator production TypeScript compile PASS. HTTP suite 24/24 on rerun with extra assertions. Python status 8/8 and incremental backup 1/1 PASS. Git Bash CI forced-command, rollback-state, image registry/cache mock scenarios and deployment/install shell syntax PASS. git diff --check PASS.

## Acceptance matrix
11 PASS_ISOLATED, 9 PARTIAL_NATIVE_PENDING, 1 NOT_RUN (production only). See MAINTENANCE_V2_ACCEPTANCE.json for actual evidence per case. Local mocks and administrator-attested fixture evidence are not real native deployment or Firebase evidence.

## Native acceptance blockers
Windows host has Git Bash, but Docker executable unavailable and WSL distribution not installed. No actual Linux Docker image build, VPS replacement, real Mac/Windows runtime restart, native host rollback or production Firebase write attempted. Initial V3-to-V4 VPS migration must be executed through an owner-supervised cutover, not routine V4 CI deployment. Before any production release: validate immutable image in CI with deploy gate closed, rehearse/verify native SSH and actual supervisor/rollback in an isolated or explicitly authorized cutover window, preserve verified backup, retire old Windows launcher, verify both devices (or explicitly revoke and defer unavailable device), reconcile any outstanding publisher external writes. Do not open global admission on readiness alone. No phase 6 production receipt yet.

Phase 5.1: remaining native acceptance and cutover rehearsal; only proceed to Phase 6 when P0 native evidence is sufficient. No commit, push, production deploy, worker stop or maintenance mutation performed.
