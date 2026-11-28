# 06 — Security & Migration Acceptance

2026-11-28, main working tree HEAD 022e820, Mac arm64, Node v26.5.0. Source package 0.1.0. No new dependency or schema migration beyond v12. No live DB write, Gateway restart, deployment, commit or push.

| Gate | Evidence |
|---|---|
| Full suite | 81/81 pass, 0 skipped, build included; final run ~71.4 seconds |
| Security-specific test groups | 4/4 pass |
| Full Trust | Helper unit test simulates active Full Trust and verifies automatic approval; optional require_human remains available |
| Review snapshot | changed candidate and wrong project rejected; read-only propose/review/index mutation rejected |
| Export | public/internal, branch, candidate and evidence isolation fixture pass |
| Freshness off | unknown / usable_as_current_fact=false, including legacy |
| Sensitive query | rejected; pre-existing common credential/PII tests pass |
| Checked backup / stage | checksum, owner-only permissions, source/result integrity, original approval preserved, newer live fixture record retained |
| FTS repair | detects missing row, preview unchanged, explicit repair and health restored |
| Migration | v8->v12 and v11->v12 fixture tests pass; injected failed DDL transaction rolled back; newer schema rejected |
| Graph / vector / project isolation | existing test suite passes, health aggregate checks added |
| Git diff check | pass |

Owner policy change during implementation: Full Trust may bypass interactive memory approval. Applied consistently to memory_manage, memory_validate refresh and relation management while maintaining scope and lifecycle checks. Original 06 blanket rule updated. Actual Full Trust UI end-to-end was not run; test exercises helper under mocked isFull and application-level scope/transition checks separately. First full run 80/81 exposed SQLite busy executing a query during legacy repair; changed iteration to bounded pages, reran entire suite 81/81.

Commands (from source package):
- npm run build
- CODEPILOT_DATA_DIR="$(mktemp -d /tmp/codepilot-06-final.XXXXXX)" npm test
- git diff --check

Limitations / release blockers:
- real production data migration, verified backup and active replacement rehearsal NOT performed; stage-only recovery fixture passed.
- Windows ACL, Windows launcher, Node 22 specific runtime, multi-process crash/lock stress, active Gateway build identity and actual Chat/Work approval host are not independently verified this round.
- health reports structural/derived checks; no production-wide consistency claim. Legacy repair is transactional and paginated, not an online resumable rebuild for very large DBs.
- Real model benchmark remains blocked by timeout. No operating system network sandbox, comprehensive DLP, guaranteed secure erase, or at-rest encryption. Full Trust operator/native command access remains outside application enforcement.
- No new real benchmark numbers claimed. WP07 integrated benchmark / private dataset assessment remains pending.

See ../06_SECURITY_OPERATIONS.md for CLI, schema compatibility and rollback.
