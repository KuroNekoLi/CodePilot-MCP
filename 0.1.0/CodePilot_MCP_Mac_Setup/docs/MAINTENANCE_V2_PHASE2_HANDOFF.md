# Maintenance V2 - Phase 2 implementation and handoff

Baseline: 4be300223f8be73a889ab88f29a3931967207430.
Branch: feat/maintenance-v2. Status: central core implemented and tested in isolated Worktree. NOT authorized or ready for production deployment.

## Implemented
- maintenance.ts: persistent session schema v4, GLOBAL and WORKER (stable registered device ID, all aliases and slots), atomic exclusive-scope begin, generation/state_version/owner CAS, manual drain/complete/cancel, heartbeat and owner-requested recovery, coordinator_events audit, scoped status, shared live/expired lease evaluator.
- V3->V4 upgrade rejects live/unresolved publisher leases and creates a closed RECOVERY_REQUIRED global cutover session even if V1 was OFF. V1 row is archived in session evidence and retired. Preserve existing job/artifact/quality data. Schema v4 without required table/index fails closed.
- store.ts: shared transactional gate for new ordinary/recovery claims, discovery begin, authenticated unswept createJobs and server-owned Publisher claim. Existing fenced work can finish/checkpoint/release; scoped device barrier does not block unrelated device or central Publisher. Unresolved expired publisher ownership is separately counted and blocks global drain.
- maintenance-api.ts/server.ts: authenticated /api/v2/maintenance status/session/create/heartbeat/transition, strict validation, per-principal idempotency, ownership/role checks, explicit old V1 mutation 426 UPDATE_REQUIRED. Worker mutations require x-maintenance-protocol: 2. Cached claim responses are revalidated against current lease/fence/slot. Worker cannot enter GLOBAL or take over others. V1 admin GET remains a read-only derived projection for diagnostics; no second central business flag.
- bbc-client/preflight/bootstrap: V2 header/readiness requirements; propagate maintenance_control through worker status. Agent allocation respects central device admission. Local legacy flag and old lifecycle scripts remain during isolated development, to be removed/replaced in Phase 3.
- Dockerfile includes new modules. Coordinator test runner includes maintenance tests.

## Test evidence
Local Windows Node 22, isolated SQLite fixtures, local HTTP test servers, mocked external endpoints. No production request.
- Full TypeScript build (tsconfig.json): PASS.
- Coordinator-only build (tsconfig.coordinator.json): PASS.
- Selected regression: 101/101 PASS, 0 fail, 0 skip. Test files: maintenance.test.js, store.test.js, server.test.js, bbc-client.test.js, bbc-bootstrap.test.js, bbc-preflight.test.js, bbc-pipeline.test.js.
- New maintenance tests (5): device/alias scope, live lease drain and permitted old work, discovery/global admission, ownership/conflict/idempotency, expired job vs stale owner, migration preserving data (combined into five tests). Existing HTTP test revised to assert old API/worker protocol 426 and forbidden global worker 403.
- git diff --check: PASS. Docker image not built or deployed; native Mac/Windows/VPS deployment, actual recovery and final real publication not tested.
Reproduce from package: npx --no-install tsc -p tsconfig.json; npx --no-install tsc -p tsconfig.coordinator.json; node --test --test-concurrency=1 dist/coordinator/maintenance.test.js dist/coordinator/store.test.js dist/coordinator/server.test.js dist/coordinator/bbc-client.test.js dist/workflows/bbc-bootstrap.test.js dist/workflows/bbc-preflight.test.js dist/workflows/bbc-pipeline.test.js.
Phase 1 acceptance JSON remains planned_not_executed: this is partial local evidence, not Phase 5 full fault-injection or Phase 6 live acceptance.

## Mandatory Phase 3 follow-up
1. Do NOT merge/push to main or deploy this branch as-is: old deployment scripts and image smoke gate expect schema 3; old script reads removed coordinator_maintenance table. It must not be able to reopen V4 cutover admission.
2. Bind native independent supervisor evidence to a session, generation, immutable target, durable intent and host mutex. Implement DEPLOYING/VERIFYING/ROLLING_BACK completion only on verified evidence, never worker self-assertion. Current deployment transitions return MAINTENANCE_EVIDENCE_UNAVAILABLE deliberately. MANUAL only completion/cancellation uses no-side-effects declaration; do not treat it as deployment proof. Authenticated worker/aliases share the existing credential trust boundary; owner checks distinguish worker IDs, not separate chats using one credential. Consider operation-specific ownership capability in native lifecycle.
3. Enumerate actual Windows installed launcher, Mac independent Terminal handoff, CI fixed deployment SSH and all old local drain/maintenance consumers. Replace local business flags and release reservations in Coordinator mode; keep native mutex and receipts. Worker-scoped update normally does not pause central or other device. Update status helpers, smoke checks, scripts/bbc-retention-cleanup.py and docs to V4; do not add second writable authority. Remove obsolete maintenance mutation/test bridge as appropriate; current internal bridge writes same session store only and is not exposed to HTTP.
4. Stage one-time breaking cutover, pause auto-deploy with approved control, migrate and keep global admission closed until intended V2 devices verified. No credential changes or data loss. Preserve rollback path before any new mutations.
5. Distinguish host observations from central status and validate evidence source, action request IDs, error blocker details and retryability. Refine API contract where needed; raw native evidence is not trusted.

## Mandatory Phase 4 follow-up
Recovery/takeover and emergency revoke routes are admin-only but currently fail closed with MAINTENANCE_EVIDENCE_UNAVAILABLE. Add server-side recovery scan, safe evidence-based recovery, rotated ownership, audited independent Native SSH fallback. Heartbeat timeout currently rejects further transitions/heartbeat but does not automatically persist RECOVERY_REQUIRED; existing barrier stays closed. Add owner staleness scan and bounded heartbeat/idempotency retention; never auto-unlock on time. Unresolved publisher writes require verified stop/reconciliation. Do not bypass safety by editing SQLite directly.

## Phase 5/6 gates
Run all 21 P0 scenarios in acceptance matrix including independent transaction race, native failure injection, active publisher, old protocol, backup/migration and rollback. Real production publication must be verified separately after authorized cutover. No new deployment or production maintenance in Phase 2.
