# WP05 — Knowledge Relationship Acceptance

2026-11-28, formal CodePilot-MCP repository working tree. SQLite v12; no real database mutation/deployment. Existing uncommitted WP01–WP04 and WP02.1 work retained.

| Check | Result |
|---|---|
| TypeScript build | PASS |
| Full isolated npm test | 77/77 PASS |
| WP05 groups | 4/4 PASS |
| git diff --check | PASS |
| Synthetic graph size | 1002 memories / 1003 relations |
| Golden traversal | 30/30 |
| Graph P95 | 65.966 ms |
| Cross-project / hidden hits | 0 / 0 |
| Unverified nodes presented as current fact | 0 |
| Foreign key violations | 0 |
| Limit truncation | PASS |

Tests cover cross-project candidate/review/read, invalid reference/self edge, symmetric uniqueness, concurrent review CAS, candidate/rejected exclusion, wrong branch, historical supersession, idempotency, v11 -> v12 backfill using original approval event, v8 regression, cyclic paths, bounded graph, file evidence change impact suggestions without lifecycle mutation, conflict detection, cascade deletion, context token budget, MCP stdio proposal/query and scoped not-found contract.

[Raw benchmark JSON](wp05-relationships.json). Benchmark uses synthetic graph fixture, 30 repeated depth-3 queries with limit 20, not production traffic. Evidence check impact fixture is separate; latency does not measure worst-case large file validation or remote adapters.

Limitations: actual Chat/Work human approval UI was not exercised; requestChatApproval deliberately omits project_id to avoid Full Trust shortcut. Local CLI fallback implemented; human approval integration should be tested before release. Existing relation audit rows cascade with endpoint deletion, consistent with legacy memory events. Independent relation-specific proof/automatic external Codebase Graph symbol resolution not implemented; relation evidence references existing endpoint evidence and never claims graph edges as verified facts. Dry-run suggestions are lexical; no true-model semantic suggestions. Production GBP dataset, Gateway build identity, schema migration backup/restore, codebase adapter resolution and end-to-end release still pending. WP02 real semantic model benchmark remains blocked by timeout; adaptive no-model path is unaffected.

Reproduction: npm run build; CODEPILOT_DATA_DIR="$(mktemp -d /tmp/codepilot-wp05.XXXXXX)" npm test; npm run benchmark:memory:relationships; git diff --check. See [WP05 operations](../WP05_OPERATIONS.md).
