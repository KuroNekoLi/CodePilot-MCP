# CodePilot MCP — Tool Contract & Safety Compatibility Audit V1

- **Baseline Commit**: `4bcd8ae` (`main`)
- **Standards**: OpenAI Plugin Guidelines, MCP Server Reference, Metadata Optimization Guide, MCP Specification (`Tool` & `ToolAnnotations`)
- **Runtime Coverage**: macOS (`darwin`), Windows (`win32`), Linux (`linux` / Muse Docker & CI)

## 1. Executive Summary & Baseline (`4bcd8ae`)

Commit `4bcd8ae` already delivered four foundational improvements (verified before V1 work so nothing was duplicated):
- Added `git_inspect` (`src/git/tools.ts`) with read-only annotations (`status`, `diff`, `log`, `branches`).
- Added initial `gitErrorSource` (`src/git/authentication.ts`) wired into `git_inspect` and `git_approval_decide`.
- Added explicit 4-flag annotations on `vps_coordinator_status` (`src/vps/tools.ts`).
- Simplified MCP server `instructions` (`src/index.ts`).

V1 completes full specification compliance across all three MCP server surfaces (`codepilot-mcp`, `codepilot-muse-worker`, `codepilot-windows-desktop`), fixes the `src/git/git.test.ts` CI regression introduced by `4bcd8ae`, adds `trust_status`, expands `git_inspect` to all 15 read-only Git operations, and introduces a unified, evidence-based 8-category error attribution module (`src/error-attribution.ts`) + protocol-level `tool_name` / `error_source` diagnostics.

## 2. Before / After Contract Diff

| Metric / Capability | Baseline (`4bcd8ae`) | After V1 |
|---|---|---|
| `codepilot-mcp` complete 4-flag `annotations` | Partial (79 missing, 16 partial) | **132 / 132 (100%)** (130 default + `git_native` + `shared_engineering_memory_query`) |
| `codepilot-muse-worker` (`yt_*`) `title` + 4-flag `annotations` | Missing `title`; partial `annotations` | **34 / 34 (100%)** |
| `codepilot-windows-desktop` `title` + `description` + 4-flag `annotations` | `0 / 14` | **14 / 14 (100%)** |
| Read-only `git_inspect` actions | 4 actions (`status`, `diff`, `log`, `branches`) | **15 actions** (all read-only Git inspections shared via `runGitReadAction`) |
| Read-only `trust_status` tool | Absent (mixed into mutating `trust_manage`) | **Added** (`status`, `audit`, `readOnlyHint: true`, `openWorldHint: false`) |
| Knowledge cache mutation accuracy | `project_knowledge` & `postman_recipe` marked `readOnlyHint: true` | **Corrected** (`readOnlyHint: false` for `refresh` / `bind`) |
| `bbc_news_pipeline` idempotency accuracy | `idempotentHint: true` | **Corrected** (`idempotentHint: false`) |
| Error attribution | Git-only 5-source string in 2 tools | **Unified 8-category evidence-based attribution** across all tools + Muse + Protocol Diagnostics |
| `outputSchema` coverage | 4 tools (`knowledge_*`, `project_knowledge`, `postman_recipe`) | 4 tools (schema updated to permit optional attribution fields; remaining 128 tools remain `structuredContent`-typed) |

## 3. Official Specification Tool Inventory

### 3.1 `codepilot-mcp` (Mac / Windows / Linux Gateway — 131 inspected + `shared_engineering_memory_query` opt-in)

| Tool Name | Title | `readOnly` | `destructive` | `idempotent` | `openWorld` | `outputSchema` | Side Effects | Authorization Boundary |
|---|---|---|---|---|---|---|---|---|
| `learning_content_workflow` | Generate English learning material from SRT / 製作英文學習教材 | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Read-only bundled workflow/skill path discovery |
| `youtube_download_workflow` | YouTube Download / YouTube 影音下載 | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Read-only bundled workflow/skill path discovery |
| `interactive_textbook_workflow` | Interactive Technical Textbook Generation / 互動技術電子書 | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Read-only bundled workflow/skill path discovery |
| `bbc_news_pipeline` | BBC News Pipeline / BBC 流程 | `false` | `false` | `false` | `true` | No | Claims/checkpoints Coordinator jobs and runs local media/validation/publish steps | Approved write project + Coordinator bearer auth |
| `engineering_memory_capture` | Capture engineering history for review | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `engineering_memory_search` | Search explicitly scoped project engineering knowledge | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `engineering_memory_link` | Propose cross-project memory navigation link | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `engineering_memory_related` | Read reviewed cross-project links | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `oracle_status` | Oracle SQLcl integration status | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_result_read` | Read a preserved Oracle result chunk | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_observation_get` | Inspect an existing Oracle observation receipt | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_verify_evidence` | Capture or reverify a live Oracle observation | `false` | `false` | `false` | `true` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_list_commands` | Oracle list commands | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_find_query` | Oracle find query | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_run_readonly_query` | Oracle run readonly query | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_execute_saved_query` | Oracle execute saved query | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_save_query` | Oracle save query | `false` | `true` | `false` | `true` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_update_query` | Oracle update query | `false` | `true` | `false` | `true` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_deprecate_query` | Oracle deprecate query | `false` | `true` | `false` | `true` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_query_history` | Oracle query history | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `oracle_approve_team_query` | Oracle approve team query | `false` | `true` | `false` | `true` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + central Oracle profile grant + SQLGlot single-SELECT gate |
| `change_approval_show` | Show an existing file-change approval card | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `workspace_approval_show` | Show an existing project-access approval card | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Central workspace registry / human approval |
| `postman_approval_show` | Show an existing Postman approval card | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_approval_decide` | Decide Postman write from approval card | `false` | `true` | `false` | `true` | No | Mutates remote Postman collection/request state after policy/approval | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_permission` | Inspect or revoke persistent Postman permission | `false` | `false` | `true` | `true` | No | Connects to Postman MCP and can revoke persistent always-allow grant | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `vps_connect` | Connect to a VPS using native OpenSSH | `false` | `false` | `true` | `true` | No | Probes SSH and (on macOS only, with OS dialog) may enroll managed SSH public key | Approved project + Full Trust (scope.terminal=native_commands) + strict OpenSSH host check |
| `vps_coordinator_status` | Read production Coordinator deployment status | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + Full Trust (scope.terminal=native_commands) + strict OpenSSH host check |
| `mcp_adapters` | Registered external MCP adapters | `false` | `false` | `false` | `false` | No | Controls or invokes scoped external browser/desktop MCP upstreams | Approved project + central trust / computer_session scope; no raw credentials |
| `computer_session` | Shared browser, desktop and Shell session | `false` | `true` | `false` | `false` | No | Creates/stops ephemeral session or triggers global Emergency Stop | Approved project + central trust / computer_session scope; no raw credentials |
| `mcp_adapter_call` | Call a scoped external MCP tool | `false` | `true` | `false` | `true` | No | Controls or invokes scoped external browser/desktop MCP upstreams | Approved project + central trust / computer_session scope; no raw credentials |
| `computer_shell` | Run Terminal commands under central trust | `false` | `true` | `false` | `true` | No | Executes local OS command or registered command inside project root | Approved project + central trust / computer_session scope; no raw credentials |
| `trust_status` | Inspect centralized trust status and audit log | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Read-only central trust mode & metadata-only audit log |
| `trust_manage` | Centralized trust and Emergency Stop | `false` | `true` | `false` | `false` | No | Revokes grants, triggers Emergency Stop, or opens local Trust UI | Central trust control; enable/expand requires local native UI (Touch ID / Windows Hello) |
| `screen_recording` | Scoped local screen recording | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + explicit Chat/Work approval; local media only |
| `recording_analysis` | Local recording timeline and keyframes | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + explicit Chat/Work approval; local media only |
| `knowledge_search` | Search registered Markdown research documents | `true` | `false` | `true` | `false` | Yes | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `knowledge_read` | Read a verified registered Markdown range | `true` | `false` | `true` | `false` | Yes | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `project_knowledge` | Query and validate persistent project API knowledge | `false` | `false` | `true` | `false` | Yes | Can update local SQLite recipe/API knowledge cache (bind / refresh) | Approved project scope (+ normal review for memory/link mutations) |
| `postman_recipe` | Reuse a source-bound Postman recipe | `false` | `false` | `true` | `true` | Yes | Can update local SQLite recipe/API knowledge cache (bind / refresh) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `memory_artifact_links` | Trace external artifact provenance and impact | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_artifact_inspect` | Verify an approved artifact or exact archive member | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_evidence_inventory` | Inventory evidence structure for enrichment | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_observation_links` | Trace Oracle receipt evidence and possible impact | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_source_search` | Search scoped source files by exact literal | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_intelligence_plan` | Plan multi-source code intelligence | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_intelligence_route` | Execute cross-repository graph discovery | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_intelligence_health` | Check managed provider health and graph freshness | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_intelligence_lookup` | Route a scoped managed symbol or reference lookup | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_code_links` | Navigate between memory and source-code evidence | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `gbp_header_inserters` | Inspect exact GBP Service XML header inserter beans | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `gbp_api_analysis` | Analyze a GBP component using the persistent API workflow | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `get_project_workflow` | Discover the project's API to Postman workflow | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `workflow_target_bind` | Bind a private GBP Postman header target | `false` | `false` | `true` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `gbp_postman_readiness` | Establish source-backed GBP Postman readiness | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `gbp_ctbc_postman_readiness` | Establish direct CTBC Microservice Postman readiness | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_request_verify` | Verify an existing Postman write without executing it again | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_request_workflow` | Preview, approve and verify a GBP Postman request | `false` | `true` | `false` | `true` | No | Mutates remote Postman collection/request state after policy/approval | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `hello` | CodePilot hello | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Local gateway status / approved project metadata only |
| `workspace_register` | Request local project access | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Central workspace registry / human approval |
| `workspace_approval_decide` | Decide local project access | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | App-only UI decision |
| `workspace_list` | List approved projects | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Local gateway status / approved project metadata only |
| `workspace_trusted_mode` | Manage trusted workspace mode | `false` | `false` | `true` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Central workspace registry / human approval |
| `workspace_approve_request` | Approve or deny a project in Chat | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Central workspace registry / human approval |
| `file_read` | Read a project file range | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_patch` | Preview or apply a scoped patch | `false` | `true` | `false` | `false` | No | Creates, updates, moves, or deletes approved project files on apply | Approved read/write project + hash precondition + Full Trust / trusted mode / approval card |
| `code_change_set` | Preview or apply a multi-file change set | `false` | `true` | `false` | `false` | No | Creates, updates, moves, or deletes approved project files on apply | Approved read/write project + hash precondition + Full Trust / trusted mode / approval card |
| `code_change_set_decide` | Record and apply a reviewed code change | `false` | `true` | `false` | `false` | No | Creates, updates, moves, or deletes approved project files on apply | App-only single-use review decision |
| `git_inspect` | Inspect a local Git repository | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope or global Full Trust with absolute repository_path |
| `git_approval_show` | Show an existing Git approval card | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope or global Full Trust with absolute repository_path |
| `git_approval_decide` | Approve or deny Git operation | `false` | `true` | `false` | `true` | No | Mutates local Git index/refs/worktree and may push/fetch configured remotes | App-only single-use approval |
| `git_manage` | Manage local Git changes and remote sync | `false` | `true` | `false` | `true` | No | Mutates local Git index/refs/worktree and may push/fetch configured remotes | Approved project scope or global Full Trust with absolute repository_path |
| `git_native` | Run native Git without CodePilot previews | `false` | `true` | `false` | `true` | No | Mutates local Git index/refs/worktree and may push/fetch configured remotes | Opt-in env flag + global Full Trust (native_commands) |
| `task_begin` | Begin a project task | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_update` | Update task checkpoint | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_resume` | Resume a project task | `false` | `false` | `true` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_plan_create` | Create a proposed packet plan | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_plan_get` | Read a task packet plan | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `task_packet_review` | Review a packet for reuse readiness | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_packet_claim` | Claim a ready packet | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_packet_finish` | Record a packet result | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `task_plan_resume` | Resume a packet plan | `false` | `false` | `true` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `dev_run` | Request or execute an isolated test profile | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + network-disabled container profile + approval |
| `dev_run_status` | Read an approved project's test run status | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + network-disabled container profile + approval |
| `code_find` | Find a code symbol | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_inspect` | Inspect code references or file symbols | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_impact` | Find code references | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_graph_index` | Index the approved project code graph | `false` | `false` | `true` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `code_graph_status` | Check approved project graph status | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_graph_trace` | Trace a code graph call chain | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_graph_search` | Search the local code graph | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `code_graph_architecture` | Read project graph architecture | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `java_dependency_inspect` | Read a Java dependency implementation from its JAR | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `fullstack_trace` | Trace Angular, Java BFF, routing, transformations and SQL | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `api_discover` | Discover Kotlin Retrofit APIs | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `api_trace` | Trace a Kotlin API call path | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `auth_trace` | Trace API header and token provenance | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `jetbrains_status` | Inspect JetBrains MCP capabilities | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_get_run_configurations` | JetBrains get run configurations | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_get_project_dependencies` | JetBrains get project dependencies | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_get_repositories` | JetBrains get repositories | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_get_all_open_file_paths` | JetBrains get all open file paths | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_find_files_by_name_keyword` | JetBrains find files by name keyword | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_get_file_text_by_path` | JetBrains get file text by path | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_search_in_files_by_regex` | JetBrains search in files by regex | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_build_project` | Build approved project in JetBrains | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `angular_benchmark` | Run and poll Angular esbuild benchmark in the IDE | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_execute_run_configuration` | Run approved JetBrains configuration | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `ide_execution_list` | List observed IDE executions | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `ide_console_read` | Read observed IDE console | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `ide_error_summary` | Summarize observed IDE error | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_search` | Search Kotlin/Java symbols in JetBrains | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_call_hierarchy` | Analyze a JetBrains call hierarchy | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `jetbrains_diagnostics` | Inspect a file with JetBrains diagnostics | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + loopback JetBrains IDE MCP (+ write/trusted grant for build/run) |
| `postman_draft` | Create a local Postman collection draft | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_status` | Inspect official Postman MCP capabilities | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_write` | Write to Postman under centralized trust | `false` | `true` | `false` | `true` | No | Mutates remote Postman collection/request state after policy/approval | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_sync_header` | Sync one YAML property to a Postman request header | `false` | `true` | `false` | `true` | No | Mutates remote Postman collection/request state after policy/approval | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_lookup` | Read a Postman collection snapshot | `true` | `false` | `true` | `true` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `postman_verify` | Verify a local Postman draft | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `api_sync_status` | Check API draft source and sync status | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project + Postman read/write policy & human approval card (or Full Trust) |
| `memory_manage` | Manage project memory | `false` | `true` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `memory_query` | Search approved project memory | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_review_candidates` | Review retrieved knowledge candidates | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_get` | Read an approved project memory | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_validate` | Check project memory evidence | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `memory_related` | Explore approved project memory relations | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_relation_suggest` | Suggest related memory candidates | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `memory_relation_manage` | Propose and review knowledge relations | `false` | `false` | `false` | `false` | No | Updates bounded local CodePilot SQLite / artifact / IDE / container state | Approved project scope (+ normal review for memory/link mutations) |
| `memory_context` | Build context for an approved project task | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Approved project scope (+ normal review for memory/link mutations) |
| `workspace_health` | Check local CodePilot health | `true` | `false` | `true` | `false` | No | None (read-only query / redacted snapshot) | Local gateway status / approved project metadata only |
| `shared_engineering_memory_query` *(opt-in)* | Search enrolled shared engineering memory | `true` | `false` | `true` | `true` | No | Refreshes enrolled shared delta cache (read query only) | Enrolled workspace binding + mTLS delta client |

### 3.2 `codepilot-muse-worker` (Linux Coordinator / Mac & Windows Local Runtime — 34 `yt_*` tools)

| Tool Name | Title | `readOnly` | `destructive` | `idempotent` | `openWorld` | Side Effects | Authorization Boundary |
|---|---|---|---|---|---|---|---|
| `yt_worker_status` | Read Muse worker identity and capabilities | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_list` | List today's Muse workflow tasks | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_skill_manifest` | Get pinned Muse skill manifest | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_claim` | Claim today's Muse task by video ID | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_get` | Read owned Muse task state | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_renew` | Renew active Muse task lease | `false` | `false` | `false` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_release` | Release active Muse task lease | `false` | `false` | `false` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_task_recovery_claim` | Claim Muse task for recovery | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_recovery_review_submit` | Submit Muse recovery review receipt | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_checkpoint` | Record Muse stage checkpoint | `false` | `false` | `false` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_artifact_list` | List registered Muse job artifacts | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_artifact_transfer` | Issue Muse artifact transfer ticket | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_artifact_register` | Register uploaded Muse candidate artifact | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_semantic_review_template` | Get Muse semantic review template | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_discovery_start` | Start today's YouTube channel discovery | `false` | `false` | `true` | `true` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_discovery_status` | Poll Muse discovery sweep status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_quality_start` | Start V3 quality operation | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_quality_status` | Poll V3 quality operation status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_category_list` | List ELP publication categories | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_completion_start` | Complete Muse semantic stage | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_completion_status` | Poll Muse stage completion status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_stage_advance` | Advance verified Muse task stage | `false` | `false` | `false` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_native_start` | Start server-side ELP Dart validation | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_native_status` | Poll server-side ELP Dart validation | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_native_advance` | Advance NATIVE_VALIDATION stage | `false` | `false` | `false` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_publication_prepare` | Prepare server-owned Firebase publication | `false` | `false` | `true` | `true` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_publication_find` | Find Firebase publication by request ID | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_publication_status` | Poll server-owned Firebase publication status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_asr_complete_start` | Validate and complete Muse ASR stage | `false` | `false` | `true` | `false` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_asr_complete_status` | Poll Muse ASR completion status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_local_start` | Start fixed local Muse runtime step | `false` | `false` | `true` | `true` | Mutates Coordinator job lease, artifact registration, quality receipt, or local job execution state | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_local_status` | Poll local Muse runtime operation | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_local_publication_find` | Find central publication by request ID | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |
| `yt_local_publication_status` | Read central publication status | `true` | `false` | `true` | `false` | None (read-only Coordinator / ticket query) | Muse worker Bearer credential + Host allowlist + slot/fencing token |

### 3.3 `codepilot-windows-desktop` (Windows Desktop Upstream Adapter — 14 tools)

Exposed only behind `mcp_adapters` / `mcp_adapter_call` on `win32` inside an active `computer_session` desktop scope.

| Tool Name | Title | `readOnly` | `destructive` | `idempotent` | `openWorld` | Authorization Boundary |
|---|---|---|---|---|---|---|
| `list_windows` | List open Windows application windows | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `get_ui_elements` | Inspect Windows UI Automation tree | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `check_permissions` | Check Windows desktop automation permissions | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `get_screen_info` | Read Windows screen dimensions and scaling | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `get_cursor_position` | Read current Windows cursor coordinates | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `focus_window` | Focus a Windows application window | `false` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `click` | Click inside focused Windows window | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `move_mouse` | Move mouse cursor inside focused window | `false` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `scroll` | Scroll inside focused Windows window | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `press_key` | Press a key in focused Windows window | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `type_text` | Type text into focused Windows window | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `drag` | Drag mouse inside focused Windows window | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `open_application` | Launch an allowlisted Windows utility | `false` | `true` | `false` | `false` | Approved project + `computer_session` desktop window grant + target focus |
| `screenshot` | Capture focused Windows window screenshot | `true` | `false` | `true` | `false` | Approved project + `computer_session` desktop window grant + target focus |

> **Note on Internal Python Worker (`oracle-knowledge-mcp`)**: `tools/oracle-knowledge-mcp/core/oracle_knowledge_mcp/server.py` is an internal local stdio worker invoked strictly behind CodePilot's `oracle_*` tools (`oracle_status`, `oracle_result_read`, `oracle_observation_get`, `oracle_verify_evidence`, and the 9 `operations` tools in `src/oracle/tools.ts`). External MCP hosts interact only with CodePilot's annotated `oracle_*` contracts.

## 4. Phase 3 — Unified Error Attribution & OpenAI Support Diagnostic Format

Implemented in `src/error-attribution.ts` and wired into `src/trust/instrument.ts`, `src/git/tools.ts`, `src/git/authentication.ts`, `src/vps/tools.ts`, `src/mcp-adapters/tools.ts`, `src/mcp-adapters/shell.ts`, `src/muse/gateway.ts`, and `src/mcp-protocol-diagnostics.ts`.

| Category Key | Display Label (`source_label`) | Evidence Rule | `server_received` |
|---|---|---|---|
| `codepilot_policy` | `CodePilot Policy` | Explicit trust, project, path, approval, secret-review, or input-contract code | `true` |
| `mcp_protocol_transport` | `MCP Protocol / Transport` | JSON-RPC / transport error (`MCP_PROTOCOL_*`, `MUSE_RESPONSE_*`, `MCP_UPSTREAM_*`) | `true` |
| `local_os` | `Local OS` | Explicit OS `errno` (`ENOENT`, `EACCES`, etc.), `WINDOWS_DESKTOP_*`, missing local binary, or non-zero `computer_shell` exit | `true` |
| `git` | `Git` | Local Git repository/command failure (`NOT_A_GIT_REPOSITORY`, `GIT_COMMAND_FAILED`, etc.) | `true` |
| `remote_service` | `Remote Service` | Remote Git/SSH/Coordinator/Postman/Oracle rejection (`GIT_REMOTE_*`, `COORDINATOR_HTTP_*`, `VPS_SSH_HOST_*`, etc.) | `true` |
| `network` | `Network` | Network `errno` (`ETIMEDOUT`, `ECONNREFUSED`, etc.) or `GIT_NETWORK_*` / `MUSE_UPSTREAM_UNAVAILABLE_*` | `true` |
| `external_host_rejection` | `External Host Rejection` | Host blocked the call **before** the MCP server received any request (`formatUnobservedHostRejection`) | `false` |
| `unknown` | `Unknown` | Generic/ambiguous catch-all codes (`*_FAILED`, `GIT_WRITE_FAILED_REVIEW_STATE`, etc.) — **never guessed** | `true` |

### Pre-Arrival External Host Rejection Handling

When a host rejects a tool call before CodePilot MCP Server receives it, `formatUnobservedHostRejection()` explicitly reports `server_received: false` and states that CodePilot cannot obtain an execution record or determine the external host's internal rejection reason. To assist OpenAI Support diagnosis, retain only the de-identified `support_record` fields:
```json
{
  "timestamp": "2026-12-16T04:00:00.000Z",
  "tool_name": "git_manage",
  "sanitized_error_message": "[PATH_REDACTED] ...",
  "request_id": "req_..."
}
```

## 5. Remaining Limitations

1. **`outputSchema` Coverage**: Only the 4 knowledge/recipe tools (`knowledge_search`, `knowledge_read`, `project_knowledge`, `postman_recipe`) define formal `outputSchema` JSON Schemas. The remaining 128 `codepilot-mcp` tools return validated `structuredContent` payloads without top-level `outputSchema` to avoid breaking heterogeneous dynamic payloads across legacy tools.
2. **External Host Pre-Arrival Rejections**: If ChatGPT/Codex policy filters or host proxies reject a tool invocation before JSON-RPC reaches `ProtocolDiagnosticTransport`, no `tools/call` entry exists in `mcp-protocol-*.jsonl`, and CodePilot cannot observe or diagnose the host's internal decision.
3. **Windows & Linux Runtime Rollout**: This release updates and verifies the local macOS `codepilot-macos` runtime and runs multi-OS CI (`macos-latest`, `windows-2022`, `ubuntu-latest`); separate Windows hosts / production Linux containers pull the new build through their normal update/deploy gates.
