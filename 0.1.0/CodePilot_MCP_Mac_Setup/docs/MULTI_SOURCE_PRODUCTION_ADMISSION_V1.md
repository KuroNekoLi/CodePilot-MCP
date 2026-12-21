# Multi-source Production Admission (Channel-level Policy)
Updated: 2026-12-21 Asia/Taipei. Supersedes Phase 7C.1 per-video grant policy.

## Product decision
YouTube source admission is managed at the **channel level**, not per video.
- Remove the mandatory requirement for per-video authorization evidence (`videoId`, `evidenceUrl`, minimum-length `evidence`, mandatory `validUntil`).
- Remove repetitive manual authorization review for individual videos from already-confirmed channels.
- Channels confirmed to have usage rights enter the formal learning-material production pipeline directly (including discovery sweeps, autonomous scheduling, quality gates, and auto-publish flows).
- Existing four legacy channels (BBC News, Bloomberg Television, WSJ, CNN) remain enabled by default unless explicitly disabled in `coordinator_discovery_registry` or `coordinator_youtube_channel_admission`.
- Legacy historical tables (`coordinator_youtube_admission`, `coordinator_youtube_admission_audit`) are preserved for audit history if present, but are no longer enforced at runtime and are never silently promoted to channel-level grants.

Official policy references: https://www.youtube.com/t/terms ; https://developers.google.com/youtube/terms/developer-policies .

## Admission contract
- SQLite `coordinator_youtube_channel_admission`, `coordinator_youtube_channel_admission_audit`, `coordinator_youtube_daily_admission`.
- Admin `GET/PUT /api/v1/admin/youtube-admission` manages **channel-level** grants.
  - Required `PUT` fields: `channelId`, `expectedRevision`, `enabled`.
  - Optional fields: `validUntil` (ISO datetime with offset or `null` = no forced expiry), `note`, `evidenceUrl` (validated as HTTPS without credentials/fragment only when provided), `evidence`, `scope` (`"production_learning"` default or `"private_audio_subtitle_learning"`).
  - Applies uniformly to catalogued YouTube sources in `coordinator_discovery_registry`.
- `productionYoutubeChannels` includes the four legacy channels (unless disabled) plus every non-legacy enabled YouTube channel with an active channel-level admission (`enabled = 1` and unexpired or no expiry). No `approvedVideoIds` allowlist is required.
- Any eligible video (non-live, valid `published_at`, matching configured `discovery` mode or explicit Taipei date range, within `dailyQuota`) from a confirmed channel enters `DISCOVERY` directly via either a discovery sweep or trusted `admitAutonomousRun` scheduling.
- Deduplication and cumulative daily quota remain enforced via `coordinator_youtube_daily_admission` inside the job-creation immediate transaction (`video_id UNIQUE`, survives job deletion, Taipei day boundary).
- Worker safety checks remain enforced: canonical `source_url` reconstruction, initial metadata sanitization, `source_admission_protocol=1` for new-source claims/recovery, immutable `source_url`, `SOURCE_PROBE_REQUIRED` matching exact video/channel before leaving `DISCOVERY`, lease fencing, and central quality/native/readback verification.
- Lease renewal, active request admission, checkpoint progression, and Publisher claim/readback recheck active channel-level admission; disabling or revoking a channel stops subsequent processing and publication.
- Learning-material quality acceptance, deduplication, Worker safety mechanisms, and autonomous auto-publish flows remain intact.

## Verification
- Automated tests in `src/coordinator/youtube-admission.test.ts` cover: channel-level admission without per-video evidence or expiry; direct admission of multiple eligible videos from a confirmed channel; optional field validation; canonical URL sanitization and source-probe gate; cumulative daily quota and deduplication across sweeps/workers/connections/Taipei midnight; revocation/expiry/registry-disable blocking claims, leases, checkpoints, and publications; autonomous run admission preserving `auto_publish_requested`; legacy channel default enablement and channel-level disable/re-enable; and authenticated HTTP admin and discovery sweep negotiation.
- `src/workflows/autonomous-youtube-worker.test.ts` covers mixed legacy + extended `allowedChannelIds` resolution so extended channels are not dropped.
