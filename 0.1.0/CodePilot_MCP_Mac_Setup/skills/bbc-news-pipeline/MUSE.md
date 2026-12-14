# Muse adapter — development workflow (not production-ready)

Use yt_worker_status to verify the dedicated worker and policy; use
yt_skill_manifest to obtain and hash-check the exact original Pipeline and Kit files.
The central Coordinator is the sole source of task state. Do not use a local ledger
as authority. Today-only is enforced on claim in Asia/Taipei.

Claim exact eligible video IDs only, using a unique request_id and explicit agent_slot.
Use the returned lease and fencing token for every tool operation. Renew before
expiry. Do not reuse a fencing token after lease loss. Signed transfer links expire;
verify SHA-256 and never log links or credentials. Register only authorized candidate
artifacts. The current yt_checkpoint writes progress or a failure/hold, not stage
completion. Do not fabricate receipt payloads or attempt direct Firebase writes.

When native tools are enabled and a legitimate job reaches NATIVE_VALIDATION,
call yt_native_start with the current lease and request_id, then poll yt_native_status.
Use yt_native_advance only after PASSED. If the Coordinator restarted, reconcile the
current job and revalidate; do not invent a result. The trusted server validates exact
current registered artifacts; no native evidence is supplied by Muse.

Publication tools, if explicitly enabled, require all existing V3 quality gates
and trusted server-native evidence. Use yt_artifact_list for the current manifest
and yt_publication_prepare with the same current lease, request_id and manifest hash.
If the response is lost, yt_publication_find resolves the original request ID.
Use yt_publication_status for readback state, never report completion unless the
Coordinator returns COMPLETED. Do not bypass the original Skill's semantic quality
requirements or use a synthetic fixture as production evidence.

The execution and completion adapters described below are implemented locally. Do not start a production or cron run with this development build. Keep the default read-only configuration until staging acceptance.

## Phase 3.2 experimental execution adapters

With explicitly enabled execution mode, call yt_discovery_start and poll
yt_discovery_status. The underlying existing discovery sweep uses the Taipei
today date range and never marks a scoped scan as a full historical sweep.
For a claimed DISCOVERY job, call yt_quality_start(operation=source-probe) and
poll yt_quality_status, then yt_stage_advance only when READY and source matches.
At DOWNLOAD, register the lawful media artifact first; run preflight with its
registered SHA, then captions, then advance. Never invent a full-decode receipt.
For TRANSCRIPTION, only eligible publisher paths may be claimed in execution mode.
Use captions, publisher-plan, publisher-sample and publisher-accept with the actual
review decision artifact. Publisher-sample still requires the genuine installed
Whisper sample model, not just text. On FALLBACK use central lease handoff to an
ASR-capable existing worker; do not claim an ASR job in Muse.
Compare/freeze require registered subtitle and semantic decision evidence, and
retain all existing review checks. The execution registry is process-local, not
a second task store. FINISHED means the adapter returned, not quality acceptance:
inspect its result and the central checkpoint. If a response is lost or the
gateway restarts, reconcile central state before retrying.
Phase 3.3 adds opt-in stage completion below. Keep production off until live acceptance.

## Phase 3.3 — semantic review and stage completion

When execution and completion flags are explicitly enabled, the following tools
are available. Claim the current stage anew after each successful advance.
Use yt_category_list to obtain fresh taxonomy, then yt_completion_start with
category, taxonomy_hash and a substantive reason. Root or placeholder category
is not a valid final choice. If no current category fits, the existing Publisher
handles creation from the exact taxonomy snapshot.

At SUBTITLE_GENERATION: generate a bilingual SRT based on the accepted transcript
and actual source evidence; register bilingual_srt_candidate with dependency_hash
equal to media SHA. Perform a contextual bilingual review. Register
muse_translation_review with dependency_hash equal to candidate SRT SHA. Its
JSON schema is muse-semantic-review-v1, kind translation, hashes
{media,subtitle,transcript}, context_review (specific substantive notes), rows
[{id,sha256,disposition,rationale}]. Transcript hash is the accepted publisher
review SHA or full-ASR candidate SHA. Row ID is the cue index as a string; row
SHA is canonical JSON SHA-256 of {index,start_ms,end_ms,text}, as parsed by the
existing SRT validator. Compute hashes programmatically using recursively
sorted object keys and compact JSON UTF-8, preserving array order and Unicode.
Cue index is 1-based, exactly the SRT integer. Normalize CRLF/CR to LF,
strip leading BOM, split SRT blocks and join all cue text lines with LF, trim
the combined text. For ASR use the CURRENT checkpoint.v3_full_asr.sha256
(including corrections), never v3_original_asr_candidate. Publisher uses
checkpoint.v3_publisher_gate.review_sha256.
Use yt_semantic_review_template after registering the candidate. Fetch all pages
with the same candidate_sha256, starting offset=0; use returned hashes and
row id/sha256 verbatim. Add context_review and each disposition/rationale from
real review. Review artifact envelope:
{"schema":"muse-semantic-review-v1","kind":"translation","hashes":{"media":"<media SHA>","subtitle":"<SRT SHA>","transcript":"<current transcript SHA>"},"context_review":"<substantive actual review>","rows":[{"id":"1","sha256":"<template row SHA>","disposition":"accepted","rationale":"<cue-specific actual rationale>"}]}
The example is a shape only, not evidence. INCOMPLETE_HASHES means the envelope
hashes differ; DEPENDENCY_MISMATCH_ROW_ID / ROW_SHA refer to individual rows.
Do not change transcript dependencies to silence row errors.
Only after actual review use disposition accepted and a cue-specific rationale.
Any unresolved issue requires correction or REVIEW_REQUIRED; never fill rows
with generic success labels. Pass candidate_sha256 and review_sha256 to
yt_completion_start, then poll yt_completion_status.

SUBTITLE_REVIEW uses the exact path-aware compare/freeze procedure. Read
yt_task_get.job.subtitle_decision_contract when available. In the decision JSON
coverage object use complete_source_caption_with_sampled_audio: true only for
the accepted PUBLISHER path with verified publisher comparison and audio sample
evidence; use full_audio_comparison: true only for an ASR path with full audio
comparison. Both paths require boundaries_and_gaps_reviewed,
english_context_reviewed, traditional_chinese_context_reviewed and exact
evidence hashes. Never claim full audio coverage from samples or replace
semantic review with a field change. Do not shortcut freeze using translation review.

At LEARNING_CONTENT_GENERATION use the distributed Kit prepare/assemble workflow,
review the exact assembled document and register learning_content_candidate with
dependency_hash equal to the frozen SRT SHA. Review the summary, every sentence,
and every learning item, including its Traditional Chinese meaning, grammar and
examples. Register muse_learning_review with dependency_hash equal to document
SHA, kind learning, hashes {media,subtitle,learning_content}. Row IDs: summary,
sentence:<sentenceId>, item:<itemId>; row SHA is canonical JSON SHA of the exact
corresponding summary, sentence or item object. Use the same review schema and
specific rationales. The adapter runs the original Kit validator and checks
all hashes before issuing the stage receipt.

At CONTENT_VALIDATION call yt_completion_start without candidate fields. The
server-side worker executes actual FFmpeg decode, SRT and Kit checks, and promotes
the same learning bytes to learning_content. At NATIVE_VALIDATION use the
original native tools. At LOCAL_PUBLICATION run yt_completion_start; it verifies
the exact native receipt, runs final preflight, and advances only if READY.
Recheck final preflight just before publication prepare. Never treat FINISHED
as publication success; inspect the central stage and Publisher readback.

Review coverage and artifact identity are mechanically validated, but semantic
quality is still the agent's attestation. Do not claim independent semantic
certification from these checks. No direct Firebase writes or generic receipts.

## Local-runtime profile (opt-in development, pending live device acceptance)

First inspect yt_worker_status.execution_profile. When it is local-runtime,
this section supersedes the cloud-only publisher restriction and server-native
instructions above. When it is semantic-only, do not call local tools or claim
non-authoring stages. Use one named, online device connector; browser location
does not select a physical machine. Multiple connectors share the same
Production Coordinator. Never share a live lease or fencing identity across
device connectors.

For a local-runtime claim, yt_task_claim requires expected_stage from the
current yt_task_list; advanced stages require V3. Only exact Taipei-today
videos may be claimed; do not claim completed jobs. The local profile does
not expose recovery claims in this MVP; preserve held jobs for explicit
recovery by the existing workflow. After any stage advances, reclaim using
the new stage and a new request ID. Poll bounded operations by the original
request ID; reconcile central checkpoints after interruption. Keep lease
renewals within the existing rules and do not run overlapping operations for
one job.

Discovery and DISCOVERY source-probe: use existing yt_discovery_start/status
and yt_quality_start/status. At DOWNLOAD call yt_local_start(operation=download)
and poll yt_local_status. The fixed adapter invokes the installed downloader
only for the claimed video, validates complete media decode, registers the
hash, and performs real V3 preflight. A READY result is required; call
captions and then yt_stage_advance. Do not manually upload a substitute
media file. Do not bypass access controls or use cookies.

At CLASSIFICATION use the existing taxonomy/completion tools. At TRANSCRIPTION
prefer accepted official English captions, including real publisher sample
verification on the selected local device. If the publisher path is not
accepted, use the original V3 fallback/handoff contract, then full-window
(index 0..window_count-1, language en or auto when warranted), followed by
full-summary. These operations execute the installed model on that device.
Read the exact asr_candidate artifact, check all segments and gaps in
context. Register muse_asr_review with dependency_hash equal to the candidate
SHA, schema muse-semantic-review-v1, kind asr, hashes {media,transcript},
context_review and rows for every segment, indexed from zero as segment:0,
segment:1, etc. The row SHA is canonical JSON SHA-256 of the exact segment
object. Every accepted row requires specific evidence-based rationale; unknown
material impact holds the job. Call yt_asr_complete_start(review_sha256=...) only
when review is complete, then poll yt_asr_complete_status. Do not fabricate coverage.

For corrections, use the shared `quality-v3` `correct` operation with an
evidence-bound `bbc-transcript-corrections-v1` file; never edit the original
candidate. Register transcript_correction with dependency_hash equal to the
original ASR candidate SHA (the Gateway derives and validates it). For a
previously corrected job with a missing dependency, replay the identical
registered correction SHA using correct; the server must reproduce the exact
revised artifact before repairing only the missing dependency. Re-read the
artifact list and confirm the dependency before completion. A different
correction on an already corrected candidate is not supported by v1; collect
all material edits in the original correction, and hold if more are needed. Re-read the newly registered candidate, rebuild every review row
against its exact segment hashes, and run `quality-v3` `revalidate` with that
review file, or use the shared `yt_asr_complete_start` validator on the registered review.
The Coordinator will reject TRANSCRIPTION advance until the corrected candidate
has its matching review artifact and receipt.

Use the existing subtitle generation, compare, targeted ASR (if needed),
freeze and learning review contracts. Use yt_completion_start at
CONTENT_VALIDATION. At NATIVE_VALIDATION call yt_local_start(operation=native)
and poll yt_local_status; the local ELP Dart VM must validate the exact files.
At LOCAL_PUBLICATION call yt_local_start(operation=final). At
FIREBASE_SYNCHRONIZATION call yt_local_start(operation=publish), which runs
fresh exact final preflight and calls the existing central Publisher with its
manifest. Poll yt_local_publication_status with the resulting publication ID;
if the prepare response was lost, yt_local_publication_find uses the original
request ID. The device never writes Firebase directly. Only central COMPLETED
with readback counts as a successful material.

## V5 recovery receipt and semantic review contract

After yt_task_recovery_claim, use yt_task_get to confirm the current lease and
recovery_status. Once the original blocker has actually been resolved, call
yt_recovery_review_submit with job_id, agent_slot, current fencing_token,
resolution (substantive explanation), and evidence array of
{"artifact_sha256":"<registered SHA>","artifact_type":"<exact registered type>","reason":"<actual evidence and why it resolves the blocker>"}.
The adapter verifies each registered job artifact, binds the receipt to the
current worker/fence/stage, and computes and submits recovery_review. This is
not an artifact type. Do not attempt to upload a receipt as an artifact.
Use a new recovery receipt for every new recovery fence. If unresolved, keep
REVIEW_REQUIRED. Then run the original completion/advance operation with a
fresh request_id; all existing quality gates still apply.
yt_semantic_review_template also supports registered learning_content_candidate
at LEARNING_CONTENT_GENERATION. It provides summary, sentence:<sentenceId>,
item:<itemId> row IDs and exact SHA values; it never assigns acceptance.
ASR correction artifact_type is transcript_correction; correction row ID field
is segment_id (e.g. "segment:35"), not id. Never mutate the original candidate.

## Contract-driven review drafts (P0.4.1)

- For ASR, translation and learning candidates, use `yt_semantic_review_template` (where available). Copy `review_draft` and combine pages with identical candidate and hashes; fill `context_review`, row `disposition` and `rationale` after actual review. Do not use `decision` as a semantic row field. Never submit the unreviewed draft.
- After compare, use the returned `decision_template` with exact media, subtitle, comparison and, for publisher, gate review hashes. The template starts with false coverage. Set fields true only after reviewing evidence; record actual issues and rationale.
- Publisher coverage is complete source captions corroborated by sampled audio, not full ASR. A missing field is a contract/review problem: obtain the returned draft, correct the decision using actual evidence, register a new artifact, and retry freeze. Do not invoke full ASR solely because of malformed decision fields.
- P2/P3 residual errors may be accepted with evidence and no material learning impact. Unresolved P0/P1 or accumulated errors affecting comprehension remain blockers. Structural and hash gates are unchanged.

### Learning-first recovery (P0.4.2)
Use the returned recovery.next_action and blockers. A contract-only or incomplete-review failure is not evidence of bad audio. Keep the existing comparison and issues, fix the decision using the draft, and retry with a new request ID only after checking the current lease. Limit decision repair to two attempts; if still unresolved, hold and choose another eligible video. Local material uncertainty can use bounded targeted ASR (existing distinct-model/overlap limit of three); full ASR fallback requires actual source/audio discrepancy or unavailable verified captions, never a malformed decision alone. No automatic acceptance of unreviewed content. Execution failures with RECONCILE_BEFORE_RETRY require central checkpoint/lease/publication readback before up to two retries; unknown failures remain held. These recovery budgets are agent instructions, not a new durable server scheduler.
