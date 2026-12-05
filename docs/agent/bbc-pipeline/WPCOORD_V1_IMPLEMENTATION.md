# Workflow Coordinator V1 — Implementation and Operations

This is a staging implementation plan, not a production cutover. The coordinator runs as a separate HTTPS API service and owns a local SQLite database on its Docker volume. Workers use the API; SQLite must not be shared over a network filesystem. The existing VPS and ELP Firebase were not modified.

## Architecture

- `src/coordinator/store.ts`: versioned SQLite schema, workflow/jobs/workers, leases and fencing, idempotency, content-addressed artifact metadata, quality receipts, publications, events, CSV export and storage statistics.
- `src/coordinator/server.ts`: `/api/v1` worker/admin API, strict request schemas, hashed worker bearer tokens, structured errors, health/readiness, read-only dashboard and GC preview.
- `src/coordinator/bbc-client.ts`: BBC workflow definition, HTTPS worker client, metadata-only source discovery, claim/lease/checkpoint, artifact transfer, receipt and publication calls.
- `src/workflows/bbc-pipeline.ts`: routes status/discovery/claim/lease/checkpoint and shared artifact/receipt/publication actions through the coordinator whenever `BBC_WORKFLOW_COORDINATOR_URL` is set. A configured central connection failure does not fall back to the legacy local ledger.
- `skills/bbc-news-pipeline/SKILL.md`: adds the “BBC 同步” trigger and central-mode instructions. Legacy local behavior remains available when central mode is not configured.
- `Dockerfile.coordinator`, `docker-compose.coordinator.yml`, `deploy/Caddyfile.coordinator.example`: deployment artifacts only. They are not installed or applied to `/opt/migration`.

The coordinator never launches a process on a worker and does not own Whisper/FFmpeg/yt-dlp/Firebase credentials. Workers report only capabilities that have been checked on that machine. BBC stages route by capability (`bbc.pipeline`, `youtube.download`, `asr`, `bbc.classify`, subtitle, learning, ELP validation, library publication and Firebase publish/readback). Stage transitions require configured artifact and dependency-bound receipt gates; the native validation stage requires `elp.native.validate`. Lease expiry and retries use server time. Artifacts are content-addressed; the default maximum is 20 MiB per file and 1 GiB total. Audio is not bulk-migrated.

## API and Worker Setup

Build with Node 22+ in the package directory:

```sh
npm ci
npm run build
npm run test:coordinator
npm run test:bbc-pipeline
```

The following environment variables belong in a protected OS/runtime secret store or an untracked deployment environment file. Never commit their values:

- Server: `WORKFLOW_COORDINATOR_ADMIN_TOKEN` (at least 32 characters; generate high-entropy bytes), optional `WORKFLOW_COORDINATOR_DASHBOARD_TOKEN` (separate read-only token), `WORKFLOW_COORDINATOR_DATA_DIR`, `WORKFLOW_COORDINATOR_PORT`.
- Worker: `BBC_WORKFLOW_COORDINATOR_URL` (HTTPS except loopback development), `BBC_WORKFLOW_WORKER_ID`, `BBC_WORKFLOW_WORKER_TOKEN`, `BBC_WORKFLOW_ARTIFACT_DIRECTORY`.
- BBC local runtime: `BBC_LIBRARY_DIRECTORY` for the worker’s ELP library, plus its actual downloader/FFmpeg/Python/Whisper/ADC configuration.

After deploying to an isolated staging endpoint, register the immutable workflow once and provision each worker separately:

```sh
WORKFLOW_COORDINATOR_ADMIN_TOKEN='...' BBC_WORKFLOW_COORDINATOR_URL='https://<approved-host>' npm run coordinator:bootstrap -- workflow
WORKFLOW_COORDINATOR_ADMIN_TOKEN='...' BBC_WORKFLOW_COORDINATOR_URL='https://<approved-host>' BBC_WORKFLOW_WORKER_ID='<stable-worker-id>' BBC_WORKFLOW_CAPABILITIES='bbc.pipeline,youtube.download,asr' npm run coordinator:bootstrap -- worker
```

Worker registration prints a bearer token; store it in the worker’s protected secret store. Repeating the same stable identity returns the same token. To rotate access, revoke the old worker ID and register a new one. Add capabilities only after their runtime is verified. Worker identifiers separate device, runtime, session and instance. Admin credential provisioning/revocation is a control-plane action, not exposed to regular workers.

`bbc_news_pipeline` supports central `run`, `discover`, `status`, `claim`, `heartbeat`, `release`, `recover`, `capabilities`, `checkpoint`, `advance`, `validate`, `artifact-upload`, `artifact-download`, `artifact-list`, `quality-receipt`, `publication-prepare`, `publication-readback` and `sync`. All mutating worker requests need the current `coordinator_job_id` and `fencing_token`. Artifact upload paths must be absolute and under `BBC_WORKFLOW_ARTIFACT_DIRECTORY`. Central checkpoint metadata must not contain local file paths. Central `validate` and `sync` require the worker’s local artifact paths to already exist under `BBC_LIBRARY_DIRECTORY`; paths are used only for the current request and are never stored in the coordinator.

The HTTP API includes worker/admin routes under `/api/v1`, `/healthz`, `/readyz`, and a read-only `/dashboard`. Dashboard access requires the separate `WORKFLOW_COORDINATOR_DASHBOARD_TOKEN`; it never uses the admin token. The admin API exposes CSV export and an artifact GC preview. The GC route only lists old unreferenced content; it does not delete files.

## Staging Deployment Proposal

The current OVHcloud VPS audit supports SQLite on a local Docker volume. Host resources observed on 2026-12-05 were 2 vCPU, 3.7 GiB RAM with around 1.3 GiB available, and 22 GiB free disk. Compose caps the proposed container at 0.25 CPU / 256 MiB with a 1 GiB artifact quota. This is a proposal for staging, not measured production capacity.

For a separately approved staging deployment, merge the Compose service into the existing Compose project without invoking a broad `down` or recreating unrelated services. Place the admin/dashboard tokens outside Git. Validate the Caddy diff using the actual existing domain and reload Caddy only after review. The included Caddy example intentionally uses `.invalid`. Do not publish port 8090 directly to the host. The Compose overlay joins the existing `migration` Docker network and adds only `migration-workflow-coordinator`. `docker compose config` passed locally with a dummy admin token; an image build could not run because the local Docker daemon was unavailable.

Suggested sequence after an owner-approved deployment window:

1. Review the service/volume/resource/Caddy diff and active-worker barrier.
2. Build only `workflow-coordinator`; check `/healthz` and `/readyz` on the private network.
3. Register the workflow and one staging worker; test TLS/authentication and dashboard access.
4. Run isolated acceptance tests against staging data. Do not import historical jobs or publish Firebase content during this smoke check.
5. Confirm database/artifact backup and restore drill before considering production cutover.

No deployment, Caddy edit, GitHub Actions workflow, cron change, production worker transition or Firebase write is performed by this implementation task.

## Backup and Restore

`scripts/backup-coordinator.sh` is intended for the host after the service is installed. It uses SQLite’s online backup API, copies immutable content-addressed artifacts, writes a gzip archive under `/opt/migration/backups/workflow-coordinator`, verifies the gzip, and retains 14 days. Schedule it only after reviewing host paths and backup storage capacity. It is not added to the existing VPS cron and has not been run on the live VPS.

For a restore drill, extract an archive into an isolated directory, run `npm run coordinator:verify-backup -- <sqlite-file> <artifact-directory>`, start a separate test instance against the restored copy, and confirm representative jobs/artifacts through the API. The live restore drill remains outstanding. Do not overwrite the production volume as part of a drill.

## Migration and Acceptance Boundaries

The central service and code support safe new jobs and a Firebase publication protocol, but legacy CSV/TXT/SQLite/Firebase history import is not implemented. Existing workers and local ledgers have not been snapshotted or migrated. No Lease barrier or production cutover has occurred. Before migration, build a dry-run reconciliation report over the active worker state, local SQLite, CSV, artifact manifests and Firebase readback; import conservatively and do not map legacy “complete” values directly to `COMPLETED`.

The installed dependency graph also reports an existing critical `cross-spawn` advisory (with a package update available) and moderate transitive MCP/Hono advisories (the audit command reports no safe fix for the latter at this revision). These were not caused or changed by this work and remain a security follow-up before exposing the existing CodePilot service to untrusted Windows-controlled input.

| Scenario | Current evidence |
|---|---|
| Two simultaneous claims, one winner | PASS: isolated worker-thread SQLite test |
| Expired lease, server time, fencing increments, stale rejection | PASS: isolated store test |
| Capability routing | PASS: required capability waits for eligible worker in isolated test |
| Artifact hash, stage gate, receipt and publication readback/idempotency | PASS: isolated store/API tests |
| HTTP auth, structured errors, worker revoke, artifact upload, restart | Partial: API auth/upload/gate tested; full coordinator restart restore test remains |
| macOS physical Worker against staging | NOT RUN |
| Windows clean-install Worker / CPU or CUDA Whisper / native validator | NOT RUN; requires Windows runtime |
| Firebase ambiguity recovery against isolated Firebase project | NOT RUN; central adapter uses the existing incremental sync/readback helper, but no staging Firebase write or failure injection was run |
| VPS Compose/Caddy deployment and resource sample | NOT RUN; deployment config untouched |
| Backup/restore drill | NOT RUN |
| Legacy history migration and active-worker barrier | NOT RUN |

The project’s existing BBC test suite passes for its local workflow. These tests do not prove Windows runtime support, cross-device file recovery, real Firebase publication, or safe production cutover.
