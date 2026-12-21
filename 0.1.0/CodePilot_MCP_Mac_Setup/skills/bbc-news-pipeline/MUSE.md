# Muse adapter — production worker workflow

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

## Material sources overview (all agent-commandable flows)

Call yt_source_list first: it returns every configured source with adapter,
discovery mode and agent_usable/admitted flags. Do not guess channel admission.

| Source | Entry command (Muse gateway) | Entry command (local CodePilot MCP) | Downstream | Limits |
|---|---|---|---|---|
| YouTube admitted channels (legacy BBC News/Bloomberg/WSJ/CNN plus admin-admitted Reuters/AP/DW/Al Jazeera/CNA/BBC Learning/VOA Learning/ABC Australia/Africanews/TeleSUR) | yt_discovery_start/status, yt_task_list, yt_task_claim(video_id, expected_stage), then quality/completion/native/publication tools | bbc_news_pipeline actions | DISCOVERY→DOWNLOAD→CLASSIFICATION→TRANSCRIPTION→SUBTITLE_GENERATION→SUBTITLE_REVIEW→LEARNING→CONTENT→NATIVE→LOCAL→FIREBASE | Gateway claim is Asia/Taipei today-only; rolling/evergreen channels (BBC Learning, VOA Learning) only yield same-day videos on this surface. Channel admission is owner/admin only. |
| Agent-authored original material (script + TTS/recorded audio) | yt_original_create, yt_original_claim | original_material_create, original_material_claim | CLASSIFICATION→SUBTITLE_GENERATION (TRANSCRIPTION skipped)→SUBTITLE_REVIEW→LEARNING→CONTENT→NATIVE→LOCAL→FIREBASE | Rights fail-closed; title ≤80 chars; media ≤256 MiB, ≤10 min; business-date window 7 days for claim/list. |
| Gemini original lesson (server-generated text+TTS, A1/A2) | yt_gemini_original_request/status | original_content_request/status | original-content-v1 server worker generates and publishes through its own gates | Requires server generation enabled, budget reserve and production worker; requester capability enforced server-side. Poll status; only COMPLETED readback counts. |
| Autonomous scheduled YouTube | yt_schedule_status (read-only) | autonomous_schedule_status/create/edit/control | Scheduler admits today candidates; supervisor worker executes; auto-publish only when server enables it | Create/edit/control is owner/admin (local MCP or admin API), not the Muse gateway. |
| Authentic RSS / direct audio (authentic-content-v1: VOA Learning English zones, NOAA Ocean Podcast, plus catalog-only NASA/LibriVox/Federal Reserve/LOC) | authentic_source_list, authentic_discover, authentic_request, authentic_stage_start/status, authentic_claim, authentic_status, authentic_segments | authentic_source_list, authentic_discover, authentic_request, authentic_stage_run, authentic_claim, authentic_status, authentic_segments | DISCOVERY→SOURCE_VALIDATION→MEDIA_ACQUISITION→TRANSCRIPT_ACQUISITION→ALIGNMENT→SUBTITLE_GENERATION→SUBTITLE_REVIEW→LEARNING→CONTENT_VALIDATION (server native)→PUBLICATION (server-owned)→FINAL_VERIFICATION | Only agent_usable sources (rights confirmed/review_required); per-episode source review required; title ≤80; VOA feeds are archives (evergreen), NOAA rolling 30 days. |

## Original-material ingest (yt_original_create / original_material_create)

For agent-authored original material, call yt_original_create with a unique
request_id, agent_slot, title (at most 80 characters), level, category_hint,
script_sha256, media_sha256, media_size_bytes (at most 256 MiB),
media_duration_ms (at most 600000), and rights {script:"original",
voice:"tts"|"recorded", tts_provider (required for tts), voice_license
(confirmed license/terms reference), source_inspiration_url (optional https)}.
Rights are fail-closed: a non-original script or an unconfirmed voice license
is rejected with ORIGINAL_RIGHTS_UNDECLARED and no job is created. Never invent
a license. The same script_sha256 dedupes to the existing job (and backfills
downstream checkpoint fields for jobs created before this repair); reuse
request_id after an uncertain result. The job lands at CLASSIFICATION with your
lease; DISCOVERY, DOWNLOAD and TRANSCRIPTION are skipped. After any lease
release or stage advance, re-claim with yt_original_claim(script_sha256,
expected_stage). yt_task_list shows original jobs within the 7-day
business-date window.

Register the script JSON as artifact_type original_script and the audio as
original_media (or media) via yt_artifact_transfer + yt_artifact_register
under the lease, with exact SHA-256, at CLASSIFICATION or SUBTITLE_GENERATION.
Run yt_quality_start(operation=preflight) at CLASSIFICATION with the registered
media SHA so v3_preflight becomes READY. Complete classification with
yt_completion_start (category, taxonomy_hash, reason); the job advances
directly to SUBTITLE_GENERATION. Author the bilingual SRT from the script
segments; translation-review hashes.transcript binds script_sha256 and
hashes.media binds media_sha256. At SUBTITLE_REVIEW run
yt_quality_start(operation=compare): the server compares every SRT English cue
against the script segments in order (artifact v3_original_comparison,
coverage complete_original_script_comparison; TTS pronunciation is not
verified by this compare and must be reviewed by listening). Freeze with the
returned decision template (transcript_path ORIGINAL). Learning content,
content validation, native validation, local publication and central Publisher
then apply unchanged. Material identity is orig_<first 16 hex of
script_sha256>; never present original material as a news recording. Only
central COMPLETED with readback counts as published.


## Authentic sources (non-YouTube): authentic_* tools

Use these when the user asks for material from a non-YouTube source, e.g.
「用 VOA 最新一集做教材」 or 「找一篇科學主題的教材」. The same tool names exist
on the Muse gateway (stage execution is authentic_stage_start +
authentic_stage_status polling) and on the local CodePilot MCP
(authentic_stage_run, synchronous). Natural-language mapping:

1. Topic/level request (「科學主題」「B1 程度」): authentic_source_list(topic,
   level); pick an agent_usable source. Never use agent_usable:false sources;
   report their blocked_reason instead.
2. Named source (「VOA 最新一集」): authentic_source_list to confirm the
   source_id (voa-learning-english-rss; science zone
   voa-learning-science-rss; vocabulary voa-words-and-stories-rss; ocean/climate
   noaa-ocean-podcast-rss), then authentic_discover(source_id) and choose an
   episode: index 0 is latest; skip episodes whose title/description credit
   AP/Reuters/AFP/ABC or feature commercial music. VOA feeds stopped updating
   in 2025-03, so "latest" is the newest archive episode; say so.
3. authentic_request(request_id, source_id, level, selection/index/external_id)
   creates the job and claims DISCOVERY. Reuse request_id on retries; the same
   episode dedupes. Title over 80 chars is rejected; pick another episode.
4. Run stages one at a time with authentic_stage_start (gateway; poll
   authentic_stage_status) or authentic_stage_run (local), passing job_key from
   the request result and expected_stage. First stage (DISCOVERY) parameters:
   either pass BOTH job_id + fencing_token from authentic_request (uses the
   lease authentic_request already claimed), or pass NEITHER and let the call
   claim by job_key; passing only one fails. Stage completion releases the
   lease; the next call re-claims by job_key. One agent_slot holds one lease:
   if another job holds your slot, stage calls fail with
   CONTENT_JOB_NOT_CLAIMABLE_SLOT_OR_LEASE — release that lease or use a
   different agent_slot (1-5). Stage failures expose the internal error_code
   and stage in authentic_stage_status; read them before retrying.
   - DISCOVERY: no extra input.
   - SOURCE_VALIDATION: review {approved:true, reviewer, notes} after actually
     screening the episode: VOA/NOAA-produced only, no third-party/vendor
     segments or music, attribution and terms recorded. If screening fails, do
     not approve; abandon the job and pick another episode.
   - MEDIA_ACQUISITION: no extra input (official host download + normalize).
   - TRANSCRIPT_ACQUISITION: review after checking ASR quality/coverage.
   - ALIGNMENT: review. ASR window seam overlaps are auto-resolved
     (duplicate re-hearing dropped, later start trimmed; recorded as
     seamAdjustments). Only if it still fails with
     CONTENT_ASR_OVERLAP_REVIEW_REQUIRED: authentic_claim, then
     authentic_segments(job_id, fencing_token) to inspect index/start/end/text
     and overlaps_previous, then rerun with segment_indices selecting a
     non-overlapping set + omission_reason. segment_indices also trims
     music intro/outro with a stated reason.
   - SUBTITLE_GENERATION: first authentic_claim + authentic_segments to read
     the aligned segments, then translations = one Traditional Chinese line
     per aligned segment, same count and order.
   - SUBTITLE_REVIEW: review after checking every cue pair.
   - LEARNING_CONTENT_GENERATION: learning_document_json (ELP learning sidecar
     for the exact SRT) + review.
   - CONTENT_VALIDATION: no extra input; runs manifest + server native Dart
     validation and advances to PUBLICATION only on PASSED.
   - PUBLICATION: category (existing ELP category) + review_evidence (what was
     actually reviewed, including source screening and attribution). Publish is
     server-owned; afterwards poll publication status until central COMPLETED
     with readback. Only that counts as published.
5. Failures: authentic_stage_status returns the internal error_code (CONTENT_*)
   and stage; act on that code, not on a generic reconcile. CONTENT_ASR_OVERLAP_REVIEW_REQUIRED
   = inspect authentic_segments and裁選 segment_indices. CONTENT_JOB_NOT_CLAIMABLE_SLOT_OR_LEASE
   = slot lease occupied or stage mismatch; release or change agent_slot.
   CONTENT_SOURCE_RIGHTS_UNCONFIRMED = source not usable, stop.
   CONTENT_REVIEW_REQUIRED / CONTENT_TRANSLATIONS_REQUIRED = supply the missing
   review/translations, do not fabricate approval. Lease lost = authentic_claim
   with expected_stage, then rerun the stage with a fresh request_id. Never
   bypass a gate, invent a review, or publish without source_review.

Attribution is carried from the source config into source_metadata and the
source_review receipt; keep the source name/URL in your report to the user and
never imply VOA/NOAA endorsement or use their logos.

<!-- BEGIN GENERATED AGENT CONTRACT -->
## Generated Agent Contract

Contract: `bbc-agent-contract-v1`; quality policy: `bbc-quality-policy-v2`.
- ASR coverage: `full_audio_comparison`, `boundaries_and_gaps_reviewed`, `english_context_reviewed`, `traditional_chinese_context_reviewed`.
- Publisher coverage: `complete_source_caption_with_sampled_audio`, `boundaries_and_gaps_reviewed`, `english_context_reviewed`, `traditional_chinese_context_reviewed`.
- Copy decision_template; review the referenced comparison and actual content before setting coverage true or adding issues. P2/P3 without material learning impact may be accepted_non_material with a reason and evidence; unresolved P0/P1 must be corrected or held. Do not claim full audio comparison on the publisher path. Missing coverage or malformed fields require review/contract repair, not automatic full ASR.
- For ASR, translation and learning, obtain yt_semantic_review_template for the exact current registered candidate. Combine all review_draft pages with matching hashes. Schema: `muse-semantic-review-v1`. Fill context_review, row disposition (`accepted` only after actual review) and rationale. Never use decision as a row field; never submit unreviewed drafts.
- Decision repair budget: 2; targeted ASR budget: 3; transient retry budget: 2. These are agent instructions except existing server-enforced targeted limits. Reuse the current comparison and repair the decision from the server draft. Preserve actual issues, do not invent coverage or discard adverse evidence. Submit a new registered decision and request ID. After two unsuccessful repairs, hold and select another video.
- Read central checkpoint, lease and original request/publication status first. If still incomplete and eligible, use bounded backoff and a fresh claim/request only as appropriate; never repeat a completed publication.
- Before each run, read yt_worker_status and yt_skill_manifest. Compare contract_version and skill_manifest_sha256 with cached values, download and verify every changed file before using it. Do not assume latest main is the running revision. Null revisions are unknown; publisher_revision is reported by the publication receipt, not guessed from the Coordinator. Compatibility is scoped to the worker claim contract; it does not attest all publication tools.
- A correction is allowed once per job; complete the reviewed correction set before registering it. Classification completion requires reason. Publisher translation review uses the publisher gate review SHA as transcript hash. Hold unresolved major or accumulated material errors; minor residual errors need evidence and no material learning impact.
<!-- END GENERATED AGENT CONTRACT -->
