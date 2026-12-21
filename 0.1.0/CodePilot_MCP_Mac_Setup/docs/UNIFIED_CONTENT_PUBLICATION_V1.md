# Phase 7B — Unified Content Publisher Integration

> **Update 2026-12-21 (feat/authentic-source-agent):** authentic sources are
> agent-enabled. Default rights-verified sources ship in code
> (DEFAULT_AUTHENTIC_SOURCES: VOA Learning English zones, NOAA Ocean Podcast;
> NASA/LibriVox/Federal Reserve catalog-only until feed verification, LOC
> rights unconfirmed); COORDINATOR_AUTHENTIC_SOURCE_CONFIG_FILE replaces the
> defaults when set. Rights are fail-closed via rightsStatus
> (confirmed/review_required only; review_required needs per-episode
> source_review). MCP tools authentic_source_list/discover/request/claim/
> status/stage_run (local) and authentic_stage_start/status (Muse gateway)
> drive DISCOVERY→…→PUBLICATION; content publication is enabled when
> publisher+native validator are configured unless
> COORDINATOR_CONTENT_PUBLICATION_ENABLED=false. See
> skills/bbc-news-pipeline/MUSE.md "Authentic sources".

## Local acceptance
- Candidate branch: feat/unified-content-core-v1, CodePilot main base e25c3601c6d5aa7b43fb19829ade3a96472b2c44.
- Current ELP main verified at 3e789ed5a4284099c2b7fb1dc5b2b9a8e03ac587; Dart 3.14.2.
- Both real Phase 7A learning artifacts pass the current ELP Dart VM; the current local bundle manifest is ed9cef1658469508d9a03ffe4b2a9e5935f81fd92e723e99b6320cb8a70ad33b.
- Current upstream ELP no longer includes the legacy private projection modules. Unified private canaries use existing Sync V3 publication inbox/catalog readback, not the removed legacy projection.
- The optional local script scripts/unified-content-publication-canary.mjs --local-only requires PHASE7_CANARY_BASE and PHASE7_NATIVE_CONFIG. It copies the previous real local canary database and artifacts into isolated directories; no external Firebase or Gemini calls.
- Both tracks obtained new actual central native receipts, checked real artifact bytes, rejected stale manifests, invalid releases, wrong owner and incomplete receipt; tested publication retry and rejected prior execution attempt. Final completion uses explicitly synthetic localhost Publisher protocol receipts, not actual Firebase evidence. Original native receipt 124c3e93-dcbf-4061-aac4-de491139bbe2; authentic e0bf4655-41ff-4ca1-baca-5a4fcc862cae.
- Coordinator suite: 146/146; image fingerprint tests: 3/3; coordinator, publisher, test builds and git diff --check pass.

## Configuration and admission
- Default disabled. Single-material opt-in: COORDINATOR_UNIFIED_CONTENT_CANARY_MATERIAL_ID=content_<sha256>. Requires existing Publisher configuration and current Native Validator. It can coexist with the global legacy Publisher Projection being enabled, but rejects a simultaneous legacy per-material projection canary. Unified private content uses the existing Sync V3 publication/catalog readback and does not invoke the legacy content projection plugin. BBC/YouTube publication continues through the enabled legacy projection path.
- Admin endpoints POST /api/v1/admin/unified-content-canary/revalidate and /prepare. Exact job ID, material ID, release ID and manifest hash required. Prepare additionally requires an existing category and explicit review evidence; owner must match configured Firebase target. Verify the actual rights/provenance before authorizing any external content. Admin prepare is idempotent for identical input.
- Revalidation only applies to pending, unqueued private jobs; preserves all artifact bytes and original-generation ledger, returns the job to CONTENT_VALIDATION for an actual native run. No extra TTS request.
- Publisher advertises/negotiates unified_content_canary_protocol=1. Old Publisher cannot claim the new canary; a new canary does not claim unrelated jobs. Existing Worker publication path for new workflows remains fail-closed.
- Exact current Native Receipt, role-specific artifact chain, reviewed source or script/facts, actual request hash, manifest identity and canonical learning hash are verified. Complete requires exact content ref, execution attempt, media/subtitle/reviewed learning hashes, canonical learning hash, category and catalog projection evidence.
- Actual live publisher/Sync V3 Firebase readback and app acceptance remain unverified.

## Production prerequisites — HOLD
- Candidate not committed, pushed, merged or deployed. No live production configuration changed. Existing scheduled remote Publisher hold remains unchanged.
- The local examples have ownerId=canary-owner; do not rewrite/rebind their immutable identity to a production UID. Create owner-bound jobs and authorize exactly the intended release using the deployed current native bundle. For original, either implement reviewed authorized artifact adoption or generate a fresh owner-bound job within the budget; never silently copy paid generation receipts.
- VOA third-party rights not independently verified. Use a rights-cleared sample for actual publication; the local fixture does not confer redistribution permission.
- Production must establish actual Publisher lease, Firebase Storage/Firestore/Sync V3 catalog readback and ELP app visibility/playback, one private canary at a time. No automatic rollout.
