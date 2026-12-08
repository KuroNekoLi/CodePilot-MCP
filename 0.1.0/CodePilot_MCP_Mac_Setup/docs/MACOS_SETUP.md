# macOS local runtime setup

For the new shared Windows/macOS launcher, credential storage, dependency checks, and matching MCP/CLI data paths, use [Windows / macOS setup](CROSS_PLATFORM_SETUP.md). The existing Mac-only scripts below remain available for this deployment; the shared launcher reuses their adapter discovery by default.

CodePilot can only read files visible to the machine that runs its MCP Gateway. ChatGPT on a Mac does not make the Mac filesystem visible to a Gateway running on Windows. To work on `/Users/...` files, install this CodePilot project and run its local Gateway and `tunnel-client` on that Mac.

## Requirements

- macOS on Apple Silicon or Intel.
- Node.js 22 or newer and npm.
- The official OpenAI `tunnel-client` macOS binary available as `tunnel-client` on `PATH`.
- A Secure MCP Tunnel ID associated with the ChatGPT workspace that will use CodePilot.
- A Tunnel Runtime API key authorized for that tunnel. The launcher loads the key from macOS Keychain (or a hidden prompt) and passes it to `tunnel-client` through `env:CONTROL_PLANE_API_KEY`; it does not write the key into the project.

The dedicated Mac Tunnel is `tunnel_6ae53a0f73ac8191b0a64ecfceadb501` (`CodePilot MCP - macOS`), associated with the 黑貓 organization and ChatGPT workspace `4cf1c1b9-e477-46ab-8c33-6030d36ac92f`. The launcher offers this ID as its default. If the runtime key is in the Mac's Keychain, retrieve it locally and enter it at the launcher's hidden prompt. Use `scripts/configure-tunnel-key-macos.sh` once to store it securely; the launcher can retrieve it from Keychain. never paste it into chat or save it in this project.

Get the official tunnel-client release from <https://github.com/openai/tunnel-client/releases>. Do not use the Windows `.exe` on macOS.

## Prepare and connect this Mac

Copy or clone the CodePilot MCP project directory onto the Mac. In Terminal, run:

```sh
node scripts/codepilot.mjs setup
  node scripts/codepilot.mjs connect
```

The launcher verifies macOS and Node.js 22+, installs the locked npm dependencies, builds CodePilot locally, then asks for the Tunnel ID. It reads the Runtime key from Keychain when available; otherwise it prompts with hidden input. It creates or reuses the local runtime alias `codepilot-macos`, starts `bash <project>/scripts/start-macos.sh` behind the tunnel, and prints runtime status.

The launcher is intended to be run from any working directory. It derives the project location from its own script path. It does not install Node.js or tunnel-client, create an OpenAI Tunnel, modify ChatGPT connectors, or grant project access. The wrapper supplies adapter settings and executes `node <project>/dist/index.js`; `npm ci` and `npm run build` prepare this executable on the Mac before the tunnel starts it.

When a chat asks to inspect a new project, `workspace_register` displays a ChatGPT MCP App card with the canonical path and **允許唯讀 / 允許讀寫 / 拒絕** choices. The server does not read project files until the person selects an option. Read-only is appropriate for source review. Write operations still ask for separate approvals.

## Choose the Tunnel topology

The stdio transport supports only **one active tunnel-client instance per Tunnel ID**. Do not run the Windows and Mac runtimes against the same Tunnel ID at the same time. The official client documents that multiple active stdio instances on one Tunnel ID are unsupported, including during an overlapping restart: <https://github.com/openai/tunnel-client/blob/master/docs/configuration.md#stdio-deployment-limits>.

Choose one of these arrangements:

1. **Move the existing Tunnel between computers:** stop the Windows `codepilot-windows` runtime first, then run the Mac launcher with the existing Windows Tunnel ID. The existing ChatGPT connector can continue using that ID, but requests will reach the Mac only while the Mac runtime is active.
2. **Keep Windows and Mac available at the same time:** use the dedicated Mac Tunnel ID above and keep the Windows runtime on its Windows Tunnel ID. Never run both computers under one Tunnel ID.

When using the existing Windows Tunnel ID, this launcher asks for the word `CONNECT` before starting, as a reminder that the Windows runtime must already be stopped. It cannot remotely verify that the Windows process has stopped.

## Create the separate ChatGPT connection

After `tunnel-client runtimes status codepilot-macos --json` reports `healthy` and `ready`, open ChatGPT on the web and choose **Plugins → Add → Add custom MCP server**. Set the name to `CodePilot MCP - Mac`, choose **Tunnel**, enter `tunnel_6ae53a0f73ac8191b0a64ecfceadb501`, and select **No authentication**. Review the custom MCP risk notice and create the connector. This is a separate ChatGPT entry from `CodePilot MCP` on Windows; it must point to the Mac Tunnel ID.

## Approve a local project

After ChatGPT is connected to the Mac Tunnel, register the Mac project's absolute root path, for example `/Users/linli/WebstormProjects/gbp`. Registration only checks path metadata. Approve the exact root in Chat/Work and select read-only or read/write access before CodePilot can read project contents. This is a separate approval from the Tunnel Runtime API key and does not modify the repository.

## Verify and troubleshoot

Check the runtime on the Mac:

```sh
tunnel-client runtimes status codepilot-macos --json
```

The runtime should report `process_running`, `healthy`, and `ready` as true. Then use ChatGPT's CodePilot connector and call `hello`. If `workspace_register` returns `PATH_NOT_FOUND`, confirm that the CodePilot runtime is on the Mac and that the registered path exists on that Mac. If connector discovery fails, verify the Tunnel/workspace association and that ChatGPT is using the same Tunnel ID as the running Mac runtime.

## Mac adapter verification (2026-11-02)

The installed Mac Gateway, Tunnel, and in-chat project approval card have been exercised. The latest adapters were verified through a separate local Gateway process. The existing Tunnel needs a user-scheduled reconnect to load these settings; live ChatGPT verification of these adapters remains pending.

`start-macos.sh` discovers these installations; explicit environment settings take precedence:

| Adapter | Configuration | Verification and limits |
| --- | --- | --- |
| Code Graph | Pinned codebase-memory-mcp 0.12.1 under `CodePilot-MCP/tools`; HTTP UI disabled; one worker; 4096 MB budget | GBP index/status succeed: 135446 nodes and 408730 edges. Coverage is partial: 333 partially parsed files, 11 unusable parses, 4162 intentionally excluded files. |
| Serena | `~/.local/bin/serena` 2.1.0, REPL interface, approved project working directory | GBP TypeScript and Java symbol lookups succeed. Java uses 31 explicit source roots with Maven/Gradle import disabled in the Serena local override; cross-file Java references were tested. This is source analysis, not a complete dependency classpath or Maven build. See SERENA_JAVA_FIX.md. |
| JetBrains | `http://127.0.0.1:64342/stream` | GBP Java symbol search succeeds. Keep IntelliJ IDEA, its MCP Server, and the project open. The installed IDE does not expose the required `analyze_calls` tool; native call hierarchy is unavailable. |
| Postman | Official `@postman/postman-mcp-server` 2.15.0 under `CodePilot-MCP/tools/postman-mcp` | Authenticated workspace listing and CodePilot discovery succeed. Only allowed reads are exposed; collection lookup requires an explicit collection ID and redacts sensitive content. |

To store or replace the Postman key, run `bash scripts/configure-postman-macos.sh` in Terminal. The system prompts without putting the key in command arguments. It is stored in macOS Keychain under service `CodePilot-MCP-Postman` for the current account. Never paste it into chat. `postman-macos.sh` retrieves the key locally; the startup wrapper enables Postman only when that entry or `POSTMAN_API_KEY` is available.

The test sandbox is intentionally not configured at the user's request. Docker Desktop is available, but no Node/Gradle/Flutter sandbox image has been configured. No GBP tests were run during adapter setup.

When ready, run the unified launcher setup, provide the Mac Tunnel ID, and run `node scripts/codepilot.mjs connect`; the runtime key is loaded from the OS credential store or entered through the local hidden prompt. Then refresh the CodePilot tools in ChatGPT and use a new chat to verify `jetbrains_search`, `code_find`, `postman_status`, and `code_graph_status` against the approved project. This live check is pending.

### Serena reference lookup timeout hardening

`code_impact` now gives its upstream reference call a bounded 180-second timeout instead of using the general MCP default. This applies to both direct and fixed REPL modes; scope checks remain enabled. Transport timeout errors are classified as `SERENA_REFERENCES_TIMEOUT`. Other read operations retain their existing timeouts. The outer MCP host may impose its own shorter deadline.

On 2026-11-02, a separate local Gateway successfully looked up `EAMPageSubmit` in `TW_Lite/src/dev/app/library/common/pageSubmit.ts`: 618 reference locations across 309 files in approximately 15 seconds, even before this hardening. The original reported timeout was not reproduced, so cold indexing/load or host timeouts remain hypotheses rather than a confirmed root cause. Regression checks exercise an intentionally delayed upstream response under short and extended deadlines.

### Updates without repeated key entry

Once, run `bash scripts/configure-tunnel-key-macos.sh` in Terminal and enter the current Runtime API key at the hidden system prompt. The key is stored in macOS Keychain under service `CodePilot-MCP-Runtime-tunnel_6ae53a0f73ac8191b0a64ecfceadb501`, scoped to the current user and Mac Tunnel. It is not written to source or passed as a literal command argument. A locked Keychain may require macOS authentication.

For release updates, use a clean SHA-addressed release checkout and the guarded [Mac Release Lifecycle](MACOS_RELEASE_LIFECYCLE.md). Run `bash scripts/update-macos.sh --bbc-drain-generation LOCAL_GENERATION_UUID` from an independent Mac owner process after local and central maintenance are safely drained. The unified launcher uses the configured alias and OS-stored key. Do not use version-specific launchd jobs or the old direct connect-macos.sh launcher for updates.

This flow was checked with mocked system/Keychain/Tunnel commands: missing credentials, successful restart order, unchanged dependencies, and build failure. These tests did not restart the live Tunnel. Tool schema or MCP App resource changes can still require refreshing ChatGPT's tool metadata.
