# Workflow Coordinator V1 Phase 4A Progress

Date: 2026-12-05 (Asia/Taipei)
Branch: `codex/workflow-coordinator-v1`

## Completed in this pass

- Confirmed the existing security overrides resolve `cross-spawn` and `@hono/node-server` to compatible patched versions; `npm audit` reported 0 vulnerabilities (0 critical, high, moderate, or low).
- Bumped the Coordinator SQLite schema to v2. V1 publication rows are preserved: verified rows map to `COMPLETED`, failed rows to `PERMANENT_FAILURE`, and unresolved rows to `RECONCILE_REQUIRED` with an explicit legacy reconciliation error. A simulated V1 `PUBLISHING` row survived migration and was read back as `RECONCILE_REQUIRED`.
- Removed Firebase publish/readback capabilities from default Worker identity and removed the Worker-authenticated publication readback route.
- Coordinator publication-prepare returns `503 COORDINATOR_SERVER_PUBLISHER_UNAVAILABLE` until a server-owned publisher is implemented. This prevents a queued request from being represented as a completed Firebase publication.
- Updated readiness to report the SQLite schema version.
- Coordinator tests: 13/13 passed. BBC Pipeline tests: 12/12 passed. TypeScript build passed. `git diff --check` passed.
- Built final Docker image `workflow-coordinator:phase4a-amd64`, `linux/amd64`, image ID `sha256:ee3cfaa6009fbcaf61aa932a39c5417d2f64f387a3dfdd9224d526d943ca24ef`. An ephemeral local container returned `{"status":"ok"}` from `/healthz` and `{"status":"ready","schema_version":2}` from `/readyz`; the smoke container was stopped and removed.

## Deliberately not deployed

The existing Firebase sync helper is a Mac-side legacy path: it reads `gcloud` ADC, hardcodes the production Firebase project/bucket, consumes paths in the local BBC library, and writes several Firestore documents sequentially. It is not a server-owned, generation-fenced publisher and cannot safely be reused for VPS staging as-is. This pass does not add such a publisher, immutable learning objects, Firestore commit/CAS fencing, Firebase Emulator integration, or the requested failure-injection/API acceptance suite.

Consequently, no Phase 4A Coordinator image was deployed to the VPS, no Firebase writes were attempted, no Mac Worker was pointed at a publisher, and no existing VPS service/configuration/volume was changed. The previously deployed Phase 3 staging service remains the active version; query it before any future deployment. Production BBC workers, Firebase content, and formal job sources were untouched.

## Remaining release gates

1. Implement a durable server-owned publisher that binds target UID/project/bucket from server-only configuration, validates Coordinator artifact and quality receipts, and never accepts Worker-supplied Firebase readback.
2. Use immutable, content-addressed Storage objects and atomically fenced Firestore metadata commits with a durable target generation; reconcile partial Storage/Firestore outcomes idempotently.
3. Add Firebase Emulator integration and failure injection for stale Worker, lease expiry, retry, duplicate intent, partial writes, restart, and readback paths.
4. Build and run the Linux/amd64 image, deploy only to the isolated VPS staging path, then exercise the real remote API and Mac Worker against isolated test data.
5. Record VPS before/after resource and existing-service health evidence, Memory Gateway proposal/review/readback state, and Windows real-device acceptance plan.

## Rollback procedure

No VPS change was made in this pass, so there is no deployed Phase 4A state to roll back. For a future authorized staging rollout, use the existing `scripts/rollback-coordinator-staging.sh` against the recorded prior staging image tag/digest, then confirm `127.0.0.1:18090/healthz` and `/readyz`. Keep the staging volume; do not delete or recreate it during rollback.
