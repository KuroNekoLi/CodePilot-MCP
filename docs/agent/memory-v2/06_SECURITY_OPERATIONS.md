# 06 — Memory Security & Recovery Operations

2026-11-28; source working tree, schema v12; no live deployment or database migration performed.

## Trust policy (owner decision)
The owner explicitly confirmed that memory_manage may auto-approve under Full Trust, because the granted native terminal capability already permits direct local DB access. This supersedes the original blanket human-review requirement in 06. The same project-scoped trust policy is used for memory validation refresh and relation review; other modes retain Chat/Work human review or local CLI confirmation. The optional require_human parameter in the shared helper allows a future stricter operation without changing other approvals. Full Trust is not an authorization to bypass project isolation, evidence checks, state transitions, or send data to third parties. Approval is not verification. A scoped grant expiry or permission change must fail closed. Review tokens bind record and evidence snapshot, project registration identity, branch and revision; reject changes before transaction commit. Candidate proposals, review, alias import and explicit index/vector maintenance require effective read_write access. Ordinary derived index materialization during query is internal caching, not an authorization to change knowledge.

## Data and migration
No new schema version required for these changes. Schema v12 is the highest recognized version; opening an unknown newer schema fails instead of silently running old code. Migration runner retains immediate transactions; task-plan v7/v8 initialization is now atomic. New DB is created owner-only (POSIX 0600); DB and existing WAL/SHM unsafe symlinks or hard links are rejected; secure_delete ON. Existing owner-mode correction happens only on writable open. Windows ACL equivalence is not verified. Filesystem owner/admin remains trusted; secure_delete is not guaranteed forensic erasure (WAL, FTS, backups, snapshots). No at-rest encryption added.
memory_query and memory_get recheck project/revision/row snapshots after async evidence validation; when freshness disabled, results explicitly report unknown/non-current. Public export is opt-in, includes only approved/active public project-scope records, strips evidence and source ref, hides out-of-export supersession IDs; explicit public label is not DLP certification. Default project export remains for compatibility but excludes other-branch records; it is internal, not suitable for public sharing. Common credential/PII redaction and sensitive-query rejection remain heuristic. Query vector cache invalidation also covers in-flight inference. No cloud embedding fallback.

## Local CLI
Run from 0.1.0/CodePilot_MCP_Mac_Setup, after build. Default data directory is ~/.codepilot-mcp; do not run mutating operations against live DB without authorization.

- npm run cli -- memory health
  Read-only open, no schema creation/migration. Aggregate schema, quick_check, foreign_key_check, FTS/lexical/vector/graph consistency, permissions, runtime and flags. Pending index work is not corruption; readiness false until required indexes ready. Exit 2 when not ready. No memory content in report. Health is a structural/index check, not a semantic quality or security certification.
- npm run cli -- memory backup
  SQLite online backup API via read-only source, checks free disk space, structural integrity of source and result, writes unique owner-only destination, returns SHA-256, bytes and inspection. Does not trigger live migration. Pending/derived inconsistency is reported, not hidden. Backup contains internal data; keep local and protect.
- npm run cli -- memory recovery-stage <backup_filename> <sha256>
  Requires a standalone backup under backups, verifies checksum, creates independent checked snapshot under recovery. NEVER replaces active DB or WAL/SHM. Do not treat staged copy as current: newer records after backup are not present. Actual replacement requires separate approval, stop services, preserve current DB via checked backup, compare records, validate old binary compatibility, rehearse on copy and verify after restart. Retain newer data or explicitly accept loss. No automatic restore command.
- npm run cli -- memory repair-legacy-index <project_id>
  Dry-run, read-only, aggregate expected/indexed/orphan/missing/duplicates/content mismatch.
- npm run cli -- memory repair-legacy-index <project_id> --apply
  Explicit typed confirmation, read_write scope, atomic project-only FTS rebuild using bounded batches, integrity and postcondition checks. Does not change authoritative memories. Existing index-status/index-backfill/index-reset and semantic shadow maintenance remain available.

## Rollback
Disable optional semantic flag, lexical/context/freshness flags individually as documented, and relations=0. No schema downgrade or deletion. Freshness disabled never marks current verified facts. Old installed binary compatibility with v12 not proven; test against a disposable staged copy before downgrade. Live rollback/restore is not authorized by this spec.

## Acceptance boundaries
Read reports/06_SECURITY_ACCEPTANCE.md. Real DB backup/migration, Windows ACL and launcher validation, actual Chat/Work interactive UI, model performance and private GBP benchmark still pending. No network sandbox or OS-level DLP guarantee. Full Trust native commands can bypass application guards, as expressly accepted by owner; protect machine, grant lifecycle, and backup access.
