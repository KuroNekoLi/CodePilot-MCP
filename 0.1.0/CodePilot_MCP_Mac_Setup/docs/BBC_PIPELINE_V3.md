# BBC Pipeline V3 — Quality-First Production

Development scope: Phase 1–6 only. No production adoption, migration, queue activation, or Firebase writes in this release preparation.

## Flow and compatibility

DOWNLOAD (verified media + publication preflight + source captions)
→ CLASSIFICATION → TRANSCRIPTION (bounded full windows + summary)
→ SUBTITLE_GENERATION → SUBTITLE_REVIEW (comparison, targeted repair, V2 decision, freeze)
→ LEARNING_CONTENT_GENERATION (frozen hash) → CONTENT_VALIDATION → NATIVE_VALIDATION
→ LOCAL_PUBLICATION (final preflight) → FIREBASE_SYNCHRONIZATION → FINAL_VERIFICATION.

Reuse the existing Coordinator, artifact cache, Worker pool, maintenance drain, leases, fencing, publisher, ELP Kit and native validation. Do not alter database schema or workflow stage definitions. V3 is adopted at DOWNLOAD through preflight, persisted by a sticky quality_pipeline_version=3; old jobs already past DOWNLOAD are not automatically changed. Until all Workers are updated and rollout acceptance is done, old Runtime jobs can still take V2 path. Coordinator validation enforces V3 gates for adopted jobs only; it does not establish semantic truth. Do not enable deferred backlog as a side effect of this development.

## Operations

Use bbc_news_pipeline action=quality-v3, quality_operation, current job ID, fence, and agent slot. All media must be a verified registered artifact. Paths must be in the established cache. Upload records are content-addressed; local scratch is removed after each operation, but uploaded evidence remains durable. Fetch report via artifact-download by SHA. No worker credentials are sent to the Python child. A long operation renews the existing lease every 45s, aborts on heartbeat failure and rechecks fence before uploads. One operation per job in each Runtime process, no extra lease. Live OS-level child-process cancellation and multi-slot resource behavior must be checked during cross-platform canary; a lost lease never authorizes an upload. Do not release while the operation runs.

| Operation | Stage | Required parameters (besides lease) | Central result |
|---|---|---|---|
| preflight | DOWNLOAD | registered media; media_path optional | v3_publication_preflight, marker, media hash |
| captions | DOWNLOAD / TRANSCRIPTION | none | v3_source_caption with human/auto provenance and raw bytes, or explicit unavailable/retryable |
| full-window | TRANSCRIPTION | quality_window_index; optional quality_language (en/auto/tl etc.) | v3_full_asr_window; return window_count |
| full-summary | TRANSCRIPTION | none | asr_candidate, complete window manifest |
| compare | SUBTITLE_REVIEW | subtitle_path | v3_full_comparison, dependency on media+subtitle |
| targeted | TRANSCRIPTION / SUBTITLE_REVIEW | quality_issue_id, quality_severity P0/P1, quality_start_ms/end_ms, quality_language, historical quality_prior_attempts if any | v3_targeted_asr or REVIEW_REQUIRED |
| freeze | SUBTITLE_REVIEW | subtitle_path, quality_decision_path | bilingual_srt, V2 decision artifact, exact-hash subtitle_review and freeze checkpoint |
| rewind | after SUBTITLE_REVIEW, before any publication record | ordinary live lease | return SUBTITLE_REVIEW/PENDING, clear downstream current hashes, release |
| final-preflight | CONTENT_VALIDATION / LOCAL_PUBLICATION / FIREBASE_SYNCHRONIZATION | subtitle_path, learning_content_path | v3_final_preflight exact combined dependency |

Full windows: 120s with 2s overlap, exact decoded duration and primary model hash. Full-summary requires every expected window and consistent model identity. It preserves overlapping ASR segments and times, not a naive concatenated transcript. Historical artifacts from the old manual recovery are not silently treated as V3 full-window records. A window's auto language detection may be wrong; contextual targeted evidence is still necessary. Compare uses cue-level lexical triage with both ASR and source and reports all nonzero timeline gaps; scores are not WER or semantic coverage. A completely decoded input does not prove that all speech is recognized. Source subtitle preference is human English then automatic, JSON3/VTT/SRT; VTT/SRT cue-level time is coarse. Provider failures get two attempts; an unavailable source does not prevent full ASR. Save the raw bytes and their hash.

Target routing: configured primary Whisper for full pass; Qwen and Large-v3 are optional distinct alternate models. A known P0/P1 requires repair; unknown impact requires assessment; P2/P3 does not trigger retries. Count prior historical targeted attempts and overlapping V3 attempts, max 3 total; do not rerun unchanged evidence. Distinct model names are not proof of independent accuracy. Use trusted configured model directories; Qwen is CPU FP32 in isolated existing venv, offline; do not install on demand. Target max 60s. No model selection asserts final correctness. V2 remains the semantic decision policy and Agent must provide evidence for all material issues.

Freeze: SRT structural validation + current exact comparison artifact + V2 acceptance record with exact media/subtitle SHA and comparison SHA in coverage.evidence; upload and submit existing subtitle_review receipt. Central gate checks exact registered dependency hashes, matching receipt and sticky marker. Later stage hash change is blocked. Rewind clears current subtitle/learning hashes, quality state and final preflight, retains historical immutable artifacts/receipts and requires new fence and new review. Rewind intentionally disallowed under Recovery Lease or if a publication record already exists; resolve those with existing publication/recovery controls. Never fabricate L5, use outdated anchors or overwrite finalized material. Existing content/native/Publisher receipts remain mandatory.

Preflight reads actual Coordinator configured artifact cap and shared Firebase media/small caps (200/2 MiB), validates current media against M4A-compatible container and ELP title length (80 JS UTF-16 units). DOWNLOAD preflight automatically performs full audio decode when no matching media_validation receipt exists, verifies the media SHA before and after decode, and registers the deterministic receipt through the active fenced lease. Exact-hash receipts are reused across retries; DOWNLOAD advance repairs a missing receipt from registered media before requesting the existing central transition. A failed decode, lease, hash or receipt operation never advances the job. It checks Publisher configuration presence, not access token health or Firestore reachability. Final preflight validates exact three files and current caps again; real Publisher still validates them before writing. No transcode, auto truncation or direct publishing. If size/title invalid, record blocker and decide remediation explicitly.

## Phase 7.3.1 Canary feedback
- Coordinator content validation automatically stages hash-verified files under the registered artifact cache if the filenames or sidecar stem do not match the current YouTube ID. Use returned canonical_paths for later native validation and preflight. Never rename the frozen source or edit its bytes. Staged copies are retained for the following validation stages; reuse returned paths rather than restaging.
- After the final-preflight at FIREBASE_SYNCHRONIZATION, call artifact-list on the live lease and use its server-generated manifest_hash for the firebase_publication_quality dependency_hash and publication-prepare. Do not add artifacts after that snapshot; if artifacts change, obtain a fresh manifest and matching quality receipt. Stage is a deterministic tie-breaker even when the same artifact bytes are registered more than once. An older server without manifest_hash requires the existing explicit manifest procedure; do not guess a hash.
- CSV is a projection, not a completion authority. Keep seven columns and historical audit notes. For valid YouTube IDs construct the canonical watch URL; current completed media/subtitle references use coordinator://artifacts/sha256/<hash> only when server Publisher readback and current registered role/hash agree. Tool output may redact URL query strings; verify the actual stored/exported value by exact comparison, not visual output alone. No republish is needed for already completed jobs.

## Phase status and deferred acceptance

1. Source captions acquisition and preservation — implemented.
2. Bounded full ASR, manifest and diff — implemented.
3. Adaptive alternate-model routing — implemented; installed models and cross-platform invocation require real canary.
4. Central opt-in subtitle freeze, learning dependency and rewind — implemented.
5. Early/final preflight sharing actual Publisher limits — implemented.
6. Worker action, lease/checkpoint/upload integration and Skill 0.4.0 — implemented.

Development checks: TypeScript compile, synthetic Python fixtures, Worker routing and Coordinator SQLite gate tests. Before production rollout, isolate concurrent unrelated worktree edits, commit approved changes, use safe-drain deployment, refresh Worker Runtime and connector schema, test source-caption availability and real ASR on Windows/Mac, validate actual 73-job cohort and Publisher readback + CSV. The prior Zelensky job is intentionally not migrated or republished here. No Phase 7/8 acceptance claim.

## Phase 7.6.2 ??Publisher Caption Fast Path (development contract)

Keep the existing workflow and tool names. V3 Standard ASR remains the default for
AUTO_EN_ONLY, NO_EN, UNKNOWN, and historical caption attempts without verified provenance.
The adapter accepts native English language variants including en-US and en-GB from
subtitles, not automatic_captions or translated tracks. Exact source bytes, SHA-256,
video/channel identity and track provenance are persisted.

For a V3 TRANSCRIPTION lease with AVAILABLE / PROVIDED_EN:

1. quality_operation=publisher-plan. It verifies exact source bytes and timeline against
   the media, plans boundary, 120-second interval and long-gap audio samples, and records
   v3_publisher_plan. FALLBACK releases the lease back to TRANSCRIPTION on the ASR route.
2. quality_operation=publisher-sample, quality_window_index=each returned index. Existing
   valid samples are reused by hash. Each sample is bounded, uploaded separately, and
   records actual local ASR, model identity and source text. A numeric/currency conflict,
   lexical mismatch or unavailable sample triggers FALLBACK; do not assert which source
   is correct from this signal alone. Do not claim full ASR coverage.
3. Review every source cue and every sample in context. Write a decision JSON in the
   artifact cache: {media_sha256,caption_sha256,plan_sha256,complete_source_reviewed:true,
   samples:[{sha256,accepted:true/false,rationale:"actual evidence"}]}.
   Use publisher-accept with quality_decision_path. It requires all sample hashes and
   records publisher_caption_review (not asr_review), v3_publisher_review, and the
   PUBLISHER transcript path. Reject material uncertainty with accepted:false.
4. Advance normally. Author bilingual SRT from verified source captions. At SUBTITLE_REVIEW
   use compare; it automatically creates v3_publisher_comparison and lists both cue-to-source
   and source-to-cue coverage. Review all gaps, English/Chinese meaning, and material issues.
   The V2 decision coverage field is complete_source_caption_with_sampled_audio:true, NOT
   full_audio_comparison:true; include the comparison SHA and v3_publisher_review SHA in
   coverage.evidence. Use freeze for the exact candidate. Do not run the default CLI checker
   as if this were full ASR: the adapter checks the distinct evidence route.
5. On material source/audio discrepancy before freeze, use publisher-fallback. The server
   rewinds to TRANSCRIPTION, clears dependent subtitle/learning hashes and releases the lease.
   Reclaim normally and run full-window/full-summary; existing media, source and ASR evidence
   remain reusable. After freeze, use existing rewind first where permitted. Fallback is sticky;
   never reset an ASR job to publisher by rewriting checkpoint flags.
6. All downstream learning, native validation, publication preparation and Firebase readback
   gates remain unchanged. Never fabricate an ASR artifact or receipt.

The above is a development contract, not evidence of a production release.
