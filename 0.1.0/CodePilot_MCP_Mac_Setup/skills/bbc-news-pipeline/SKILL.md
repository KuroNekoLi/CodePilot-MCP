---
name: bbc-news-pipeline
description: Run, resume, inspect, retry, validate or synchronize the complete BBC News to English Learning Player pipeline. Trigger on "BBC 同步", "執行 BBC 流程", "繼續 BBC 流程", BBC subtitle/material requests, or BBC Firebase synchronization.
---

# BBC News Pipeline v0.1.0

## Natural-language routing

Call `bbc_news_pipeline` first for all of these requests, including in a new conversation:

- 「BBC 同步」 — discover and claim eligible work through the shared Coordinator when configured, then continue stages from the returned central checkpoint.
- 「執行 BBC 流程」 — all stages, including Firebase sync and final remote verification.
- 「執行 BBC 流程，最多 N 部」 — same flow with the requested per-run discovery cap.
- 「繼續 BBC 流程」 — resume incomplete/retryable jobs before adding newly discovered videos.
- 「查看 BBC 流程進度」 — read durable job rows and report exact stages/errors.
- 「重試 BBC 流程失敗項目」 — retry only eligible retryable jobs.
- 「驗收 BBC 流程」 — use `action=validate` for each job with all three local artifacts; this performs full media decode, SRT structural checks and ELP Kit sidecar/schema/alignment validation, and compares current hashes. It does not perform language review or Firebase verification.
- First-time Firebase setup — use `action=configure-owner` with the ELP owner UID. Project and Storage bucket are fixed from the ELP project contract. Local Google ADC must already be configured for that Firebase/Google Cloud project.
- 「同步已驗收的 BBC 教材到 Firebase」 — use `action=sync` with a Video ID. CodePilot uses Google ADC and writes only under the single configured `users/{ownerUid}` namespace, then reads every uploaded object and index back. This stage requires passed semantic-review receipts and exact current media/SRT/sidecar hashes.
- 「只下載 BBC 新影片」 / 「只處理尚未完成的 BBC 字幕」 / 「只生成缺少的 BBC 教材」 / 「同步已驗收的 BBC 教材到 Firebase」 — constrain stages as stated and leave every other stage unchanged.

The default command includes every stage. No new/uncompleted jobs means report that fact and do not redo completed work. This Skill and its MCP registration are the source of routing behavior; Memory is only supplementary.

## Fixed locations and identity

- Source channel: `https://www.youtube.com/@BBCNews/videos`
- Local source of truth: `/Users/linli/Library/Mobile Documents/com~apple~CloudDocs/英文學習`
- Existing ledgers: `/Users/linli/Desktop/BBCNews_links.txt` and `/Users/linli/Desktop/BBCNews_progress.csv`
- Primary identity: YouTube Video ID. Also record SHA-256 for each validated media, final SRT and `.learning.json`.
- Temporary ASR, candidates, logs and work files live outside the source-of-truth tree. Never create another formal learning library.
- Do not rename/reorganize unrelated materials. Reuse a matching Traditional Chinese topic folder; only create a category after scanning the live tree.

## Durable task handling

### Central Coordinator mode

When `BBC_WORKFLOW_COORDINATOR_URL` is configured, the central VPS is the only job and lease authority. The tool requires the provisioned `BBC_WORKFLOW_WORKER_ID` and `BBC_WORKFLOW_WORKER_TOKEN`. It fails closed if the Coordinator is unreachable; never use the local SQLite ledger or locally recover a lease in this mode. A first `action=run` performs metadata-only discovery, creates central jobs idempotently and claims one eligible job. `action=status` queries central rows. The API does not copy old Mac CSV, TXT or SQLite files automatically; legacy history migration is a separately reviewed, dry-run-first operation.

Use the returned `coordinator_job_id` and `fencing_token` on all remote lease, artifact, receipt and checkpoint actions. BBC authorization is worker-level: an admin-provisioned `bbc.pipeline` grant (or a legacy BBC stage grant during compatibility) permits that registered, non-revoked Worker to claim every BBC stage. New BBC Workers default to `bbc.pipeline`; they do not need per-stage approval. Use `action=capabilities` to report or update locally detected BBC tools; this data does not prove that a tool ran or that validation passed. BBC tool inventory is stored separately from legacy capabilities used by other Workflows. Keep Coordinator identity checks, workflow scope, lease, heartbeat, fencing, checkpoints, artifact hashes, stage quality gates, ELP Native Validation, Maintenance/Drain and server-owned Firebase Publisher intact. API job and artifact reads still require the current lease and fencing token.

For shared artifacts, store a working copy under `BBC_WORKFLOW_ARTIFACT_DIRECTORY` (defaults to `.bbc-workflow-artifacts` under the current directory), then call `artifact-upload` with its absolute path. Worker uploads and downloads stream with a 256 MiB upper bound; the configured server limit and aggregate quota also apply. The server verifies SHA-256, size, content-addressed storage and live fencing, reserves capacity, and caps concurrent uploads (default four). A retryable 503 UPLOAD_BUSY means preserve the checkpoint and retry with backoff. Use `artifact-list` and `artifact-download` to resume by hash. Central checkpoints must contain portable identifiers, hashes, schema/validator versions and dependency hashes; never put a local absolute path in central metadata. Share required verified audio and other artifacts within the server limits; never depend on a different Worker’s local cache.

Submit a quality receipt only after the named validation was actually performed. **In Coordinator mode, use `publication-prepare` and `publication-status` with the server-owned fenced Publisher; direct Worker `action=sync` is disabled.** Do not run Firebase writes from a Coordinator worker: a local ADC credential cannot be revoked atomically with its SQLite lease. A successful publication requires the real Publisher receipt and remote readback; missing Publisher configuration fails closed. Do not use the legacy local flow when the Coordinator is required.

The compatibility local workflow below applies only when no Coordinator is configured and `BBC_WORKFLOW_REQUIRE_COORDINATOR` is not enabled. Production Workers must keep that flag enabled.

The MCP tool `bbc_news_pipeline` owns the CodePilot-local SQLite job ledger (`bbc-pipeline.sqlite3` in the configured CodePilot data directory), stage events, atomic claims, 5-minute worker leases, heartbeat and checkpoint state. For 「執行 BBC 流程」 or 「繼續 BBC 流程」 call it with `action=run` (the default) and the requested `limit` (default 50). This incrementally reads channel metadata, imports legacy incomplete jobs, recovers expired leases and returns a bounded prioritized work list with this Skill. It does not claim that the downstream stages have run. `action=discover` performs metadata/import only. Use `action=recover` to turn expired worker leases into retryable jobs while preserving the current stage and all artifacts. Use `action=heartbeat` during long-running work. Claim before file work; do not process the same Video ID from another worker. Persist every completed stage and its content hash before moving forward. Keep semantic work, source/model versions, uncertainty notes and evidence references in checkpoint data. Retry a stage only after classifying the error. Never erase history or mark an incomplete job complete. A user request to run/retry the BBC pipeline authorizes using the existing `youtube-download` workflow for the DOWNLOAD stage; do not require a separate rights-basis URL. Downloads must still be limited to media the user is authorized to download, with no DRM, paywall or access-control bypass.

### Stage transition status semantics

- `claim` starts or reclaims one job as `RUNNING` and assigns its worker lease. Heartbeat during long stages so the lease remains valid.
- After a non-final stage has passed its completion checks, use `action=advance` with the matching `video_id`, `worker_id` and `stage`, plus any `patch`/`checkpoint`. It records the stage checkpoint as `PENDING`, advances to the next stage, and releases the worker lease. Do not send `stage_status` with `advance`.
- If using `action=checkpoint` directly, `stage_status="PENDING"` means the current stage is done and advances the job. Other statuses such as `RUNNING`, `RETRYABLE`, `BLOCKED` and `REVIEW_REQUIRED` keep the job at the current stage.
- `stage_status="COMPLETED"` is reserved for a fully verified `FINAL_VERIFICATION` checkpoint with all required artifacts and quality/Firebase evidence. It does not mean “this non-final stage is complete.”
- `advance` is not valid for `FINAL_VERIFICATION`; complete that stage only through `checkpoint` with `stage_status="COMPLETED"` after its final gates pass.
- BBC-specific validation, lease and stage errors are returned as `BBC_*` codes. Check those before diagnosing a Trust permission failure.

## Stages and contracts

Each stage consumes the preceding accepted artifact and returns an artifact path/hash plus a checkpoint. Stage completion is recorded only after its completion and quality conditions pass. Transient network, process, disk and service failures are `RETRYABLE`; invalid/missing rights, ambiguous source, failed semantic review, iCloud-not-local, schema incompatibility or remote mismatch is `BLOCKED` or `REVIEW_REQUIRED` as appropriate. Retry uses bounded backoff (1, 2, 4 attempts; stop and report after the fourth failure). An artifact change invalidates dependent checkpoints.

1. **Discovery** — Input: channel listing + both existing ledgers + local media/SRT/materials. Output: de-duplicated Video ID queue, including incomplete history. Completion: every candidate is classified as new, incomplete, already complete or excluded. Listing failures preserve prior queue. Page through results; bounded batches only.
2. **Download** — Input: claimed Video ID from the BBC queue. Call `youtube_download_workflow` and follow its returned Skill/script; download only that explicit ID to a per-job temporary directory outside the formal English Learning folder. Do not run downloader channel discovery, edit `BBCNews_links.txt`/`BBCNews_progress.csv`, or pass `--links`/`--progress` from this stage. Use `--full-decode`; accept only a successful result with matching Video ID, media probe, full decode and SHA-256. Checkpoint the accepted temporary path/hash. Keep one BBC queue and one set of BBC ledgers. Download success does not complete a video job; one failure does not stop other IDs.
3. **Classification** — Input: title, description, content evidence, live folder names and analogous prior categorizations. Output: selected existing category or reasoned new Traditional Chinese category. Title-only categorization is insufficient.
4. **Transcription** — Input: verified complete media. Output: raw English transcript and timing, model/runtime information, language/confidence/uncertainty record. Use installed local Whisper when healthy; inspect the full duration, boundary windows, long silence, missing speech, repetition/hallucination, and non-English interviews. Re-recognize uncertain/non-English spans using a suitable model. Raw ASR is never publishable.
5. **Subtitle Generation** — Input: complete reviewed transcript/timing and language map. Output: bilingual SRT with paired English/Taiwan Traditional Chinese cues. Preserve source timing except documented necessary repairs. Translation is contextual and faithful; distinguish assertions from established facts and preserve source-language attribution.
6. **Subtitle Review** — Input: full bilingual draft plus full audio and program context. Output: final reviewed SRT, review coverage, unresolved audio doubts and change log. Perform substantive English correction, Taiwan Traditional Chinese translation review, then a separate full contextual language pass. Do not claim full coverage from regex/schema checks or samples. Replace the final SRT in place only after review; no backup SRT. A changed SRT marks dependent learning content `STALE`.
7. **Learning Content Generation** — Input: only final reviewed English SRT and current ELP v1.2 Kit contract. Output: same-stem `.learning.json` built with existing `skills/learning-content/chatgpt-learning-kit/learning_kit.py`. Read its `SKILL.md`, `candidate-contract.json` and workflow; every chunk is semantically authored and read twice. The active ChatGPT Agent performs teaching authoring/review; no paid API or low-quality machine translation is assumed.
8. **Content Validation** — Input: final SRT, sidecar, media and manifest. Output: schema/UTF-16 offsets/subtitle index/exact text anchors/source hash/dependency hashes/import compatibility report. Any SRT/schema/media hash change invalidates dependent checks. A valid schema alone does not prove pedagogical quality or app acceptance.
9. **Local Publication** — Input: all local gates pass and SRT/material names are final. Output: atomic publication into one scanned topic folder, with audio/SRT/sidecar identities aligned. Recheck hashes and avoid overwriting different existing bytes. Update only BBC rows in the established ledgers after successful local publication.
10. **Firebase Synchronization** — Input: the configured ELP owner UID, local Google ADC, locally available files, passed semantic-review receipt and exact current hashes. Output: incremental upload/overwrite/skip result and remote readback. Uses the verified ELP media asset, material, bilingual subtitle-track, learning-current and libraryChanges schema. Same bytes are skipped. All bytes are uploaded and verified before their Firestore index is published. Writes use direct ELP user paths and update-time preconditions; no remote deletion API exists. Firebase Admin/ADC requests bypass Firebase Security Rules, so CodePilot enforces a single configured Owner UID and validates each ELP document shape locally. Never print or persist access tokens. Stop on stale hashes, ADC/IAM failure, conflicting remote material, incomplete upload or mismatched readback.
11. **Final Verification** — Input: local and Firebase artifacts/index. Output: ID/path/hash comparison, stage ledger update and final report. Read back remote files and index. Only then set job `COMPLETED`. Remote mismatch keeps it retryable/blocked.

## ELP import contract

The canonical ELP artifact is adjacent same-stem `<audio-or-srt-base>.learning.json`, schema `learning-v1`, with item/occurrence anchors based on exact SRT text and UTF-16 offsets. Use the installed Kit to create IDs, hashes, offsets and validate; never hand-author those derived fields. ELP `skills/learning-content/WORKFLOW.md` describes chunk candidates, full second-pass review and atomic `finish`. Preserve its no-overwrite safety. App runtime acceptance is a separate gate and must be tested in ELP before claiming imported.

## Recovery and reporting

- Call `action=release` with the current worker and Video ID to relinquish a live lease without advancing. Never use `checkpoint(PENDING)` as a release operation: it advances a completed stage.
- Call `action=sync` directly at FIREBASE_SYNCHRONIZATION. It automatically claims the lease; do not preclaim. Only its verified remote readback can advance to FINAL_VERIFICATION.
- For an unleased, unfinished FINAL_VERIFICATION job lacking Firebase receipts, use `action=recover-stage` with its Video ID. Recovery requires existing passed local quality gates, a matching on-disk validation receipt and exact current artifact hashes; it records STAGE_RECOVERED and returns the job to FIREBASE_SYNCHRONIZATION. It never changes material bytes or declares completion. Then call sync directly.

Persist worker, lease expiry, stage, attempt, source/model versions, SHA-256 values and redacted error class. After MCP restart, read the SQLite jobs and resume from the last verified checkpoint. If an input hash has changed, mark downstream outputs `STALE`. Do not re-run passed expensive stages unless invalidated. Report discovered/new/incomplete/skipped/failed counts, each blocker, local publication, remote upload/readback and exact evidence. Never label an unrun or mocked check as passed.

## Current implementation boundary

The MCP includes durable Video ID state, stage events/checkpoints, worker lease primitives, incremental metadata discovery/import, local ELP Kit validation and a direct Firebase sync action. The current Agent performs ASR, semantic subtitle/content authoring and review, then calls `action=sync` after local publication and validation. This CodePilot build currently requires Google Cloud SDK Application Default Credentials (`gcloud auth application-default login`) with project IAM access; Firebase CLI login alone is not an ADC credential. Do not simulate missing work by writing stage completion checkpoints.

### Safe maintenance and deployment
- Call `maintenance-enter` on the running, maintenance-capable Gateway. Record its generation. New claims (including Firebase auto-claims) are refused; discovery pauses. Existing workers may heartbeat, checkpoint and release their current stage. Stop at the checkpoint; do not claim the next stage until maintenance ends.
- Already-started Firebase sync retains its original lease through verified final completion. No intermediate release/reclaim gap.
- Call `drain-status`: deploy only if enabled=true, drained=true, active_count=0, expired_count=0, deployment_id=null. Expired RUNNING jobs are blockers, not proof of process termination. Automatic expiry recovery is suspended during maintenance. Verify an expired worker really stopped before leaving maintenance and recovering it; never force-clear a possibly live writer.
- Use `node scripts/codepilot.mjs update --bbc-drain-generation GENERATION`. After successful build, the launcher atomically reserves the drained generation before stopping the Tunnel. A healthy restart releases only the reservation. Maintenance stays enabled until live acceptance and explicit `maintenance-exit` with matching `maintenance_generation`.
- If restart fails, reservation and maintenance persist. Verify actual runtime status before manually releasing the exact reservation using `node scripts/bbc-drain-control.mjs release GENERATION DEPLOYMENT_ID` with the same CODEPILOT_DATA_DIR. No automatic unpause.
- Initial rollout from a pre-maintenance Gateway needs a cooperative stop of new work and verified zero running jobs before restart: the old binary cannot enforce the new claim gate. Do not simulate enabling the feature by writing SQLite directly or invoking an offline mode setter. Ordinary non-guarded launcher updates remain available but are not a BBC-safe drain procedure. Drain covers this BBC SQLite queue only, not unrelated Gateway operations.
