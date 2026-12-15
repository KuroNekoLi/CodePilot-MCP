# Multi-file changes: paths and conflict recovery

`code_change_set` prepares up to 50 create/update/delete/move operations against the current files. Preview is read-only. Each `update` contains the final complete file content and the current file SHA-256; combine all edits for that file into this one operation.

## Path rule

Each normalized path belongs to at most one operation in a proposal. An update/delete internally uses its own path as both source and destination; this is one touch, not two. A move reserves both its source and destination against other operations. Slash normalization and existing filesystem/path checks still apply.

| Input | Result |
| --- | --- |
| One update to `a.txt` | Allowed |
| One delete of `b.txt` | Allowed |
| Update `a.txt`, delete `b.txt`, create `c.txt`, move `d.txt` to `e.txt` | Allowed |
| Two updates to `a.txt` | Conflict; combine final content into one update |
| Update and delete `a.txt` | Conflict; choose the intended final operation |
| Two moves targeting `new.txt` | Conflict; choose distinct final destinations |
| Move `old.txt` then edit the newly moved file | Use sequential proposals; re-read the new path and hash before its update |

The operations are a proposal against one filesystem snapshot, not a sequential script. CodePilot does not guess which competing full-file replacement should win.

## Conflict result

A real overlap detected during preview returns the existing `CHANGE_PATH_DUPLICATED` code plus normalized path and **1-based** operation numbers:

```json
{
  "code": "CHANGE_PATH_DUPLICATED",
  "details": {
    "path": "a.txt",
    "first_operation": 1,
    "conflicting_operation": 2
  }
}
```

Read the indicated operations, combine the intended edits, and preview again. If the intended operations depend on intermediate filesystem state, use separate proposals and refresh hashes after each apply. No file is written by a rejected preview.

## Approval and integrity

Full Trust authorizes applying the exact proposal inside its grant without an additional approval card. Other modes follow the effective central workspace approval policy. The file hash, scope, symlink, sensitive-path, expiry and authorization-revision checks remain in effect. A file changed after preview causes a stale-hash failure rather than applying an old replacement. The apply implementation retains its staging/backup/rollback behavior.

## Regression record — 2026-11-06

The former implementation inserted `from` and `to` into one global touched-path set independently. Since updates and deletes set both to the same path, even a single valid update was rejected. This was reproduced through the actual Mac Secure Tunnel with one disposable fixture update, returning `CHANGE_PATH_DUPLICATED`.

The fix deduplicates endpoints inside each operation before recording ownership across operations. Actual overlaps still fail and now carry actionable diagnostics. Tests cover single update/delete, mixed operations, normalized cross-operation collisions, stale hashes without partial installation, path/symlink/sensitive-file checks, and actual SDK/Gateway error/apply behavior.

Implementation: `src/patch/change-sets.ts`, `src/index.ts`; regressions: `src/patch/change-sets.test.ts`. The separate recording/Skill development remains paused in the original worktree.

Validation completed: **104/104** full regression tests passed. Actual Mac Secure Tunnel preview/apply/readback succeeded for an update+delete fixture; an actual duplicate returned the path and operations 1/2, with no file changes from rejected preview. Production Full Trust remained enabled. See [committed live evidence](validation/CHANGE_SET_PATHS_2026-11-06.json).

## Source-aware development workflow

Use the registered project and its exact source path for all normal file edits. Prefer code_change_set for complete files and code_patch for small hash-checked edits. Use computer_shell for build, tests and command execution, not as the normal file editor. Provider authentication must stay inside the approved SDK or local credential provider. No credential values in tool inputs or source. A rejected security review is a blocker: report the category and investigate the reviewed source in an isolated fixture. Do not retransmit rejected payloads through a different transport. File paths, content hashes, diff review and authorization are still mandatory.
