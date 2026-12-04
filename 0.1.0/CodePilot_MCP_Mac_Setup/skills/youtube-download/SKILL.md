---
name: youtube-download
description: Discover and download YouTube audio/video, process URL lists, update ledgers and retry failed downloads.
---
# YouTube Download Skill v1.0.0

Use youtube_download_workflow FIRST when asked to download YouTube media, extract audio, list channel/playlist URLs or retry downloads. Read the returned workflow path; execute via an authorized local terminal. This independent skill does not require BBC rights-basis URLs, BBC SQLite jobs or Firebase. Download only media the user is authorized to download; do not bypass access controls or DRM. No automatic cookies, login, installs or updates.

Dependencies: Python 3.9+, yt-dlp, FFmpeg and FFprobe. Inspect local versions if troubleshooting. Default M4A, 3 workers, 15-second socket timeout, 3 network/fragment retries, 1800-second per-process limit, resumable partials. Use a longer limit for long media. Set 1 worker on slow connections. Do not truncate the overall job to an MCP request timeout. Use small batches and re-run safely.

Commands (substitute the actual workflowPath and user-authorized paths):
- python3 workflow.py discover https://www.youtube.com/@BBCNews/videos --limit 100 --links /path/links.txt
- python3 workflow.py discover PLAYLIST_URL --limit 100 --checkpoint /path/state.json --links /path/links.txt
- python3 workflow.py download VIDEO_URL --dest /path/audio --full-decode
- python3 workflow.py download --input /path/urls.txt --dest /path/audio --report /path/results.json
- Add --format mp3 or --format mp4 if requested.
- Optional --progress /path/progress.csv --root /path/library for existing seven-column audio CSV (index,video_id,url,audio,subtitle,status,notes). Preserve downstream statuses. Do not concurrently edit the same ledger with another process. JSON report is per invocation, not a history log.

Discovery is bounded yt-dlp pagination with a saved index, not a raw Continuation Token. Refresh the first page for incremental updates; use new_ids from the JSON output for downloading only new items. Checkpoint only advances after a full successful batch; short/failed listings are not proof of exhaustive coverage. Channel ordering can shift. Playlist discovery must be explicit; downloading always operates on explicit IDs. TXT stores canonical full URLs, deduplicated. Never download an entire historical channel unless explicitly requested.

Download validates streams/duration with FFprobe; optional full decode via FFmpeg. SHA-256 returned for accepted files. Keep partially downloaded media in hidden .youtube-parts; reuse valid same-ID files in the destination; do not overwrite existing different files. Resolve ambiguity explicitly. Existing media outside the destination must be checked against the user's library/CSV before executing. Failed items are not accepted. Review result counts and exact paths; retry failed IDs only. Report tool errors and unknown completeness.

If bilingual subtitles are requested, pass only accepted media to the existing subtitle workflow; do not mark subtitles or learning content completed on download. For a full BBC pipeline request, `bbc_news_pipeline` owns discovery, Video ID queue, claims and BBC ledgers; invoke this downloader only for its claimed DOWNLOAD-stage Video ID, into that job's temporary directory, with `--full-decode`. Do not run a parallel BBC discovery or update BBC links/progress from the downloader. No separate rights-basis URL is required, but only download media the user is authorized to download and never bypass access controls or DRM. For subtitle-to-teaching requests use learning_content_workflow; no implicit Firebase upload or category moves.

