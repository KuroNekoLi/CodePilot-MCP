# Coordinator V5 — Recovery runbook

> Development runbook. Follow the existing production maintenance, backup, deploy and rollback runbook for any live release.

## Resume after a lost MCP response

1. Reuse the original `request_id` for a claim or recovery-claim. Do not issue a second claim merely because the first tool call timed out.
2. After obtaining the live lease, read the Coordinator job and call BBC Pipeline `action=resume-context` with its `coordinator_job_id` and `fencing_token`.
3. Compare the recorded execution history with registered artifact and receipt references. A RUNNING operation may have completed its upload/checkpoint before the response was lost.
4. Reuse an artifact only when its content hash and dependency hash match the current checkpoint. If a completed operation has the same `operation_id` and input SHA, replay returns its recorded result. Reusing the ID with changed input is a conflict.
5. Retry a FAILED/RUNNING operation only after reconciling what the Coordinator already committed. A lease loss requires a fresh claim and fencing token; never let the stale Worker submit new artifacts or checkpoints.

## Correct an ASR transcript

1. Preserve the original `asr_candidate` SHA and all saved ASR windows.
2. Write a `bbc-transcript-corrections-v1` file bound to the exact original candidate and media SHA. Each segment correction must identify the exact original text, corrected text, rationale and evidence source.
3. Run `quality-v3 correct`. This creates a separate immutable correction record and corrected transcript candidate.
4. Review every segment of the new candidate. Hash each exact segment into `muse-semantic-review-v1`, then run `quality-v3 revalidate` or the shared `yt_asr_complete_start` validator.
5. Advance only after the Coordinator has the matching review artifact and `asr_review` receipt. The corrected transcript SHA is part of that gate.

If evidence is inconclusive, do not invent wording or accept an unresolved segment. Use targeted ASR or original-audio review under the quality policy, or leave the task `REVIEW_REQUIRED` for a suitable Worker.

## Worker offline or lease expired

The Coordinator preserves uploaded artifacts and checkpoints. Let the lease expire or use the approved release/recovery operation; do not force-stop an active Worker or alter its fence. A new eligible Worker claims with a new fencing token, reads Resume Context, reuses valid central artifacts and waits if its declared capability set does not meet the current stage requirements. Muse local-runtime recovery uses yt_task_recovery_claim with the exact expected_stage and expected_status; semantic-only recovery for TRANSCRIPTION requires verified full ASR references. Semantic-only gateways may correct/revalidate ASR or compare/freeze subtitles, but cannot run Whisper, download media from YouTube or publish.

## Production deployment

Use `BBC_COORDINATOR_PRODUCTION_DEPLOYMENT.md` and `COORDINATOR_CICD.md`. Before deployment, inspect Active Lease and Maintenance ownership, request a safe drain, verify Coordinator and artifact backups, and deploy only the pushed `main` commit through the approved immutable image flow. Preserve the SQLite database, artifact storage, Firebase materials and publication records. Verify readiness, image revision, Maintenance state, worker/runtime compatibility and production readbacks before closing acceptance.
