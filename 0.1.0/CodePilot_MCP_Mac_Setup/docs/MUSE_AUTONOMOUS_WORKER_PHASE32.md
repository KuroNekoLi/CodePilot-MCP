# Phase 3.2 — Autonomous Pipeline Execution (development slice)
Reuses existing Coordinator discovery sweep and V3 worker adapter. No production deployment.
New opt-in flag MUSE_ENABLE_EXECUTION (default 0).
New tools: yt_discovery_start/status, yt_quality_start/status, yt_stage_advance.
Central Today-only and publisher-only admission is transactional and optional
for desktop compatibility. In execution mode, only stages with implemented
advancement are claimed, plus separately enabled native/publication stages.
ASR fallback is sticky centrally; existing workers retain access.
Discovery uses the existing channel registry and scoped Taipei today sweep;
the subprocess is now asynchronous so the gateway event loop is not blocked.
Execution results are bounded and transient; central receipts and checkpoints
remain authoritative. Registry max 64 entries, 2 concurrent operations,
one per job or discovery scope. No new task database.
V3 operations accept registered SHA references only. Existing source probe,
media preflight, captions, publisher plan/sample/accept/fallback, compare/freeze
and final preflight are reused. Guarded stage advance supports DISCOVERY,
DOWNLOAD, publisher TRANSCRIPTION and frozen SUBTITLE_REVIEW.
Source-probe integration executes the actual Python runner with a controlled
yt-dlp metadata fixture; it is NOT live YouTube acceptance.
Mac system Python 3.9 lacks hashlib.file_digest; streaming SHA-256 preserves
the same digest while supporting this runtime.
Remaining: real source discovery/download, classification and semantic
translation/learning completion, trusted content/local publication adapters,
actual publisher sample model (Whisper), Linux and HTTPS staging, live Muse
Connector/cron/subagent and real Firebase production canary.
The Docker daemon was unavailable; the image recipe has not been built.
No credentials were issued. No main checkout changes, commit or push.
