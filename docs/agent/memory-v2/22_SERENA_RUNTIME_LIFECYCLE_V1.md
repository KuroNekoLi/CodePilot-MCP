# Serena Runtime Lifecycle V1

Managed Serena is optional and does not gate CodePilot core readiness. Explicit owner-configured Serena commands take precedence. The Windows/macOS launcher provisions pinned Serena 1.5.3 and uv 0.9.18 in a separate virtual environment; it checks available disk before provisioning, keeps pip temporary files on the provider volume, and disables pip cache. It binds MCP to the approved project root and uses the existing read-only adapter and source fallback.

## Storage configuration

Set `CODEPILOT_PROVIDER_DATA_DIR` to an absolute local directory via the launcher's `config.env` or process environment. Defaults to `CODEPILOT_DATA_DIR`. Do not relocate the core SQLite database or the running release merely to move providers. On Windows, `D:\\CodePilot-Runtime` is an example; a fresh installation is preferable to moving a Python virtual environment across volumes. The managed adapter routes uv cache, Python downloads, tools and temporary files to the Serena provider directory. This setting currently routes Serena only; GitNexus storage changes are separate.

## Windows acceptance (2026-12-16)

- Recovered from disk exhaustion (Windows error 112); C drive subsequently had about 70 GiB free, so no broad deletion was needed.
- D-drive isolated Serena MCP returned the fixture symbol `lifecycle_probe` and the reference in `caller` successfully. Full build passed. Focused launcher/lifecycle/adapter tests: 35/35. Broader code-intelligence suite: 39/40 due to Windows `EPERM` creating a symlink in the pre-existing GitNexus metadata test.
- Production configuration and running runtime were not changed. macOS/Linux real provider checks remain outstanding; the current launcher is Windows/macOS only. A CLI installation receipt is not proof of language-server readiness for every project/language.
