# Authentic Content Adapter - Phase 3 candidate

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

- Owner-configured JSON registry (COORDINATOR_AUTHENTIC_SOURCE_CONFIG_FILE), empty by default. Exact HTTPS hosts, attribution and terms URL required; source configuration is not proof of rights. API admission validates identity, level, dates (Asia/Taipei), source URL and per-source daily job quota. Existing YouTube route unchanged.
- RSS 2.0 enclosure discovery and explicitly supplied direct MP3/M4A/MP4 metadata. No arbitrary website scraping or DRM bypass. The Python adapter pins a public IPv4 address per HTTPS connection, validates TLS and every redirect host, limits size/time and rejects XML entities. IPv6-only sources and feeds without supported enclosure MIME types are not supported.
- Worker helpers reuse the existing Coordinator artifact streaming, hash validation, receipt and checkpoint endpoints. Discovery registers provenance; acquisition requires a separate SOURCE_VALIDATION receipt. Original bytes are temporary, output is AAC M4A/24kHz mono. Incomplete registered media enters reconciliation rather than blind re-download.
- No default live source, automatic schedule, or new production publication. A source-specific rights reviewer and a native runtime integration/canary are still required. Direct source URLs must be supplied by authorized discovery, not user-controlled arbitrary links.
