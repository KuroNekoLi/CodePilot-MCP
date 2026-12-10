# Phase 3.3 — Learning Production & Stage Completion
Development slice, isolated Worktree feat/muse-autonomous-worker. No live publication.
New opt-in MUSE_ENABLE_COMPLETION defaults to 0 and requires execution/pipeline/lease flags.
New tools yt_category_list, yt_completion_start, yt_completion_status.
- Classification uses existing Publisher taxonomy and validates snapshot before advance.
- Translation accepts registered exact SRT candidate + item-bound agent review artifact.
- Learning uses frozen SRT, registered candidate + review of summary/sentences/items,
  actual Kit validation and existing learning_review receipt.
- Content validation reuses existing FFprobe, full FFmpeg decode, SRT and Kit validation,
  promotes only exact learning bytes and emits existing content_validation receipt.
- Local publication requires matching coordinator-native-dart-v1 receipt and READY
  existing V3 final-preflight; then existing local_publication receipt and stage gate.
- No arbitrary receipt input. Agent review attestation is not an independent semantic
  oracle. Existing V3 subtitle comparison/freeze remains required.
- Existing validator subprocesses switched to asynchronous execFile with sanitized
  environment so polling remains responsive. No new task database.
- Integration fixture uses local Firestore taxonomy stub, synthetic silent M4A,
  normalized synthetic SRT/Kit document, fixture prior transcript/freeze evidence,
  actual Kit/FFmpeg/Dart and real ephemeral Coordinator. It advances to
  FIREBASE_SYNCHRONIZATION with publication disabled. Does not prove actual audio
  meaning, live YouTube, Muse model quality or Firebase readback.
Remaining: latest ELP/Kit version alignment, Linux pinned native/sample runtime,
  live YouTube discovery/media and official-caption sampled ASR, complete live
  Muse connector + HTTPS and single-video publication/readback, Cron/recovery.
