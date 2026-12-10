# Coordinator V5 — Agent-agnostic durable execution

> Implementation status: development branch only. This document describes the V5 changes present in this checkout; it does not attest to production deployment or end-to-end acceptance.

## Authority and compatibility

The VPS Coordinator remains the authority for job identity, current stage/status, leases, fencing, artifact references, quality receipts, publications and audit events. GPT, Muse and other agents issue intents through existing worker APIs. Agent-specific adapters translate input/output only; they do not establish a separate job ledger.

V5 keeps the existing `bbc-pipeline-v1` routes, job IDs, artifact hashes, stage sequence and receipt types. Lease renewal omits an implicit TTL and preserves the duration negotiated at claim. Runtime heartbeat retries only transient failures with a bounded budget; definitive fencing/revocation errors stop the operation. Coordinator time remains authoritative.

## Durable operations and recovery

V3 quality operations record a bounded `execution_history` in the job checkpoint: `operation_id`, `request_id`, operation name, canonical input SHA-256, stage, worker, fencing token, execution attempt, state and a bounded result summary. Reusing a request ID with different input is rejected. A completed request returns its recorded result. A request recorded RUNNING/FAILED is reconciled against current artifact and checkpoint references before retry.

Artifacts remain immutable and content-addressed. A correction uploads a separate correction record and a new transcript candidate; it never edits the original candidate. The current transcript reference changes only after both artifacts are registered. A corrected TRANSCRIPTION stage additionally requires a semantic review artifact and an `asr_review` receipt whose transcript SHA matches the current candidate.

Claim and recovery-claim callers may supply a stable UUID `request_id`. Retrying that exact call reuses the same Coordinator idempotency key. Fencing tokens still prevent a previous Worker from modifying state after lease expiration or recovery.

## Capability scheduling

The Coordinator keeps central workflow authorization distinct from a Worker’s declared tool capabilities. V5 registers granular media, ASR, subtitle, learning, ELP, artifact and publication capabilities. For Workers that opt into granular V5 declarations, claims require the current stage’s tool capability set, including artifact read/write where required. Legacy Workers with only the existing broad/legacy declarations keep the V4 claim path during rollout.

For TRANSCRIPTION, routing requires a registered, exact media-dependent ASR candidate, complete duration/coverage and all registered window references before allowing a semantic-only claim. Merely selecting the ASR path is insufficient. The additive semantic_only claim constraint is negotiated through muse_durable_recovery_policy; legacy publisher-only and GPT claims retain their existing contracts. Local recovery requires an explicit expected stage. Worker-pool slots and maintenance admission remain enforced by the Coordinator. Unsupported work waits for an eligible Worker.

## Cross-session Resume Context

After taking a live lease, an Agent can call `action=resume-context`. The returned `coordinator-resume-context-v1` includes the current objective and stage, completed and pending recorded operations, verified artifact/receipt references, review receipt summaries, unresolved issues, quality policy version and next legal operation. Credential-shaped fields and local cache paths are removed. It contains no model private reasoning.

## Local runtime and relay

The existing Windows Task Scheduler and macOS LaunchAgent supervisors continue to own the CodePilot Coordinator forward tunnel and bounded reconnect behavior. Muse Local Runtime uses separate Worker and connector credentials and a loopback-bound reverse SSH relay. V5 restarts only its own failed reverse-SSH child with exponential backoff capped at 30 seconds; the relay remains restricted to its assigned loopback listener. It does not expose the relay port publicly or modify Caddy configuration.

## Data migration

The V5 changes in this checkout require no Coordinator database schema migration. Job, artifact, checkpoint and receipt records remain in place; new execution history and correction references are additive checkpoint fields and new immutable artifact references. Existing SQLite and artifact volumes must be backed up and verified by the approved deployment procedure before any production rollout.

## Acceptance status

Local selective build/tests are evidence for code paths only. GPT Windows/Mac, Muse Windows/Mac, Cloud semantic execution, production failover, live Caddy/firewall behavior and the target BBC publication require production acceptance after Coordinator and Runtime releases. Never treat local fixtures as production receipts.
