---
name: bbc-news-pipeline
description: Run or resume shared BBC News to ELP workflow. Trigger on BBC 同步, 執行 BBC 流程, 繼續 BBC 流程 and related requests.
---
# BBC Pipeline — Coordinator first

## First call in every chat
Call bbc_news_pipeline action=preflight (or run, which preflights before any claim). On READY read action=skill and use action=run; status is read-only. Do not call an older tool without preflight: update the connected Runtime from the approved main release, refresh the Connector and verify the new tool schema. Never use local Firebase credentials or legacy files to compensate for a missing Coordinator.

On SETUP_REQUIRED, read the platform guide returned in guide, relative to the CodePilot Runtime root. Windows: docs/WINDOWS_BBC_SYNC_GUIDE.md; Mac: docs/BBC_COORDINATOR_TUNNEL.md and the common setup section of the Windows guide. Inspect next_actions; use already authorized local tools to prepare dependencies from official sources, confirm actual binary versions and configure persistent executable paths. Do not ask the user to paste credentials into chat. Obtain independent SSH public-key authorization and Worker provisioning via the existing approved admin mechanism. Keep admin credentials and Firebase Publisher credentials on the trusted admin/server side. DPAPI on Windows / Keychain on Mac protects the Worker token. Do not reuse another machine's private key, ID or credential. Never disable SSH host verification.

On UPDATE_REQUIRED verify Runtime/Coordinator compatibility; update only the outdated component using approved release and safe drain procedures. On BLOCKED repair readiness or identity; never claim locally, create a legacy ledger or directly publish. Re-run preflight after remediation. Do not automatically repeat installations or registration. The preflight detects readiness, not quality or an actual native validation result. Missing stage-specific tools (Whisper/model, native validation) require real tool checks before the relevant stage; if unavailable preserve verified artifacts/checkpoint and safely release for another Worker. Do not repeatedly reclaim a known blocked task.

## Central workflow
VPS Coordinator is the sole authority. Registered bbc.pipeline Worker may execute every BBC stage, not other workflows or admin actions. Report actual tools via action=capabilities; tool inventory is not authorization or evidence of validation. Use action=status for central jobs, action=run/claim for one eligible job, heartbeat regularly, and use coordinator_job_id and fencing_token for artifact, receipt and stage actions. Respect Maintenance/Safe Drain. Prefer an existing eligible task with trustworthy evidence; avoid completed, held or quarantined jobs. Use targeted video_id to resume an existing job without discovery. Never work a job without its current lease. Save portable checkpoint data, SHA-256, source/model versions, coverage, review decisions, unresolved doubts and dependency hashes; no other machine's absolute paths. Artifact upload/download verify SHA-256; worker bound 256 MiB, server quota and limits apply. Retry transient errors with bounded backoff; classify semantic/source uncertainty separately. Use release without advance when work cannot proceed. Advance only after the actual completion checks pass; don't treat structural validation as L5.

## Stages
1. DISCOVERY — central Video ID queue, metadata-only discovery, reuse existing jobs. Source BBC News channel. No local CSV/TXT imports.
2. DOWNLOAD — use youtube_download_workflow for the claimed explicit ID only, authorized media, no DRM or access-control bypass; complete full decode/probe/hash. Temporary cache under BBC_WORKFLOW_ARTIFACT_DIRECTORY. No desktop ledgers.
3. CLASSIFICATION — use content and existing central category evidence to choose Traditional Chinese category.
4. TRANSCRIPTION — use complete verified media and installed local Whisper; record model, runtime, language, timing, uncertainty. Inspect full duration, gaps, boundaries, non-English speech, repetition/hallucinations; target unresolved spans, preserve prior evidence.
5. SUBTITLE_GENERATION — bilingual English/zh-TW SRT, faithful contextual translation and timing, attribution and uncertainty preserved.
6. SUBTITLE_REVIEW — substantive English correction, Traditional Chinese review and separate full contextual language pass, verify original audio where necessary. Keep coverage and evidence, never equate structural checks with semantic review. Changed SRT invalidates dependent learning content.
7. LEARNING_CONTENT_GENERATION — final reviewed SRT only. Read bundled skills/learning-content/chatgpt-learning-kit/SKILL.md and candidate-contract.json, use learning_kit.py; semantic authoring and full second review by the active Agent. No low-quality automatic translation or paid API assumptions.
8. CONTENT_VALIDATION — validate current media/SRT/sidecar and dependency hashes, exact text anchors, UTF-16 offsets, ELP Kit schema and import contract. Submit actual named quality receipts.
9. NATIVE_VALIDATION — actual ELP native validator, not a mock, executable probe or structural substitute. Preserve receipt tied to exact hashes; if tool missing hand off safely.
10. LOCAL_PUBLICATION — prepare verified artifacts and central references, do not publish into Mac iCloud or a local authoritative library.
11. FIREBASE_SYNCHRONIZATION — use publication-prepare/status with exact manifest, idempotency and live fencing; only server-owned Publisher writes Firebase. No direct action=sync or local ADC. Preserve publication/readback receipts, don't duplicate a verified publication.
12. FINAL_VERIFICATION — verify actual Publisher receipt, matching hashes, central completion and CSV projection. No unverified COMPLETED. After remote Readback and CSV both pass and the Coordinator marks the job COMPLETED, delete only that Video ID's generated local working directory and scratch files; retain local artifacts for active or resumable jobs and unrelated user files.

## Compatibility
Only an explicitly configured BBC_WORKFLOW_MODE=legacy with no central URL and REQUIRE_COORDINATOR not enabled may use LEGACY.md. Normal production use is Coordinator-only even with no environment configuration. Do not automatically enable legacy.
