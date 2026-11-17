# Local screen recording and analysis

**Development paused; M2 is not complete.** The latest privacy-hardened live run refuses frame export with `RECORDING_FRAME_PRIVACY_UNVERIFIED`. An earlier unpatched run passed; do not treat that as acceptance of the current backend. Read `CODEPILOT_2_PROGRESS.md` before resuming or deploying.

Recording extends the existing approved-workspace, Computer Use session, SDK Gateway and image forwarder. It does not start another model service. ChatGPT interprets selected frames and observed events; the Gateway labels unobserved purpose/error causes as unknown. Raw video stays on the Mac.

## Setup and provenance

From `0.1.0/CodePilot_MCP_Mac_Setup`:

```sh
node scripts/setup-recording.mjs
```

The script fetches/verifies FrontMage/screenshot_mcp revision `c51e0b5cadef1fd7afd13f713245fe95c519a9a5`, refuses modified source, builds its Swift CLI and writes a local binary SHA256 manifest. A separate generated build disables the upstream debug logger, which otherwise writes window titles under Documents. Window recording requires the manifest's `disable-debug-logger-v1` patch ID and verifies the binary hash before launch; the original logger-enabled binary is not accepted. Swift tools 6.2+ and macOS 12.3+ are required by the pinned source/build (the README's older baseline is not sufficient to build this revision). Screen Recording remains an OS permission; setup never changes it. The build was verified with Swift 6.2.3 on macOS 26.6; upstream concurrency warnings remain. Other OS/version combinations are unverified.

The reviewed native window recorder uses ScreenCaptureKit on modern macOS. Its generic MCP wrapper is not exposed: it returns filesystem paths and lacks CodePilot's session, consent, privacy and cancellation controls. CodePilot reuses the native engine behind its own lifecycle. Display recording uses the OS `/usr/sbin/screencapture` engine, main display only, with an explicit full-screen grant. Audio is disabled for both. No recorder binary is redistributed.

Install ffmpeg/ffprobe locally using your normal package manager. Set owner-local `CODEPILOT_FFMPEG` / `CODEPILOT_FFPROBE` to absolute paths if needed; macOS defaults use `/opt/homebrew/bin`. The observed installation is ffmpeg 8.0.1. Decoder processes use a file/pipe protocol and MOV/Matroska/WebM format allowlist, no automatic URL retrieval. No GPL media binary is bundled in CodePilot.

watch-mcp's published npm installation command returned 404 during this audit. CodePilot instead vendors its pure adaptive keyframe selector from revision `b68c0b72da0273c9756dcd3a13238e540e00006f`, retaining MIT attribution in `third_party/watch-mcp`. No upstream installer is run; other AI app settings are untouched. Whisper and speech-model downloads are not enabled in this release. The pipeline works with silent videos; spoken narration transcription remains unavailable.

## Tools and authority

`screen_recording` actions:

- `start`: approved `project_id`, a current trusted Computer Use `session_id`, `source: window|display`, optional `target_app`, `duration_seconds` (1–300; must fit the session's remaining TTL). Human confirmation shows scope/duration/local-only policy before capture. Window selection must resolve uniquely inside the session scope. Display capture additionally requires `scope.full_screen=true`.
- `stop`: seals an active recording and probes its actual dimensions/duration; `recording_id` identifies it.
- `cancel`: stops and discards the active local video. Revocation/expiry, privacy/scope change and Gateway shutdown also cancel.
- `status`, `list`, `latest`: return bounded metadata, explicit state and stop guidance. `is_recording=true` marks starting/recording/stopping. The start response and status are visible in ChatGPT; macOS may also show its native capture indicator. No separate persistent CodePilot menu-bar HUD is implemented.
- `import`: relative video path under the approved workspace, explicit confirmation, local copy only. Symlink/traversal escapes and invalid/oversized media are denied. The original file is preserved.

Example after starting a scoped Computer Use session:

```json
{"project_id":"APPROVED_PROJECT","action":"start","session_id":"SESSION_UUID","source":"window","target_app":"TextEdit","duration_seconds":120}
```

Recording can run in Observe mode because it does not synthesize input; Interactive is required for the existing click/type/scroll tools. An authorization to record is not authorization to interact or share arbitrary media. Missing approval UI fails closed. Stop/cancel do not ask again. Native window recording also has its own duration deadline, so a hard Gateway crash cannot create an unlimited capture. Uncatchable process death may leave a private interrupted file until reconciliation; active controls belong to the process that owns the recording.

`recording_analysis` actions:

- `timeline`: metadata and paginated observed tool events (`event_offset`, `event_limit`), optionally filtered by `start`/`end`.
- `keyframes`: bounded adaptive selection (`budget` 1–16), timestamp/change metadata and real MCP JPEG blocks; optional segment `start`/`end`.
- `frame`: one frame at `timestamp` seconds.

Image actions show a human sharing confirmation before extraction/forwarding. Imported/display videos have no historical AX masks: only approve after reviewing the requested content for secrets/unrelated sensitive data. Known text/search-field and excluded-window rectangles are masked for managed window recordings. No video bytes or local video paths are returned as substitutes for images. Existing MCP image/size/redaction limits apply. Frame exports do not upscale small sources.

Limits: 512 MiB input/file, 15-minute imported video, at most 16 million source pixels, 300-second analysis segment, at most 600 grayscale analysis samples, 16 selected frames and the Gateway's 4 MiB forwarded-image budget. Invalid/unreadable media, changed sealed files, missing recent window privacy observations and unsupported protocols/formats fail closed. Decoder cancellation/timeout is bounded. Files and captures are private under the existing CodePilot data directory's `recordings/` (directory 0700, completed files 0600); metadata/events reuse the existing SQLite database. Raw arguments are not added to the general audit log. While explicitly recording a workflow, bounded redacted tool arguments are retained as local evidence.

## Scope and privacy behavior

Native recording can introduce additional AX windows. The desktop guard proves the granted AX root by exact title and CG geometry, then subtracts every foreign AX-window rectangle. Input coordinates, drag paths and disclosed elements cannot touch excluded regions; keyboard shortcuts are refused while a foreign root exists. Unknown foreign bounds or an unprovable main root still cause refusal. This replaces the earlier all-or-nothing rejection without granting another window's authority.

Window capture is pinned to a CG window ID; movement/resizing/minimization, secure fields or lost authority cancel it. Periodic privacy observations are recorded. An exported frame without a recent observation is denied. These are cooperative AX/OS checks, not an atomic sandbox or a guarantee that every unlabeled secret will be recognized. Raw local video itself is not redacted, so record only content you are authorized to retain. A human approval or a published Skill cannot bypass current scope or high-risk protections.

## Acceptance

```sh
npm run build
node --test --test-concurrency=1 dist/recordings/recordings.test.js dist/mcp-adapters/guards.test.js
node scripts/accept-recording.mjs
```

The live script auto-responds to forms only in its isolated, disposable test Gateway. Never reuse that automatic approval handler in production. It opens a uniquely named TextEdit fixture, records actual clicks/typing/scrolling, stops and decodes the video, receives actual MCP JPEG blocks, checks cancel and session-emergency deletion, and cleans its temporary workspace/data/documents. Only fixture images and safe acceptance JSON remain in gitignored `artifacts/recording`.

Historical local acceptance before the final privacy hardening: approximately 4.9 seconds, 672 × 438, three observed tool actions and two real JPEG blocks, with the model visually inspecting a readable extracted frame. Secure Tunnel delivery of these **new recording-analysis** image tools is still unverified; the earlier screenshot-path report does not substitute for it. Display capture, microphone/narration, all macOS versions and third-party recording scenarios are not claimed verified. See `CODEPILOT_2_PROGRESS.md` for the active milestone and next steps.
