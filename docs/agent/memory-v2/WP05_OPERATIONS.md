# WP05 — Knowledge Relationship Operations

## API and lifecycle
SQLite migration v12: memory_relations, memory_relation_events, composite project-scoped foreign keys, partial unique index for candidate/approved edges, adjacency indexes. No external graph database. Existing approved supersession events derive deterministic historical edges; new memory approvals that replace an old record also sync these edges in the same transaction. Direct supersedes proposals are forbidden. Endpoint deletion cascades relation rows/events; legacy memories.supersedes_id keeps its existing delete restrictions. Do not delete authoritative history to bypass these restrictions.

memory_relation_manage(action=propose, project_id, from_memory_id, to_memory_id, relation_type, source_kind, source_ref, confidence?, evidence_ids?): create candidate only, read_write project required. Evidence IDs must belong to one of the two endpoints in the same project; stored snapshots contain hashes of the existing evidence rows. Approval rechecks endpoint evidence, review snapshot and revision; no relation is promoted to verified facts just because its approval succeeds. For contradicts and related_to the endpoints are canonicalized. Candidate expires after 30 days; approve/reject/deprecate use compare-and-set and audit events.

memory_relation_manage(action=review, project_id, relation_id, review_action=approve|reject|deprecate): requires Chat/Work human approval or an active project-scoped Full Trust grant (user-approved policy, 2026-11-28); otherwise local CLI fallback. The owner can inspect the preview and type an explicit confirmation:
  npm run cli -- memory relation-approve <project_id> <relation_id>
  npm run cli -- memory relation-reject <project_id> <relation_id>
  npm run cli -- memory relation-deprecate <project_id> <relation_id>
A relation proposal is not a verified fact. Rejected, candidate, wrong-branch and cross-project edges are never returned in normal or historical graph queries.

memory_related(project_id,memory_id,types?,direction=both,depth=1,limit=20,include_historical=false,mode=related): depth 1–3, limit 1–100 edges and at most limit+1 nodes; deterministic BFS, cycle prevention, symmetric relationships queryable in both directions, endpoint visibility before SQL limits, 100 ms traversal soft budget, 40 evidence checks/500 ms verification deadline, explicit truncation. Returned paths are traversal routes, not inferred asserted edges. Historical opt-in includes lifecycle history, never current facts. Verification status is unknown, needs_review, reviewed_evidence_unchanged or historical. Even reviewed_evidence_unchanged does not prove the logical edge and usable_as_current_fact=false on every edge. Both endpoint evidence states and stored reference snapshots are checked. A concurrent graph/endpoint/evidence/revision change rejects the snapshot.

memory_related(mode=impact, project_id,memory_id,depth=3,limit=20): root must have a detected changed/invalidated evidence state to generate needs_review suggestions; follows incoming depends_on/derived_from and outgoing affects, does not auto-mutate knowledge or relation approval status. Conflicts are explicit warnings, not judgments about which fact is true.

memory_relation_suggest(project_id,memory_id,limit=10): dry-run lexical title/identifier discovery, only related_to suggestions, never auto-propose or auto-approve; requires ready lexical index, otherwise explicit degraded result. No semantic inference or Codebase Graph adapter requirement. Existing evidence references and source refs are used as provenance. Automatic repository/symbol/path/version locator mapping to Codebase Graph is not implemented; external adapter resolution is a future extension.

memory_context(include_related=true): up to two verified seeds, one hop, max four edges per seed, retains token budget; related items are discovery hints only. Does not replace relevant knowledge or exact identifier ranking. Excludes historical/needs_review edges and unverified neighbor facts; returns conflict/truncation warnings when appropriate. No automatic expansion when include_related=false.

## Examples
- B depends_on A; A evidence changed -> memory_related(A,mode=impact) suggests reviewing B, preserves B approval.
- A contradicts B -> conflict warning and source refs; human checks evidence.
- New supersedes old -> historical opt-in sees derived edge; current traversal does not return old node.

## Flags / rollback
CODEPILOT_MEMORY_RELATIONS_V2=0 disables relation tools and graph context expansion. Default in development is enabled; no production config changed. Disable flag first for rollback, retain v12 schema and data. Existing old binary compatibility and formal backup/restore rehearsal must be checked before downgrading. No destructive schema rollback without separate authorization. New relation writes require project read_write and actual review. Tests use isolated DB only.

## Reproduction
From 0.1.0/CodePilot_MCP_Mac_Setup:
  npm run build
  CODEPILOT_DATA_DIR="$(mktemp -d /tmp/codepilot-wp05.XXXXXX)" npm test
  npm run benchmark:memory:relationships
See reports/WP05_ACCEPTANCE.md and reports/wp05-relationships.json.
