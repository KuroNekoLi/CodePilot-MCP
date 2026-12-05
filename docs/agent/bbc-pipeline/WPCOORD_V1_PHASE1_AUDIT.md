# BBC Workflow Coordinator V1 — Phase 1 Audit

Date: 2026-12-05 (Asia/Taipei)  
Scope: CodePilot-MCP source and the named English Learning Player checkout. This is a source/configuration audit, not a production runtime attestation.

## Status

**Phase 1 audit is complete; the V1 staging implementation is in progress in an isolated worktree.** The baseline source audit below is verified against CodePilot-MCP `main` at `0a4b74923ee1ec8336aa2108146cc28c0eb4ab29`; the VPS facts are from a read-only SSH session on 2026-12-05 UTC. No VPS service, data, deployment file, or running worker was changed. The SSH helper reported `key_installed` after trying existing authentication; it created a dedicated local identity and installed its public key for the `ubuntu` account. The private key is outside the repository under the protected `~/.ssh/codepilot-vps` directory.

An initial lookup used stale project ID `c917a902-1421-404f-9e04-a4bde5a09244` and returned `PROJECT_NOT_APPROVED`. Full Trust registration approved `CodePilot-MCP` as `p_e39688b02d104131876865ee282fddc9`; ELP is separately approved as `p_e529120c2dac4df5ba23592885c15fd7`. A fresh `memory_query(mode=auto)` returned no existing records (lexical mode; semantic search disabled). `code_intelligence_plan` was run for both projects; graph metadata was not usable because the worktree was dirty/unattested. Mandatory research persistence remains for end-of-batch proposals and readback. No direct Memory database access was attempted.

Standalone GitNexus tools are not available in this session. The available standalone Serena server confirmed `registerBbcPipeline` is imported and called by `createServer`; remaining findings below are verified from bounded source inspection. No external GitNexus graph claim is made.

## Repository State

- CodePilot-MCP source baseline: branch `main`, HEAD `0a4b74923ee1ec8336aa2108146cc28c0eb4ab29`. The original checkout accumulated user governance edits during this task (`package.json`, `src/git/workflow.ts`, `src/memory/code-intelligence.ts`, `src/git/governance.ts`, and `src/git/governance.test.ts`); those edits were not included in this implementation, staged, or reverted. Implementation is isolated in `/Users/linli/WebstormProjects/CodePilot-MCP-WPCoord-V1`, branch `codex/workflow-coordinator-v1`.
- English Learning Player: branch `main`, HEAD `3f5a43e`, one commit ahead of `origin/main`, with an existing untracked `tool/architecture_commit_gate.py`. This checkout was not modified.
- The prior BBC audit/progress documents describe earlier revisions and remain useful historical evidence; this report supersedes their source-revision and current-state assumptions only where stated here.

## VPS Audit

Target: owner-supplied OVHcloud VPS, Ubuntu host `vps-d3f1dd89`, SSH user `ubuntu`, port 22, deployment root `/opt/migration`. The SSH connection succeeded. All remote commands were read-only; Docker introspection used noninteractive `sudo` because `ubuntu` cannot access `/var/run/docker.sock` directly.

| Area | Observed state | Coordinator implication |
|---|---|---|
| Compute | 2 vCPU; 3.7 GiB RAM, about 1.3 GiB available and 0 swap at observation; load average 0.04/0.01/0.00 | Keep coordinator and artifact work bounded; enforce small container limits and avoid ASR on VPS. |
| Disk | 38 GiB ext4 root, 17 GiB used, 22 GiB free (45%); Docker images 5.056 GiB, reclaimable build cache 3.492 GiB | Small JSON/SRT/checkpoint storage is practical; apply explicit artifact quota/retention and monitor growth. |
| OS/uptime | Ubuntu, 42 days uptime | Existing stable host; no reboot or service restart requested. |
| Docker/Compose | Docker active; Compose project `zeabur-migration` uses `/opt/migration/docker-compose.yml`; services `caddy`, `fulltext-rss`, `linlinews`, `dictionary-api`, `twse-strategy-lab` | Reuse Compose, but add a separately named coordinator service with strict resource limits. Avoid `docker compose down` or broad `up` that could recreate unrelated services. |
| Existing containers | Caddy, MySQL 8.0, Dictionary API, LinLiNews, TWSE Strategy, Full Text RSS are running. Existing containers use `unless-stopped`. | Do not alter/restart these services as part of the coordinator deployment. |
| HTTP/network | Host listens on 80/443 and SSH 22; 8085–8088 and MySQL 3307 bind to loopback. UFW is active, inbound allow list is 22/80/443. | Expose only HTTPS through Caddy; keep coordinator port and all DB ports private. |
| Caddy | Container `caddy:2`; Caddyfile bind-mounted from `/opt/migration/Caddyfile`; three existing reverse proxies target Docker services. Caddy is not a host systemd service. Validation command did not return in the bounded SSH call, so syntax validation is **not verified**. | A production route change requires a reviewed Caddy diff and targeted reload; none was made. |
| Database | MySQL container `mysql:8.0`, observed version 8.0.46, port 3306 internally / `127.0.0.1:3307` on host, existing schemas include `linli_news`, `twse_strategy`, `zeabur`; max connections 151. | MySQL is available but shared by unrelated applications; a separate coordinator schema/user would add coupling. Do not expose it. |
| Backups | `/opt/migration/backup.sh` runs daily at 03:30 UTC via `/etc/cron.d/zeabur-migration-backup`; daily MySQL and LinLiNews SQLite compressed files exist, with `-mtime +14` cleanup. Latest Dec 4 MySQL/SQLite compressed backups passed `gzip -t`. Restore was not tested. | Add coordinator DB/artifact backup and a restore drill before production use. Existing backup script does not back up BBC/Coordinator state. |
| Deployment automation | Found `/opt/migration/apps/Dictionary-API/.github/workflows/deploy-vps.yml`, gated by `VPS_DEPLOY_ENABLED`; it builds/transfers only that image over SSH. `/opt/migration` root itself is not a Git checkout; root Compose/Caddy/backup files are outside a version-controlled repository. | Reuse the existing GitHub Actions pattern only in a new coordinator workflow; do not modify the Dictionary API workflow or root deployment files during implementation. |

The running container memory sample and Caddy syntax validation did not return within the bounded remote call. Host-level capacity, current Docker inventory, mount paths, service status, network listeners, firewall, Compose service list, MySQL version/schema names and backup file integrity were verified. No MySQL credentials or application secret values were read or returned.

## Current Dependency Map

```text
ChatGPT BBC skill discovery
  -> bbc_news_pipeline MCP tool (`src/index.ts` -> `registerBbcPipeline`)
      -> local `bbc-pipeline.sqlite3` in CodePilot data directory
          -> jobs + event ledger; claim/heartbeat/recovery/checkpoint
      -> yt-dlp metadata discovery
      -> Desktop CSV/TXT import (optional reads in source)
      -> iCloud English Learning tree scan and absolute-path artifacts
      -> local bbc-quality validator -> bundled ELP Kit Python validator
      -> Firebase sync adapter -> local gcloud ADC -> fixed ELP Firebase project/bucket
          -> Storage object bytes + Firestore indexes read back
```

The stage runner is not an autonomous execution service. The MCP tool discovers/imports and returns the BBC Skill; the current Agent performs semantic work. The generic YouTube Skill handles explicitly claimed download IDs. SQLite records state, but does not store/share the media, SRT, learning JSON, or validator receipts as independently resolvable remote artifacts.

### Data flow and authorities

1. `bbc_news_pipeline(action=run)` recovers expired local leases, discovers channel metadata, reads optional legacy ledgers and scans the Mac iCloud folder, then returns pending jobs and the Skill.
2. The Agent claims a Video ID and coordinates Download, Classification, ASR, bilingual subtitle writing/review, ELP Kit authoring/review, validation, local publication, Firebase synchronization, and final verification.
3. Checkpoints update one local job row and append an event. Artifact paths are absolute local paths; hashes are stored for media/SRT/learning JSON.
4. Firebase publication obtains ADC from the worker machine, writes fixed ELP paths, then reads Storage bytes and Firestore documents back. The adapter is not an ELP native app invocation and service credentials bypass Firestore Security Rules.
5. ELP's authenticated application sync and CodePilot's privileged adapter are separate paths. Do not conflate their authorization, consent, or runtime receipts.

### State machine and lease semantics

The job has one `current_stage` from `DISCOVERY` through `FINAL_VERIFICATION` and a single status from `PENDING`, `RUNNING`, `FAILED`, `RETRYABLE`, `BLOCKED`, `STALE`, `REVIEW_REQUIRED`, `CANCELLED`, or `COMPLETED`.

- Claim is a SQLite transaction with a conditional row update, so it is atomic only among processes sharing this one local SQLite file.
- Lease defaults to 300 seconds. Claim/heartbeat/recovery compare ISO timestamps computed from the worker's local system clock. Worker identity is a caller string, with no device/session/instance registry.
- Heartbeat updates only a live lease owned by the same worker. Recovery moves expired rows to `RETRYABLE`, increments retries, clears worker and lease, and preserves stage and checkpoint.
- A checkpoint requires the current owner and nonexpired lease. `PENDING` advances one stage; only final verification can become `COMPLETED`. Dependency hash changes invalidate downstream checkpoint data.
- There is no fencing token/generation. A remote stale worker and a new worker cannot be safely ordered by a shared coordinator today.
- Final verification checks booleans and a SHA-256-shaped receipt string in the checkpoint; source review did not find a generic receipt registry or coordinator-side cryptographic provenance verification.

## Legacy Data and Artifact Findings

- `BBCNews_progress.csv` and `BBCNews_links.txt` are read only in `discoverBbcChannel()` in the inspected CodePilot source. No CodePilot source writer for these files was found. The download Skill still offers optional `--links` / `--progress` writer behavior when explicitly used outside the BBC orchestrator; BBC instructions tell the agent not to use it for that stage.
- Current discovery uses `/Users/linli/Desktop/...` and scans `/Users/linli/Library/Mobile Documents/com~apple~CloudDocs/英文學習`. The quality and Firebase adapters independently hard-code the same iCloud root.
- Historical CSV rows are imported into SQLite and status text is kept in checkpoint metadata. Existing artifacts are inferred from local files; that inference is not a completed quality or Firebase receipt.
- Current source keeps a job row and event history, but does not yet define a dry-run migration report, central CSV exporter, cross-machine artifact manifest, content-addressed storage, retention quota, or garbage collection.
- Existing QA and Firebase evidence in earlier reports applies only to the listed historical test item and environment. It is not a current multi-worker, recovery-matrix, or global Firebase consistency acceptance.

## Cross-platform Runtime Findings

The launcher documentation supports running the same CodePilot source on Windows and macOS (Node 22+, npm, tunnel client, Git), with OS-specific credentials and data directories. This is useful platform/configuration infrastructure, but it does not establish that a Windows BBC worker can run the BBC stages.

BBC source has no PathProvider/ProcessRunner/Capability abstraction. It directly assumes the Mac iCloud library, Desktop ledger paths, Python executable and CodePilot-local SQLite. yt-dlp/ffmpeg names can be environment-overridden in parts of the flow, but the Whisper runner/model and Windows CPU/CUDA behavior are not implemented or verified. Windows runtime dependencies and ELP native validation capability have not been tested on a Windows host.

The registered natural-language triggers currently include “執行 BBC 流程”, “繼續 BBC 流程”, and Firebase-specific wording; the exact requested phrase “BBC 同步” is not explicitly named in the BBC Skill trigger list.

## Database Selection

**Select SQLite for V1.** One coordinator service owns one local persistent SQLite file; every Mac/Windows worker uses the versioned HTTPS API. A single writer service makes transactional atomic claim practical, reuses the current BBC schema/state code, and avoids coupling to the shared VPS MySQL. SQLite must stay on a local Docker volume and must never be opened over SMB, iCloud, or another network filesystem. The API is the only worker access path.

The VPS MySQL option is technically available (8.0.46, existing daily dumps) but serves unrelated applications. Reuse would require a new schema, least-privilege DB identity, credential delivery, migration from SQLite, and more coordination with the shared server. That operational coupling does not outweigh reusing SQLite for this small, API-mediated single coordinator. An online SQLite backup command and host backup script are now included; they have not been run on a deployed coordinator, and restore remains unverified.

| Criterion | SQLite (selected) | Existing MySQL (not selected for V1) |
|---|---|---|
| Code reuse/migration | Highest; current ledger already SQLite | Requires schema/driver/repository migration |
| Atomic claim | Transaction in one coordinator process; all workers go through API | Strong multi-client transactions, but not needed with one service owner |
| Backup/restore | New coordinator-specific backup/restore step required | Existing daily MySQL dump exists, but coordinator would join shared DB backup domain |
| VPS resources | Lower additional service load; 2 vCPU/4 GiB VPS supports small API | Existing MySQL already runs; additional DB load and operational coupling |
| Maintenance | One isolated local file, API boundary, explicit backup | Existing service/admin knowledge, but shared DB user/schema lifecycle |

The current VPS has 2 vCPU, about 1.3 GiB RAM available, no swap, and 22 GiB free disk. Proposed first staging container limits: 0.25 CPU, 256 MiB RAM, 1 GiB artifact quota, subject to measured startup/monitoring and owner review. No production service deployment is authorized by this report.

## Implementation Status and Remaining Plan

1. Complete a dry-run migration/reconciliation report over active workers, local SQLite, CSV/TXT, artifacts, quality receipts and Firebase readback; preserve originals and do not alter live jobs.
2. Add real platform capability probes and cross-device checkpoint restore validation; current worker capabilities are provisioned per device and must not overstate installed runtimes.
3. Exercise the central Firebase adapter against isolated staging artifacts and test failure after remote write; the adapter is wired to central receipts/publication state but has not been run against staging Firebase.
4. Run coordinator restart/backup/restore tests and the full race/failure acceptance matrix on isolated staging.
5. Perform Windows clean-install tests and physical macOS/Windows handoff checks when those hosts are available.
6. Verify Caddy syntax using the deployed configuration and sample container resource use after an approved staging deploy.
7. Establish the active-worker barrier and only then decide whether to migrate/cut over. The current task does not deploy, edit Caddy, touch production Firebase, or switch active workers.

## Explicitly Unverified / Blocked

- VPS Caddy syntax validation and coordinator container resource sample; current host/Compose/network/service/MySQL/backup inventory was verified read-only.
- CodePilot Memory approval and mandatory persistent readback of research claims.
- Actual SQLite ledger row counts and checkpoint inventory; source inspection does not imply live runtime database state.
- Windows BBC execution, Whisper backend, ELP native validation, and Windows Firebase ADC/IAM.
- Multi-device VPS runtime behavior, publication recovery against Firebase, coordinator restore, and real worker-to-worker artifact recovery. Unit/API tests are not physical-device acceptance.
- Current live worker/job state, active-worker barrier, legacy data reconciliation, restore drill and cutover safety.

No production data, Firebase state, service, worker, lease, or running process was changed during this audit.
