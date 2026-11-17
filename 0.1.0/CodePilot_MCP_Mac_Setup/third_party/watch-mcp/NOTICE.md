# watch-mcp component provenance

`src/recordings/vendor/watch-select.ts` contains the unmodified adaptive keyframe selector from `Takinggg/watch-mcp`, commit `b68c0b72da0273c9756dcd3a13238e540e00006f`, path `src/select.ts`, with an attribution header prepended. Original MIT license and copyright are in `LICENSE` beside this notice.

Only this pure selection component is vendored. CodePilot does not run the upstream installer, configure other AI apps, download Whisper models or add a cloud analysis service. Media decoding uses separately installed ffmpeg/ffprobe; their binaries are not redistributed here. The pinned FrontMage recorder is fetched/build-verified by `scripts/setup-recording.mjs`; its own repository retains its MIT license.
