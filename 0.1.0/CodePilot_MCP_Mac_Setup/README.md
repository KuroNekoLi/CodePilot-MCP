# CodePilot MCP

CodePilot is being built in independently verifiable packets. This local MCP gateway supports explicitly approved workspace access, scoped file reads, single- and multi-file change proposals, SQLite task checkpoints and memory, optional read-only code-intelligence adapters, Kotlin Retrofit source tracing, and a scoped Git workflow.

For a feature overview and repository-wide documentation index, see the [repository README](../../README.md). Mac users who want an agent to carry out setup can follow the [Mac copy-and-paste agent prompt](docs/MACOS_AGENT_SETUP_PROMPT.md); Windows users can use the [Windows agent setup prompt](docs/WINDOWS_AGENT_SETUP_PROMPT.md).

## Browser, desktop and registered Shell

[Computer Use and pluggable MCP adapters](docs/COMPUTER_USE.md) adds the stable `mcp_adapters`, `computer_session`, `mcp_adapter_call` and `computer_shell` tools. Trusted Workspace grants one scoped browser/desktop/Shell session; Observe stays read-only. See the guide for pinned installation, owner configuration, live acceptance and connection refresh.

## Screen recording

[Local recording and analysis](docs/RECORDING.md) adds `screen_recording` and `recording_analysis`: explicitly approved bounded capture, local media, timestamped events and selected JPEG frames. See [2.0 milestone progress](docs/CODEPILOT_2_PROGRESS.md).

## Requirements

- Node.js 22 or later
- npm

## Windows and macOS setup

Use the same source checkout on either OS. The shared launcher detects Windows/macOS, stores local settings outside the repository, and uses Windows current-user DPAPI or macOS Keychain for Runtime and optional Postman keys. See [Windows / macOS setup](docs/CROSS_PLATFORM_SETUP.md).

```text
node scripts/codepilot.mjs setup
node scripts/codepilot.mjs doctor
node scripts/codepilot.mjs key
node scripts/codepilot.mjs connect
```

Windows also provides `Connect-CodePilot.cmd`; macOS provides `bash Connect-CodePilot.command`. Each active computer needs its own Tunnel ID. The launcher builds before reconnecting, and existing Mac adapter discovery remains available.

## Run locally

```powershell
npm ci
npm run build
npm start
```

`npm start` launches an MCP stdio server. Configure an MCP host to run `node` with the absolute path to `dist/index.js` and use the project directory as its working directory.

For a macOS local runtime, follow [the macOS setup guide](docs/MACOS_SETUP.md). The Gateway must run on the same Mac that owns the project files. Mac installation/build, the Tunnel, and in-chat project approval have been exercised; the latest adapter settings still await a Tunnel reconnect and live ChatGPT verification.

To verify the protocol exchange locally:

```powershell
npm test
npm run smoke
```

The MCP tools currently provide:

- `workspace_register`: inspect only an absolute root's metadata and create a pending request, then show the MCP App approval card with the canonical path and **read-only / read-write / deny** choices. Project files remain inaccessible until a person chooses.
- `workspace_list`: list locally approved project IDs and names.
- `file_read`: read a bounded root-relative file range from an approved project.
- `code_patch`: preview a one-file exact-text change; apply asks for a Chat/Work confirmation and rechecks the file hash.
- `code_change_set`: preview and atomically apply up to 50 create/update/move/delete operations with per-file hashes, root/path checks, rollback on an apply error, and a single human confirmation for the complete diff.
- `git_manage`: inspect paginated history, full commit messages/authors/dates, changed files, parent/commit/file diffs, historical file contents, blame, branches/tags/remotes/stashes/reflog. Stage, commit, unstage, branches, tags, stash, fetch, fast-forward pull and non-force push use a dedicated Git MCP App with state checks and audit records. All agent-authored commit subjects follow Conventional Commits with a Traditional Chinese summary (e.g. `fix: 修正播放器問題`); the structured Git path validates preview and apply. See [Git tools](docs/GIT_TOOLS.md).
- `task_begin`, `task_update`, `task_resume`: store task checkpoints and redacted tool events in SQLite, and return a compact capsule of approved project decisions.
- `task_plan_create`, `task_plan_get`, `task_packet_review`, `task_packet_claim`, `task_packet_finish`, `task_plan_resume`: persist explicit packet DAGs, require reuse evidence before a packet is ready, serialize overlapping writer paths with expiring leases, enforce dependency/completion evidence, and recover expired claims. These tools coordinate work; they do not start subagents or add model inference.
- `dev_run`: request one of three fixed test profiles; execution is available only inside a digest-pinned, no-network Docker or Podman container and requires explicit approval in Chat/Work or the local CLI. Flutter tests use the same isolated profile when the pinned image contains Flutter.
- `dev_run_status`: recover one run's persisted status, detect a runner process interrupted by a service restart, and return a bounded redacted output tail; full logs remain in the local run artifacts folder.
- `code_find`, `code_inspect`, `code_impact`: optional Serena symbol lookup, file diagnostics/overview, and reference search.
- `code_graph_index`, `code_graph_status`, `code_graph_search`, `code_graph_trace`, `code_graph_architecture`: optional codebase-memory indexing and project-scoped graph queries.
- `java_dependency_inspect`: resolve a fully qualified class from the project IDE classpath, read its decompiled JAR implementation, and report archive/class hashes, coordinates and decompiled line ranges. External JAR roots must be explicitly bound to the approved project. See [JAR analysis](docs/JAR_ANALYSIS.md).
- `project_knowledge`, `postman_recipe`, `gbp_api_analysis`: persist source/API evidence, dependency graphs and source-bound request recipes; validate dependency content and Git state before cache reuse. See [PPI architecture, tools, acceptance and operations](docs/PPI_IMPLEMENTATION_REPORT.md). Runtime verification remains separate from Postman configuration readback.
- `fullstack_trace`: bounded, read-only Angular → Java BFF → BOA/Spring routing → transformations → SQL source evidence, with line/hash citations, candidate edges and explicit gaps. See [supported patterns and limits](docs/FULLSTACK_TRACE.md).
- `api_discover`: inspect Kotlin Retrofit endpoint annotations, method/path, DTOs, dynamic headers, call-site candidates, base URL expressions, and file/hash citations.
- `api_trace`: combine source call-site candidates with an upstream graph or Serena trace when those providers resolve the Kotlin symbol.
- `auth_trace`: map direct Retrofit headers, bound OkHttp interceptor headers, authenticator evidence, Login response-to-token-store evidence, and signing that cannot safely be represented in Postman.
- `jetbrains_status`, `jetbrains_search`, `jetbrains_call_hierarchy`, `jetbrains_diagnostics`: discover native JetBrains IDE MCP capabilities and request read-only symbol, caller/callee, and inspection data with the approved canonical root supplied on every call.
- `postman_draft`: create a source-cited Postman Collection v2.1 JSON draft locally; unknown body/base URL/header values remain unresolved and no remote workspace is changed.
- `postman_status`, `postman_lookup`: discover actual tools from the configured official Postman MCP and read one explicitly named collection. Variable values, request/response bodies, and existing script contents are redacted.
- `postman_verify`: statically check collection methods/URLs and parse script syntax without running scripts or sending requests. Mock/staging modes fail closed until their adapters and approvals exist.
- `api_sync_status`: compare a saved draft's source identity with the current project and report remote sync as `not_applied`; it never claims or attempts a remote sync.
- `memory_manage`: propose a sourced decision, export project memory, or request locally approved deletion.
- `memory_query`: project-scoped FTS5 search with source, evidence, and branch-freshness details.
- `hello`: health check.

## Optional code-intelligence adapters

Adapters are never installed automatically. Configure each executable explicitly with `CODEPILOT_SERENA_COMMAND` / `CODEPILOT_SERENA_ARGS_JSON` or `CODEPILOT_GRAPH_COMMAND` / `CODEPILOT_GRAPH_ARGS_JSON`. The args variables must contain a JSON string array. Verify command and arguments against the installed upstream version. CodePilot starts each adapter with the approved project as its working directory, discovers its tools, and exposes only a read-only allowlist plus one fixed-root local index operation. Path-like inputs and structured outputs are checked against the approved project root. Graph indexes live in one stable CodePilot cache and are keyed by the approved project ID; the index operation uses the approved canonical root and does not write into repository files.

For JetBrains IDE MCP, enable the bundled IDE MCP Server and copy its local HTTP Stream configuration into `CODEPILOT_JETBRAINS_URL`. CodePilot accepts only a loopback HTTP endpoint, discovers the actual IDE tools, and passes the approved `projectPath` on each allowed call. The new Run/Build, dependency, file, and IDE console tools are documented in [JetBrains IDE integration](docs/JETBRAINS_IDE_INTEGRATION.md). IDE build/run requires a separately enabled trusted read/write workspace; named runs also require an explicit local allowlist. Existing Run/Debug tabs require the optional IDE Console Bridge plugin. If the IDE is offline, a capability is missing, or project scoping cannot be established, the call fails closed.

### Code change approvals

`code_patch`, `code_change_set` and `workspace_register` are data-only tools. Full Trust previews return `previewed`, `ui.required:false` and an apply next_action; no approval iframe is opened. Only when `ui.required:true` should the assistant call the explicit show next_action and wait for a decision. See [approval routing](docs/APPROVAL_CARDS.md).

For the official Postman MCP, install/configure Postman's local stdio package and provide `CODEPILOT_POSTMAN_COMMAND` plus `CODEPILOT_POSTMAN_ARGS_JSON` (JSON string array). Keep `POSTMAN_API_KEY` in the process environment or secret store; CodePilot passes it only to the configured child process and never logs it. The adapter lists the live tool set and exposes only configured read operations. Postman collection lookups require the collection ID; remote mutations remain unavailable in this build.

Real Serena 2.1.0 and codebase-memory-mcp 0.12.1 calls were checked on synthetic fixtures. CodePilot's Serena adapter uses fixed read templates and does not expose caller-authored REPL code. Code graph status reports branch/commit/working-tree freshness. `workspace_health` reports adapters as `not_configured` until a command is configured; configuration alone does not establish readiness. General shell, arbitrary REPL, and graph mutation tools are not exposed.

On this Mac, `scripts/start-macos.sh` uses the separately installed, pinned
`CodePilot-MCP/tools/codebase-memory-0.12.1/bin/codebase-memory-mcp` when present.
It disables the upstream HTTP UI and uses CodePilot's existing graph cache.
`connect-macos.sh` launches this wrapper so the adapter configuration survives
future reconnects. An explicit `CODEPILOT_GRAPH_COMMAND` overrides the default.

After `workspace_register` returns a request ID, call `workspace_approve_request` in Chat/Work. The confirmation form shows the canonical root and asks the person to choose read-only or read/write access. Read-only is enough for source review; read/write is needed for separately approved file changes, test runs and Git staging/commits. The selected scope is stored with the project and enforced by write tools. This avoids requiring every user to open a BAT file and type an exact phrase. If the MCP host does not support elicitation forms, use the local CLI fallback (which defaults to read-only):

```powershell
npm run cli -- project approve <request_id>
```

The shared `npm start` and `npm run cli` launchers load the same local `dataDir` setting; an explicit `CODEPILOT_DATA_DIR` environment variable takes precedence. Existing data remains under `~/.codepilot-mcp` by default.

The CLI displays the canonical root with control characters escaped and requires you to type the full confirmation phrase. Use the same `CODEPILOT_DATA_DIR` for the MCP server and CLI so registration survives restarts. The default is `~/.codepilot-mcp`, independent of the server's working directory.

For a one-file patch, call `code_patch` with `action: "preview"`, review the returned diff, then call it with `action: "apply"` and the proposal ID. A Chat/Work form asks the user to approve the exact diff; the file must still match its original SHA-256 hash. When forms are unavailable, run `npm run cli -- patch approve <proposal_id>` and use the returned one-time approval ID.

For Dart refactors that create or move files, call `code_change_set` with `action: "preview"` and a list of `create`, `update`, `move`, and/or `delete` operations. Review the combined diff and file hashes, then call `action: "apply"` with its proposal ID. CodePilot validates the entire set again immediately before writing. The source and destination parents must already exist; project metadata under `.git` and sensitive credential files are denied.

For Git, use `git_manage` read actions directly. For staging/commits use `stage_preview`/`stage_apply` and `commit_preview`/`commit_apply`. Other writes use `operation_preview`/`operation_apply`. Apply returns the Git MCP App; Allow executes once, Deny makes no repository change. Explicit project read/write access is required. Hooks/signing are disabled. See [Git tool actions and examples](docs/GIT_TOOLS.md).

For tests, first request a run with `dev_run`, then confirm the fixed profile in Chat/Work. If the host lacks forms, use `npm run cli -- run approve <run_id>` and pass the returned approval ID back to `dev_run`. Use `dev_run_status` to retrieve the durable status and bounded log tail. The server requires `CODEPILOT_SANDBOX_IMAGE` to name a preloaded image by immutable SHA-256 digest. It runs only fixed `npm_test`, `gradle_test`, or `flutter_test` profiles with network disabled, a read-only container root, and the approved project as the sole writable mount. It auto-detects Docker then Podman, or honors `CODEPILOT_CONTAINER_RUNTIME`. If neither runtime, the pinned image, or the required toolchain is available, execution fails closed; it will not fall back to running project scripts on the host.

For long-term decisions, call `memory_manage` with `action: "propose"` and include the source reference and any root-relative file evidence. The record stays a candidate until a person calls `action: "review"` with `review_action: "approve"` or `"reject"`; Chat/Work shows the title, body, source, and a confirmation form. Deprecating or deleting a memory uses the same explicit review form. If forms are unavailable, the local CLI commands remain available. `action: "export"` returns a project-only JSON export. `npm run cli -- memory backup` creates a timestamped SQLite backup under `CODEPILOT_DATA_DIR/backups`.

## Current status

- P0-01: local stdio MCP bootstrap and real SDK client `tools/list` / `tools/call` verified.
- P0-01, P0-02, P1-01, and P1-02: local packet evidence is recorded in [the milestone report](docs/MILESTONE_P0_P1.md).
- SQLite task checkpoints, redacted tool activity, sourced decision proposals, local review, project-scoped FTS search, JSON export, and local backup are implemented. Chat/Work in-chat approval forms, multi-file change sets, fixed-scope Git staging/commit, and Docker/Podman runner selection have been added in this implementation pass; their end-to-end behavior still awaits the planned overall acceptance run. Real Serena and CBM integration probes are recorded in [vendor evidence](docs/VENDOR_EVIDENCE.md). Kotlin API discovery, synthetic Login/Profile auth provenance, and local Postman draft generation/static verification are implemented as evidence-bounded slices. JetBrains-backed semantic confirmation, Postman remote resource synchronization, and mock/staging execution remain outstanding. This host previously had no Docker/Podman and no WSL distro, so actual Flutter test execution is still blocked until a suitable runtime and pinned Flutter image are installed.
- ChatGPT Secure MCP Tunnel, Streamable HTTP, and production authorization are not yet verified or available.

See the [work package DAG](docs/WORK_PACKAGES.md), [vendor evidence](docs/VENDOR_EVIDENCE.md), and [milestone report](docs/MILESTONE_P0_P1.md).

## Unified Trust / Always Allow

Workspace、Postman、Git、Terminal、Chrome、Mac Computer Use 與 MCP Adapter 共用一份中央授權。Full Trust 優先覆蓋範圍內舊的唯讀及逐次核准設定，跨 Gateway/Chat 對話持久化，直到撤銷。

在此套件目錄執行 `npm run trust:ui`，檢視範圍並透過 macOS 本機驗證啟用。`trust_manage` 可查詢、查看稽核、撤銷與 Emergency Stop；遠端工具不能啟用 Full Trust。詳見 [Unified Trust 操作與架構](docs/UNIFIED_TRUST.md) 與 [任務進度](docs/UNIFIED_TRUST_PROGRESS.md)。

多檔修改請將同一檔案的所有編輯合成一筆 final-content update；路徑衝突會回傳具體檔案與操作序號。詳見 [多檔變更與衝突復原](docs/MULTI_FILE_CHANGES.md)。

## Oracle SQLcl

CodePilot now exposes the existing Oracle query/catalog capabilities through `oracle_*` tools: parsed SELECT, saved aliases, immutable query versions, audit/history and private large-result paging. Run `npm run oracle:setup`, then review the Oracle profile in `npm run trust:ui`. Existing SQLcl native credentials/catalog stay in place; new database accounts do not inherit old grants automatically. See [Oracle integration](docs/ORACLE_SQLCL.md) and [progress/validation gaps](docs/ORACLE_INTEGRATION_PROGRESS.md).

## Learning Content Generation Skill
In a new connected ChatGPT conversation, ask:「使用 CodePilot，請幫我把這份 SRT 製作成英文學習教材」and provide its exact local path or an unambiguous file reference. Discover with the read-only MCP tool \`learning_content_workflow\`. It returns the complete versioned workflow and installed Kit paths. Existing Terminal authorization applies; no new permission, cloud AI API, Firebase operation, source edit, or overwrite. The conversation authors and reviews learning content; the bundled Kit v1.2 validates and exports same-stem \`.learning.json\`. Use a compatible English Learning Player parser/validator (v1.2 reconstruction). See \`skills/learning-content/WORKFLOW.md\`. Run \`npm run test:learning-content\` for isolated fixture tests. For attachments not on the Mac, use the portable Kit in the chat or provide the local path. After deployment refresh the ChatGPT connector tools/start a fresh conversation if discovery is stale.

## BBC News Pipeline Skill

For centralized VPS mode and Windows Worker onboarding, see [Windows BBC 同步接入指引](docs/WINDOWS_BBC_SYNC_GUIDE.md) and [macOS Coordinator Tunnel](docs/BBC_COORDINATOR_TUNNEL.md). The following local compatibility instructions apply only when the central Coordinator is not required.

In a new connected ChatGPT conversation, ask **「執行 BBC 流程」**. The `bbc_news_pipeline` tool performs incremental discovery, imports incomplete jobs, and returns the complete Skill. It supports durable SQLite checkpoints, atomic claims, lease recovery, local ELP Kit validation, and a direct Firebase incremental sync action. Configure the single ELP Owner UID once with `action=configure-owner`; Firebase project and bucket come from the verified ELP contract. Direct sync uses local Google ADC (`gcloud auth application-default login`), confines writes to that Owner path, validates the current ELP schema, uploads media/SRT/learning JSON, and verifies Storage bytes plus Firestore indexes. Because ADC server requests bypass Firebase Security Rules, CodePilot performs its own strict schema and configured-owner checks; there is no remote delete action. The BBC Skill delegates each DOWNLOAD-stage Video ID to the existing `youtube-download` Skill without a separate rights URL or duplicate ledger. The active ChatGPT Agent still performs semantic subtitle and learning-content authoring/review. See [`skills/bbc-news-pipeline/SKILL.md`](skills/bbc-news-pipeline/SKILL.md) and the [acceptance contract](../../docs/agent/bbc-pipeline/ARCHITECTURE_AND_ACCEPTANCE.md). Run `npm run test:bbc-pipeline` for the isolated pipeline suite.
