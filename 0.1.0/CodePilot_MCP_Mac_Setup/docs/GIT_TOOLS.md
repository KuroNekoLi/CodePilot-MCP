# CodePilot Git tools

Use `git_manage` with a repository target. Global Full Trust accepts an absolute `repository_path` for a repository on the host without project registration or `project_id`. On Windows, use a drive-qualified path such as `C:/work/my-repo`. For project access, pass the approved `project_id` and optionally a repository path relative to that project's root. Restricted writes require read/write project access and a single-use Git App approval. Full Trust writes use the preview and apply flow.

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
