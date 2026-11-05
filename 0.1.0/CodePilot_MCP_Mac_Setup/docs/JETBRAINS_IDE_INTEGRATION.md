# JetBrains IDE integration (macOS, IntelliJ IDEA 2026.1)

CodePilot discovers the tools actually exposed by the local JetBrains MCP endpoint and passes the approved canonical project root as `projectPath` on every call. The endpoint must be loopback HTTP. A missing capability, unapproved project, path escape, or read-only execution request fails closed.

## Tools and inputs

All tools take `project_id`. Additional inputs:

| CodePilot tool | Additional inputs | Access |
| --- | --- | --- |
| `jetbrains_get_run_configurations` | `filePath?` | Read |
| `jetbrains_get_project_dependencies` | none | Read |
| `jetbrains_get_repositories` | none | Read |
| `jetbrains_get_all_open_file_paths` | none | Read |
| `jetbrains_find_files_by_name_keyword` | `nameKeyword`, `fileCountLimit?`, `timeout?` | Read |
| `jetbrains_get_file_text_by_path` | `pathInProject`, `maxLinesCount?`, `truncateMode?` | Read |
| `jetbrains_search_in_files_by_regex` | `regexPattern`, `directoryToSearch?`, `fileMask?`, `caseSensitive?`, `maxUsageCount?`, `timeout?` | Read |
| `jetbrains_build_project` | `rebuild?`, `filesToRebuild?`, `timeout?` | Trusted read/write |
| `jetbrains_execute_run_configuration` | `configuration_name`, `wait_for_exit?`, `timeout?` | Trusted read/write + named run allowlist |
| `ide_execution_list` | none | Read |
| `ide_console_read` | `session_id`, `cursor?`, `max_lines?`, `errors_only?` | Read |
| `ide_error_summary` | `session_id` | Read |
| `workspace_trusted_mode` | `action`: `status`, `enable`, `disable` | Enable requires one Chat/Work approval |

Success results use `{ok:true, project_id, data}`. Failures use `{ok:false, project_id, error:{code}}`. Read output is bounded and secret patterns are masked. `ide_console_read` returns `lines`, `next_cursor`, `truncated`, and `limitations`; call again with `next_cursor` for live output. `ide_error_summary` extracts exception, caused-by, frames, and evidence; it does not claim a confirmed root cause without source investigation.

`jetbrains_build_project` and `jetbrains_execute_run_configuration` record sessions observed by CodePilot. A missing exit code means the process may still be running; it is not automatically an error. The IDE may also require its own confirmation. To permit a named run configuration, set `CODEPILOT_JETBRAINS_ALLOWED_RUN_CONFIGS` to a comma-separated list of exact names in the local CodePilot adapter environment, then restart the Tunnel. Keep deployment and database-write configurations out of this list.

## Existing Run/Debug consoles

The official JetBrains MCP tool list in the installed IntelliJ IDEA 2026.1.4 does not expose old Run/Build console text. CodePilot includes a small IDE plugin under `ide-bridge/`. It uses IntelliJ's `RunContentManager` to enumerate currently open Run/Debug tabs and the installed 2026.1 `ConsoleViewImpl.getText()` API to read their text. This implementation is pinned to build 261 because the text accessor belongs to an implementation class. It cannot recover tabs closed before plugin installation or from a previous IDE process. It does not read arbitrary IDE cache files. Existing Build tool-window history is not yet exposed by this bridge; CodePilot captures new `build_project` results instead.

Build the plugin with `bash scripts/build-ide-bridge.sh`. Install the generated `ide-bridge/build/codepilot-console-bridge.zip` through IntelliJ **Settings → Plugins → Install Plugin from Disk**, or copy its top-level plugin folder into the matching IDE plugins directory before the next IDE start. Version 0.1.1 has been installed on this Mac, but IntelliJ requires a restart to load the update. Version 0.1.0 remains active in the current IDE process for the GBP window; the 0.1.1 multi-project fix is pending verification after that restart. Preserve any existing Run tab you want to inspect until then. The plugin writes a mode-0600 descriptor under `~/.codepilot-mcp/ide-bridge` and serves read-only data on an ephemeral `127.0.0.1` port protected by a random bearer token. CodePilot checks the descriptor owner, permissions, exact project root, and supported IDE build before using it.

## Debug workflow

1. Call `workspace_list` and `jetbrains_status`, then `jetbrains_get_run_configurations` for the intended root.
2. Call `ide_execution_list`. If an existing tab is available, call `ide_console_read` or `ide_error_summary` before restarting anything. If not available, report that limit; do not invent a previous error.
3. Locate source with existing CodePilot file/symbol tools, inspect diagnostics and dependencies, and separate log evidence from hypotheses.
4. If a fix is needed, require read/write plus `workspace_trusted_mode(enable)`, preview/apply the smallest hash-checked patch or change set, then run `jetbrains_build_project`. Stop after at most three repair/verification rounds.
5. Return the diff, build/run result, and any remaining limitations. Do not commit unless requested.

Read/write registration alone does not silently enable trusted mode for projects approved under the earlier per-operation policy. Trusted mode is a separate one-time grant. Git stage/commit, database writes, external service changes, and deployment remain separately controlled. The host and IDE may still ask for confirmation.

## Acceptance status on 2026-11-03

- Live JetBrains MCP discovery found the nine requested capabilities on IntelliJ IDEA 2026.1.4.
- Live read-only CodePilot smoke checks returned Run Configurations, 360 dependencies, and 8 in-root open files for GBP. Out-of-root open JAR entries were filtered.
- TypeScript build and 11 automated tests passed. The IDE plugin compiled against the installed IntelliJ 2026.1.4 SDK, was installed from ZIP in IntelliJ, and loaded without restarting the running GBP process.
- Live `ide_execution_list` found the existing `start` Run tab. `ide_console_read` read a bounded page from that existing tab, and `ide_error_summary` completed; no exception was present in the inspected current tail. The same session ID was denied from the separately approved BlackCatNews project, and a read-only workspace was denied `jetbrains_build_project` before any build started.
- In a disposable Spring Boot 4.1.1 project, CodePilot's `jetbrains_build_project` reported an intentional missing-symbol compiler error. A hash-checked CodePilot patch removed the bad line without a second approval under trusted mode; a repeat IDE build returned `isSuccess:true` and no problems.
- A separate intentional `IllegalStateException("ACCEPTANCE_STARTUP_FAILURE")` compiled successfully, then IntelliJ's Run window displayed the exception and exit code 1. The official MCP execution tool could not yet be tested against this fixture because IntelliJ exposed only a Current File run point, not a named Run Configuration. The 0.1.1 bridge update needed to read this second project is installed but pending an IDE restart. Stale closed-tab behavior and Build Tool Window history remain unverified. The running GBP application was left undisturbed.

## Angular build / Benchmark execution

The existing `jetbrains_execute_run_configuration` tool runs Angular npm configurations through the IDE's official MCP. It does not require the Console Bridge merely to start a configuration. The Bridge is useful for polling the still-open Run tab when an execution outlasts the MCP wait limit.

`CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON` is a launcher-supported JSON object mapping approved project IDs to exact Run Configuration names, for example `{"PROJECT_ID":["build:esbuild"]}`. This is an explicit local execution grant for those configurations only. Project read/write access is still required; other configurations retain the previous Trusted Mode plus global allowlist requirement. Names cannot contain wildcard patterns. Keep the setting in the OS user's CodePilot config env; no credentials are stored in it. Revocation removes the corresponding name and restarts the Tunnel.

For GBP, `.run/build_esbuild.run.xml` runs npm's `build:esbuild` in `UI_Workspace/package.json`, with Node 22.22.3. Invoke `jetbrains_execute_run_configuration` with `configuration_name:"build:esbuild"`, `wait_for_exit:true`, `timeout:120000`. It records a session, redacted console output, exit status and `observed_elapsed_ms`. The elapsed measurement covers the MCP execution call (IDE scheduling/startup overhead included), not CPU time or Angular's own build-only timer. `timing_complete:false` means this is only the wait interval; do not report a finished benchmark from it. Follow the session console rather than automatically starting another build.

A single run verifies execution. Performance comparison requires the same checkout, Node/dependency versions and build configuration, and an explicit cold/warm cache policy. This integration does not silently delete Angular caches, install dependencies, change optimization settings or compute a statistical benchmark from one run.

For long builds prefer `angular_benchmark(action="start")`; it returns job_id immediately. `angular_benchmark(action="status",job_id=...)` retrieves the saved result without starting another build. Its IDE wait defaults to ten minutes (max 600000 ms). An unresolved run retains a project lock to prevent accidental duplicate builds; a server restart does not prove the IDE process stopped. If the IDE wait ends without exit code, status remains unknown_or_running unless an explicit exit marker is available in the captured console. A snapshot-only output file cannot establish later completion; inspect the IDE rather than guessing. No new build should be started from an unknown result.

Live verification on 2026-11-05: IntelliJ discovered GBP's build:esbuild configuration and started npm with Node 22.22.3. The initial 120-second IDE wait returned while the build was running. The IDE Console subsequently showed output under UI_Workspace/dist/angular-eam and `Process finished with exit code 0`. This success is recorded as computer-use console evidence; the 120645 ms wait interval is not reported as the complete build duration. Screenshot and sanitized result are under artifacts/angular-benchmark-ide.png and artifacts/angular-benchmark-verification.json.
