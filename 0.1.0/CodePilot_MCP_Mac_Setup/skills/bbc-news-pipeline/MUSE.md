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
Only after actual review use disposition accepted and a cue-specific rationale.
Any unresolved issue requires correction or REVIEW_REQUIRED; never fill rows
with generic success labels. Pass candidate_sha256 and review_sha256 to
yt_completion_start, then poll yt_completion_status.

SUBTITLE_REVIEW still uses the original compare/freeze procedure and quality
policy. Do not shortcut it using the translation review.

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
