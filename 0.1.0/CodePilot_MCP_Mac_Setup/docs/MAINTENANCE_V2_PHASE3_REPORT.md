# Maintenance V2 - Phase 3 Unified Deployment Lifecycle

Branch: feat/maintenance-v2. Baseline: 4be300223f8be73a889ab88f29a3931967207430.
Implementation in isolated Windows worktree; no production change.

## Implemented
- Central deployment transitions now require existing ADMIN authority and bounded native receipts tied to scope, session, generation, deployment ID, target, observed revision, timestamp and host mutex. GLOBAL also requires verified mounts and unrelated services. Worker cannot create DEPLOY or submit deployment evidence; manual own-device maintenance remains supported. No new generic CI/worker sudo grant.
- Mac/Windows shared owner-native update-v2 --previous-root ABSOLUTE_IMMUTABLE_RELEASE_PATH. Stage build first, use independent owner terminal, existing owner-approved SSH and fixed V2 admin helper. Scoped device session, authoritative drain, durable one-shot installer intent, independent heartbeat and host mutex, immutable previous/target checks, central check immediately before switch, tunnel target/health and protocol readback, Windows approved release pointer update, automatic owned session completion. Native failures retain journal and central barrier. Uncertain API responses retain original request identity. Definite scope conflict records NOT_STARTED and does not poison next attempt.
- Existing Windows installed entry points were inspected read-only: update-windows-runtime.ps1/.mjs, windows-update.lock, start-approved-windows.ps1, approved-windows-release.json. New repo launcher uses shared release-cutover.lock; installed V1 updater must be retired/replaced by owner at coordinated cutover; do not run old/new updaters concurrently.
- Mac update-macos.sh invokes update-v2. Central-mode V1 update/handoff and unguarded replacement through connect are rejected. Mac legacy cutover launch jobs cleaned under V2 guard. Explicit legacy offline mode remains separate; no local production admission flag in BBC coordinator mode.
- VPS routine release retains existing fixed CI SSH command, digest/fingerprint validation, flock, root-owned helpers, backup, exact image ID and commit label, mount/unrelated container checks. New Python V4 supervisor uses same central API, host journal, heartbeat, and evidence-based automatic completion. It refuses V3 and unresolved host journals. Failures retain prior image/backup and enter recovery; no blind rollback or unlock.
- CI deploy requires COORDINATOR_MAINTENANCE_V2_CUTOVER_COMPLETE=true. V4 image smoke and build input updated. Existing VPS read-only status helper parses V2 deployment journal target; old global GET remains derived diagnostics, not independent authority.

## Validation
- Full TypeScript and Coordinator-only builds: PASS.
- Selected regression and new native supervisor tests: 143/143 PASS, 0 failed, 0 skipped. New six tests exercise real isolated SQLite session transitions with simulated native observations: success/scoped gate, install failure, lost begin response, global proof rejection, fixed admin request boundary, definitive scope conflict.
- Python V4 supervisor syntax compile and git diff --check: PASS.
- First run had three fixture mismatches: changed deployment evidence required, central first-connect now rejects replacing running runtime, Windows cannot validate POSIX chmod. Updated fixtures; rerun passed. POSIX permission check remains active on POSIX.
- No actual Docker image build, host replacement, real SSH admin request, production Firebase mutation or full native failure injection was performed. Windows/Mac installed runtime unchanged.

## Release blockers / next phase
Phase 4: stale-owner persisted recovery scan, administrator takeover/generation rotation, recovery of pending begin/transition by idempotency key, rollback and offline native recovery, unresolved publisher reconciliation and audited emergency revoke. First V3->V4 coordinated CUTOVER must bind imported closed session to authorized target/evidence; ordinary V4 routine deployment intentionally cannot open it. Need compatible rollback/backup evidence and protocol/device verification before global completion.
Phase 5: isolated VPS Docker/real native supervisor validation, actual Mac and Windows handoff/installer, race and interruption testing, narrow owner helper install/authorization checks, old Windows entry retirement, remaining legacy status/maintenance-only cleanup consumers. Phase 1 acceptance JSON remains NOT_RUN for full scenarios.
Phase 6: owner-authorized cutover, stage immutable builds, approved helper installation, backup/drain, migrate with admission closed, update intended workers, verify recovery/cutover proof, then enable CI gate and production acceptance. Never merge/push to main or deploy incomplete branch. No commit/push yet.
