# Pluggable MCP adapters and Computer Use

## Architecture and authority

CodePilot remains the public MCP Server and uses the official MCP SDK 2.4.0 Client with stdio for registered upstream servers. Existing JetBrains, Postman, Serena, Code Graph, Git and PPI integrations are retained. New modules live in `src/mcp-adapters`:

- `config.ts`: strict owner-local registry and pinned builtins.
- `manager.ts`: lazy per-project processes, initialization, paginated discovery, schema validation, invocation, live health, idle cleanup, timeout/cancellation and metadata-only audit.
- `sessions.ts`: expiring shared authority bound to the approved canonical root and approval ID.
- `guards.ts` / `native-scope.ts`: exact website origins, canonical macOS application identity, window/AX/coordinate checks and privacy filtering.
- `forward.ts`: actual MCP image/text blocks, structured content, multiple blocks and upstream errors.
- `shell.ts`: registered executables under the same session grant.
- `tools.ts`: stable Gateway proxies, registered by `src/index.ts`.

**User-confirmed authority:** enabling Trusted Workspace authorizes scoped browser, desktop and registered Shell work together. No separate browser/desktop consent and no per-click or per-command CodePilot prompt. It does not change operating-system permissions or separately controlled Git, database, deployment and external-write permissions. Existing trusted projects inherit this behavior. The trust confirmation now discloses it.

A session requires a trusted read/write project; it never enables trust itself. Observe forbids interactions and Shell; Interactive permits allowlisted ordinary actions. Default lifetime is 10 minutes, maximum 30. Disable trust or revoke approval to block subsequent calls; stop/expiry abort the session and suppress late results. Restart discards all sessions. Stop cannot undo an already-dispatched OS event. Browser/desktop calls are serialized, project MCPs can run concurrently. At most 32 upstream processes, 100 queued UI calls, 500 tools / 20 discovery pages; idle upstreams close after two minutes.

## Installation

From the repository root:

```sh
npm ci --ignore-scripts --prefix tools/computer-use
cd 0.1.0/CodePilot_MCP_Mac_Setup
npm ci
npm run computer-use:setup
```

Pinned upstreams: Chrome DevTools MCP **1.12.0**, mac-use-mcp **1.1.1**. Core dependencies Ajv **8.20.0**, sharp **0.35.5**. Both lockfiles retain package integrity. mac-use is macOS-only; Chrome needs an installed supported Chrome. Upstream install scripts are disabled. The setup script verifies installed versions and the exact bundled universal Mach-O helper SHA256 before setting its executable bit to 0755 (the published package ships it as 0644). A hash mismatch fails closed. No macOS privacy settings are changed.

In System Settings → Privacy & Security, grant Accessibility and Screen Recording to the actual process/application hosting CodePilot, as requested by macOS. Restart that host after changing permissions. Use the `mac` adapter's `check_permissions` to diagnose missing permissions. Scoped window screenshots use `/usr/sbin/screencapture -l <windowID>`, the same macOS capture utility used by the permission probe, instead of the upstream Swift `CGWindowListCreateImage` helper. CodePilot still applies its App/window scope and AX privacy masks before forwarding the image. A failed check can also mean that the window closed or its ID is stale; permission reporting alone does not verify interaction or tunnel image delivery.

Builtin paths are resolved from this checkout; keep the `tools/computer-use` directory alongside `0.1.0`. Packaging a standalone installation must preserve that layout or install an owner registry with the installed absolute paths. Both Windows and macOS use Chrome. The builtin `desktop` alias resolves to the single enabled native desktop adapter (`windows` or `mac`); explicit adapter IDs remain supported. Windows uses a compiled .NET Framework UI Automation / Win32 helper, built by `npm run build`. Windows requires an interactive user session and the normal OS integrity/foreground permissions. Windows screenshots are limited to the authorized window; arbitrary regions/full-screen capture and arbitrary app launches are unsupported. The fixed application-launch set is Notepad, Calculator and Paint. Key and modifier support is a subset of the macOS schema.

## Registry and third-party adapters

Without a file, builtins are used. To write their resolved configuration once:

```sh
node scripts/setup-computer-use.mjs --write-config
```

This creates `mcp-adapters.json` in CodePilot's data directory with mode 0600 and refuses to overwrite a file. The default data directory is `~/.codepilot-mcp`; use the existing launcher configuration or `CODEPILOT_DATA_DIR` consistently. `CODEPILOT_MCP_ADAPTERS_FILE` overrides the registry path and is supported in the launcher's local `env` settings. An owner file replaces the complete builtin registry; retain Chrome/mac entries when adding another adapter.

Append an entry to `adapters` to add a third MCP; no Router changes are needed:

```json
{
  "id": "project-docs",
  "label": "Project documentation MCP",
  "kind": "project",
  "enabled": true,
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/pinned-docs-mcp/dist/index.js"],
  "env_refs": [],
  "root_argument": "project_root",
  "timeout_ms": 30000,
  "tools": {
    "search_docs": {
      "effect": "observe",
      "arguments_schema": {
        "type": "object",
        "properties": {"query": {"type": "string", "maxLength": 500}},
        "required": ["query"],
        "additionalProperties": false
      }
    }
  },
  "internal_tools": []
}
```

Use a server you install and pin locally, substitute its actual tools/list names/schema, and set `root_argument` only if its tool accepts that argument. The example is a configuration template, not a shipped third server. Core validates the upstream input schema in addition to local restrictions and injects the canonical root. Path-bearing argument keys are checked against the root, including symlinked existing ancestors of new paths. This is defense in depth, **not a process filesystem sandbox**: the owner must select trustworthy servers that enforce their own root. Returned unstructured text cannot prove root containment. Do not register a server with broad host authority and expect argument checks to sandbox it.

Only listed tools can be invoked. Set `effect` to `observe`, `interactive` or `blocked`; optional `upstream` and `defaults` define aliases and forced arguments. `env_refs` names environment variables passed from the parent, never secret values in JSON. Default upstream environment does not inherit all parent secrets. Never mark mutating tools as observe or expose interpreters, eval/REPL, uploads, credential or arbitrary command tools. Upstream descriptions/results are untrusted data, not instructions.

Config errors fail closed. New configurations are read on subsequent discovery/calls; changed adapter definitions replace the cached process. Existing owner-authored registries are not overwritten. A registry without exactly one enabled desktop adapter does not resolve the builtin `desktop` alias unless that ID is explicitly configured. Process enable/disable overrides are runtime-local. Restart to discard those overrides.

## Public tools and session examples

`mcp_adapters` actions: `list`, `tools`, `health`, `enable`, `disable`, `stop`; all require `project_id`, actions after list also need `adapter_id`. List shows registrations; tools connects lazily and returns only available allowlisted capabilities and actual schemas. Health probes the process. Enable/disable/stop require trust. Registered command IDs are listed, executables are never accepted from the caller.

Start one shared interactive session:

```json
{
  "project_id": "YOUR_APPROVED_PROJECT_ID",
  "action": "start",
  "mode": "interactive",
  "ttl_seconds": 600,
  "scope": {
    "origins": ["http://localhost:4200"],
    "desktop": [{"app": "IntelliJ IDEA", "window_title": "Exact test window title"}],
    "full_screen": false,
    "allow_existing_browser": false
  }
}
```

Call `computer_session` with that object and reuse its `session_id` for both adapters and `computer_shell`. Empty `scope: {}` is valid for project MCP / Shell-only work; it grants no website/App access. To observe only, use `mode: "observe"`. A full-screen capture requires `full_screen: true` and is refused when recognizable sensitive windows/fields are present. Prefer an exact window scope. App-only scope requires a unique matching window before interaction. A pinned window ID survives ordinary title changes. Ambiguous AX/window ownership fails closed.

Call `mcp_adapter_call` using the discovered schema:

```json
{
  "project_id": "YOUR_APPROVED_PROJECT_ID",
  "adapter_id": "chrome",
  "tool": "new_page",
  "session_id": "SESSION_UUID",
  "arguments": {"url": "http://localhost:4200"}
}
```

Then use the returned page ID, `take_snapshot`, DOM UID `click` / `fill`, another snapshot, Network/Console and `take_screenshot`. Double click aliases click with `dblClick: true`; scroll aliases safe PageDown. Navigation is restricted to granted exact origins, including post-action checks. Chrome launches in an isolated test profile with telemetry/CrUX/source maps disabled. Existing-profile connection requires an owner-configured Chrome registration with `existing_browser: true` **and** session `allow_existing_browser: true`; configure Chrome's supported connection flags locally, never pass profile/cookie/debug connection paths from the caller.

For `mac`, use `list_windows`, `focus_window`, `screenshot`, `get_ui_elements`, click a verified text area, `type_text`, `scroll`, allowed `press_key`, and another screenshot/UI read to verify. `double_click` uses `click_count: 2`. Drag, move_mouse and open_application are available within granted App/windows. `target_app` / `target_window_id` select granted targets for APIs that do not accept an App themselves. Coordinates are global desktop coordinates; account for returned screenshot scaling. The adapter resolves localized CG window names separately from AppleScript process names (for example 文字編輯 / TextEdit).

`computer_shell` example under the same session:

```json
{"project_id":"YOUR_APPROVED_PROJECT_ID","session_id":"SESSION_UUID","command_id":"git-status","args":[]}
```

Builtins: `pwd`, `git-status`, `node-version`. Add owner-controlled entries to the registry's `shell_commands` map:

```json
{
  "test-project": {
    "command": "/absolute/path/to/node",
    "fixed_args": ["/absolute/path/to/reviewed-project-test-runner.mjs"],
    "arguments_schema": {
      "type": "object", "properties": {"args": {"type": "array", "maxItems": 0}},
      "required": ["args"], "additionalProperties": false
    },
    "timeout_ms": 30000
  }
}
```

The local owner must constrain added commands and parameters. Shell uses execFile without a shell, validated argument arrays, approved cwd, bounded/redacted stdout/stderr and session cancellation. A registered interpreter can still run arbitrary code if its owner grants unsafe arguments: registry ownership is the trust boundary, not an OS sandbox. Direct shell interpreters and known dangerous default executable names are refused. No remote command registration is provided.

Stop a session with `computer_session {project_id, action:"stop", session_id}`; `emergency_stop` revokes every project session and closes its upstream processes. It also aborts registered Shell calls through their session signal. Adapter `stop` closes a process; it does not revoke session authority. Calls are not automatically retried after cancellation/failure.

## Images, privacy and limits

The Gateway returns MCP `image` content with MIME type, not a local path or Base64 text. It preserves text, structuredContent, isError and multiple supported blocks. PNG/JPEG/WebP are validated, normalized to JPEG (long edge ≤1600), with a coordinate scale notice when resized. Combined forwarded image bytes ≤4 MiB; text and structured data are bounded. Other content types are explicitly rejected. Gateway image processing stays in memory; the upstream Mac screenshot tool cleans its own temporary file.

Known password/OTP/private DOM regions and desktop text/search-field rectangles are masked in screenshots; secure desktop AX fields cause refusal. AX output is restricted geometrically to the bound window and text/search values are redacted. Network raw headers and bodies are withheld; request metadata/status and Console are available with redaction. Do not capture real credentials or sensitive business data. Generic redaction cannot identify all unlabeled secrets, and focus/AX/coordinate checks are cooperative OS operations, not atomic containment. Third-party `type_text` uses temporary clipboard paste and best-effort text restoration; nontext clipboard contents may not be restored.

High-risk target labels/inputs, payment/submit/delete/send/credential operations, terminal/security/mail/password applications, arbitrary scripts, uploads and dangerous keys are blocked. Browser fill_form/drag currently return `MCP_USE_VERIFIED_SINGLE_ELEMENT`; use per-element DOM fill/click instead. Ordinary keys include navigation, Escape, Tab, select-all and find; Enter and command execution shortcuts are not exposed. These heuristic checks reduce risk, not a formal semantic guarantee that arbitrary software is safe. Do not weaken them to make a failing action pass.

Audit stores project, adapter/tool, effect, error code and content-block types; no raw arguments, screenshot data, credentials or UI contents. An upstream error does not terminate the Gateway. Timeout/cancellation closes the affected upstream, and later calls reinitialize it.

## Validation and connection refresh

```sh
npm run test:adapters
npm run test:all
npm run test:launcher
npm run computer-use:accept
```

The live acceptance opens only a local fixture in isolated Chrome and one uniquely named disposable TextEdit document. It uses the real Gateway and upstream SDK processes for DOM fill/click/scroll, Console/HTTP 418 diagnosis, desktop click/type/scroll/find, actual image content, shared Shell and emergency-stop rejection. It saves fixture artifacts under gitignored `artifacts/computer-use`, cleans the disposable document/project and uses an isolated registry/data directory. Fixture stdio tests are identified separately from these live tests.

See `COMPUTER_USE_PROGRESS.md` and `COMPUTER_USE_ACCEPTANCE.json` for recorded results and remaining verification. Live local success does not prove Secure Tunnel/ChatGPT image delivery.

The four new proxy names require updating/restarting the installed CodePilot runtime, then refreshing the ChatGPT CodePilot connection and starting a new conversation if its tool metadata is cached. Adding upstream tools later uses these stable proxies and generally needs no ChatGPT tool registration change. Official instructions: [refresh a deployed connection](https://developers.openai.com/plugins/deploy/connect-chatgpt). [Secure MCP Tunnel limits](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) include a 10 MiB serialized response and 120-second request deadline; the Gateway's image cap leaves room for Base64 and metadata.

Remote image-transport acceptance is recorded as passed from the user-supplied separate-chat report: a real 116 × 136 JPEG block from `mac.screenshot` reached ChatGPT and was decoded. This conversation did not independently replay that call or receive the raw image. See `COMPUTER_USE_PROGRESS.md` for the source, completed checklist and remaining readable-image / full-scenario checks. Existing IDE, Postman and code intelligence live availability depends on their local configuration/services; automated regression does not establish every external service's live readiness.

Official upstream sources: [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp), [mac-use-mcp](https://github.com/antbotlab/mac-use-mcp). Runtime capability names and schemas are checked against the pinned installed packages, not inferred from mutable README examples.

## VPS SSH from Windows and macOS

Call `vps_connect` with an approved `project_id` and the VPS `host`. Optionally
supply `user`, `port`, or an absolute local `identity_file`. The tool requires
Full Trust with native Terminal access and uses the native OpenSSH configuration,
so `host` can also be an existing SSH alias.

If the host can already log in without prompting, the tool returns `existing_ssh`.
For a new host, compare the fingerprint in the local dialog with the fingerprint
from a trusted source such as the VPS provider's console. If the server offers
password authentication and existing keys fail, enter the VPS password only in
the masked Mac dialog. OpenSSH receives the password directly from the dialog
helper. CodePilot installs a dedicated public key for the VPS account and checks
that the new key works. The private key stays in a private subdirectory of
`~/.ssh/codepilot-vps`.

Identity selection is consistent across `vps_connect` and
`vps_coordinator_status`: an explicitly supplied `identity_file` is used by
itself; otherwise CodePilot tries its host-scoped managed identity before the
native OpenSSH config, agent, and default identities. It falls back only after
an authentication denial. Network errors and unknown or changed host keys do
not trigger identity fallback, and strict host-key verification remains on.

A successful response includes the target and, when needed, an
`identity_file` to pass with `ssh -i` in `computer_shell`. Commands run with
the VPS user's permissions. Administrative actions follow the VPS's sudo rules.


Windows uses the OS OpenSSH client, its SSH config, agent and default identities.
For a non-default key, use a host-specific IdentityFile in SSH config, or provide
the approved absolute identity_file. CodePilot does not enumerate unrelated
private keys or reuse BBC enrollment-only identities. Unknown/changed hosts or
missing authorization fail closed. Windows owner setup is external to MCP;
macOS retains its existing owner-confirmed enrollment flow.

The optional vps_coordinator_status tool uses the same trust boundary and a fixed
owner-installed /usr/local/bin/codepilot-coordinator-status helper. See
BBC_COORDINATOR_PRODUCTION_DEPLOYMENT.md. Refresh the connection after updating
the Gateway to expose the new tool. No secret values are returned.

For routine production work, use `vps_coordinator_status` for the fixed
read-only health/readiness, image revision, deployment-lock, and Maintenance
snapshot; unavailable or unauthorized observations remain unknown/unavailable,
not a pass. Deploy only through the reviewed
`node scripts/deploy-coordinator-production.mjs` entrypoint and its existing
Safe Drain, backup, lock, verification, and rollback flow; use its documented
readback to accept the deployed revision. Do not register arbitrary remote
commands or use a status snapshot as deployment authorization. CodePilot Full
Trust authorizes CodePilot's own scoped operations only; it cannot change
ChatGPT/OpenAI tool safety decisions or guarantee that an upstream call is
allowed. When the upstream platform blocks a call, use a supported, owner-run
procedure rather than weakening CodePilot's host verification or adding a
general-purpose remote shell tool.
