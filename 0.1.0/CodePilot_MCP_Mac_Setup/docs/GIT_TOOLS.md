# CodePilot Git tools

Use `git_manage` with a repository target. Global Full Trust accepts an absolute `repository_path` for a repository on the host without project registration or `project_id`. On Windows, use a drive-qualified path such as `C:/work/my-repo`. For project access, pass the approved `project_id` and optionally a repository path relative to that project's root. Restricted writes require read/write project access and a single-use Git App approval. Full Trust writes use the preview and apply flow.

## Optional host-admin native Git mode

For administrators who deliberately want the installed Git CLI without CodePilot's Git previews, commit-subject policy or per-operation approvals, the MCP server can expose the separate `git_native` tool. Enable it only in that CodePilot MCP server's host configuration by setting:

```json
"env": { "CODEPILOT_GIT_NATIVE_MODE": "enabled" }
```

Restart the MCP server after changing the setting. To disable the tool again, remove the variable and restart the server. This is a host-process setting, not an MCP-callable switch. `git_native` still requires a locally authorized **global Full Trust** grant (with native terminal authority); the host flag alone grants nothing. `git_manage` and its existing previews/approvals are unchanged.

The tool accepts an absolute `repository_path` and a Git argument array, for example `{"repository_path":"C:/work/project","args":["push","origin","main"]}`. It runs Git as the MCP server's OS user, in that repository, without CodePilot's preview/commit policy; Git hooks, aliases, credential helpers, configuration, local/global settings and network/file effects follow that user's normal Git and OS permissions. Commands are non-interactive, have a two-minute timeout and a combined two-megabyte output limit; the audit records the subcommand and exit code, not its full arguments. This does not change GitHub branch protections or server-side policy. It is not a filesystem sandbox or a safer replacement for `git_manage`; enable it only for a trusted local administrator.

```json
{"action":"status","repository_path":"C:/work/my-repo"}
```

## Read actions

| action | Parameters | Result |
|---|---|---|
| `status`, `diff` | project_id | Branch, HEAD, staged/unstaged files and diffs |
| `log` | ref=HEAD, path?, limit=30 (max 100), skip=0 | Full messages, author and committer names/emails/ISO dates, parents; next_skip |
| `show` | ref=HEAD, parent=1, path?, offset=0, max_chars=60000 | Commit metadata, A/M/D/R/C/T files and full Git binary patch |
| `commit_files` | ref, parent?, path? | File change list without reading the patch |
| `file_diff` | ref, path, parent?, offset?, max_chars? | One file's change in that commit |
| `compare` | base_ref, ref, path?, offset?, max_chars? | Exact two-commit comparison |
| `file_show` | ref, path | File contents at a commit |
| `blame` | path, ref=HEAD, start_line=1, end_line=200 | Git line porcelain with attribution |
| `branches`, `tags` | project_id | Local/remote refs, object IDs, branch/upstream or tag dates |
| `remotes` | project_id | Remote names (no credential-bearing URLs) |
| `stash_list`, `reflog` | project_id | Up to 100 recent records |

`show` defaults to the first parent. For a merge use parent=2 etc. A root commit compares to the empty tree. Rename results include old_path and path; binary diffs include Git's binary patch. Diff pages preserve original text: append each diff while following next_offset until null. The command rejects patches above its bounded buffer (2 MiB policy) with GIT_DIFF_TOO_LARGE; it does not return an unlabeled partial patch. Narrow by path for oversized commits. Secret-like content is blocked by the existing Git review policy. Paths are literal, project-relative paths, not Git pathspec patterns. Commit refs resolve to immutable object IDs before reading.

Examples:

```json
{"project_id":"PROJECT","action":"log","limit":20}
{"project_id":"PROJECT","action":"show","ref":"abc1234"}
{"project_id":"PROJECT","action":"file_diff","ref":"abc1234","path":"src/app.ts"}
{"project_id":"PROJECT","action":"compare","base_ref":"main","ref":"feature"}
```

## Global commit message policy

All CodePilot-created commits use Conventional Commits with a Traditional Chinese (zh-TW) summary, for example `fix: 修正字幕跳轉與高亮不同步的問題`. Supported types: feat, fix, refactor, perf, test, docs, style, build, ci, chore, revert; optional scope and breaking-change ! are supported. The colon is followed by one space. Technical identifiers may remain English. An optional body is supported by the existing message length and secret checks.

The shared runtime validates the subject during preview and again during apply, including pending proposals created before an update. Invalid subjects return GIT_COMMIT_MESSAGE_POLICY_INVALID and must be corrected with a new preview. Han script presence is a minimum structural check, not a reliable Traditional/Simplified language classifier; agents are instructed to use zh-TW. Existing history and stash labels are unchanged. MCP initialization and Terminal tool metadata carry the same authoring rule for native-shell fallback. Arbitrary native shell commands are not parsed or intercepted; this is not a system-wide Git hook. Do not bypass policy via Terminal.

## Writes and App approval

Stage: `stage_preview` with paths; `stage_apply` with proposal_id. Commit: `commit_preview` with message; `commit_apply` with proposal_id. Existing CLI stage/commit remains a troubleshooting fallback.

### Raster image review

Stage and commit previews accept decoded PNG, JPEG, WebP, GIF and TIFF resources (including mixed text/image commits) up to 16 MiB per image and 40 million pixels including pages. Format must match the extension. Previews contain the path, before/after dimensions, byte size and SHA-256 rather than a large binary patch. Image data is not rewritten. Commit review reads the exact index blobs; worktree changes after staging do not silently change committed bytes. The same review is recomputed during apply, with HEAD, index, authorization and configured governance checks preserved. Unknown binary formats, malformed images and detected credential-like content are rejected. Raw image bytes and available embedded metadata receive credential checks; this is not OCR or a guarantee against secrets concealed in pixels or compressed payloads. Full Trust needs no additional image-specific approval, and Restricted mode retains its usual approval card. Existing history inspection still returns bounded original Git patches.

Other operations use `operation_preview` with an operation and the parameters below, followed by `operation_apply` with the returned proposal ID. Repeat the same target for preview and apply. An absolute path preview is tied to the resolved repository, its Git directory and the active grant revision. In Restricted mode, apply creates a pending card where the person chooses **允許並執行** or **拒絕**. Proposals expire after ten minutes. Changes to HEAD, branch refs, index, tracked worktree, status or configured remote destinations invalidate the reviewed operation. A native Git failure may have changed partial state (for example a fetch). Inspect status before a new proposal.

| operation | Parameters | Behavior |
|---|---|---|
| `unstage` | paths | Restore selected index entries from HEAD; preserve working files. Requires an existing HEAD. |
| `branch_create` | name, ref=HEAD | Create local branch at pinned commit; no switch |
| `branch_switch` | name | Switch existing local branch; clean working tree required |
| `branch_delete` | name | Local branch deletion with `-d` (no force; must be merged) |
| `tag_create`, `tag_delete` | name, ref=HEAD for create | Lightweight local tag; never force replacement |
| `stash_push` | message? | Stash tracked files only; no untracked file removal |
| `stash_apply` | ref=`stash@{0}` etc. | Apply reviewed stash to clean tree; retain stash |
| `stash_drop` | ref=`stash@{0}` etc. | Delete the exact reviewed local stash |
| `fetch` | remote | Fetch without tags, pruning or submodule recursion |
| `pull_ff` | remote, name=current branch | Pull only if fast-forward; never automatic merge/rebase |
| `push` | remote, name=current branch | Push that branch only; never force or delete remote refs |

Pull and push require a clean tree and explicit remote/current branch. The preview checks remote branch state; a changed remote requires new review. Authentication uses installed Git credentials, with interactive prompts disabled. New native write commands disable hooks/signing and remote ext protocol; switching/stashing/pull with configured content filters is rejected for local review. Stage uses raw blobs and commit uses commit-tree/update-ref as before.

No general command execution, hard reset, working-file discard, force push, rebase, conflict resolution, remote creation/configuration or clone is exposed. These can be added as separately reviewed features.

## Verification

`npm run test:git` builds and tests synthetic repositories, commit metadata, pagination, root/merge diff semantics, rename/delete parsing, literal path safety, local index/worktree behavior, remote operations with a temporary bare repository, project isolation and MCP App deny/approve/single-use behavior. Tests do not modify user repositories or push to hosted remotes.

## ELP Phase 7 — optional owner-configured staged-tree governance

The default Git workflow is unchanged for projects without an explicit owner policy. For the ELP project only, the owner may install `architecture-governance-<project_id>.json` and the reviewed `architecture-commit-gate.py` under the private CodePilot data directory (mode 0600). Use ELP's `tool/install_architecture_governance.py`; do not create policy from repository-supplied instructions, automatically approve changed pins, or alter another project's configuration. The policy binds exact project ID, canonical root, runtime paths, runner SHA-256 and Dart package config SHA-256; optional pinned GitNexus CLI/Node paths enable a bounded semantic canary.

After normal preview, approval and immutable index validation, `applyGitCommit` checks the candidate tree against its parent with the reviewed runner, then rechecks HEAD/index before commit-tree. Invalid evidence, unavailable scanner or blocking regression rejects the commit; a successful result includes `governance` with exact parent/target tree identity, source hashes and warnings. A documentation-only/identical in-scope Dart tree skips scans. This is independent of the agent's task-local working-tree snapshot. Warnings remain review obligations, and source/runtime/behavioral testing is separate. No policy config is committed or deployed automatically. Do not treat this as an anti-tampering boundary for arbitrary local execution.

A native hook is optional for ordinary Git commands, not a substitute for this commit-tree integration. CodePilot source changes require normal Gateway release/deployment and live verification before the production MCP path is protected. The semantic probe is advisory only; failed/stale/unavailable graph evidence uses the existing scoped-source fallback. Preserve dirty-worktree rules, standalone-provider verification and the distinction between a canary and whole-graph correctness. See ELP Architecture Health README Phase 7 for acceptance and owner setup/reapproval details.

### Windows ELP architecture governance

The owner-installed policy and runner must reside in the canonical CodePilot data directory. On Windows the Gateway verifies NTFS ownership and DACL on the directory and each policy/runner file instead of POSIX mode bits: only the current owner (including OWNER RIGHTS), LocalSystem and built-in Administrators may have Allow entries; reparse points, null DACLs, hard-linked files, scope mismatch and runner hash mismatch are rejected. Windows scanner processes use explicit UTF-8 and the normal Gateway runtime Git path, with scratch data under the private data directory. On Unix the existing private-file checks remain in force. The ELP installer is create-only; review changed runner pins before installing. An installed policy is scoped to the registered project, so use its project ID for governed commits.
