# Persistent Project Intelligence v1 — milestone handoff

Updated: 2026-11-06 (Asia/Taipei). Current status: PPI v1 implementation, final documentation and scoped acceptance completed. Historical M1–M6 notes below are retained for traceability.

## Status and scope

The PPI v1 implementation is integrated into the repository MCP server: source index, persistent dependency graph, content/Git validation, section-scoped reanalysis, source-bound Postman recipe registry, configuration/runtime evidence separation and strict MCP tools. GBP 4002 real read-only acceptance and cross-process cache reload passed. The final implementation/operations report is `docs/PPI_IMPLEMENTATION_REPORT.md`; measurements are `docs/PPI_ACCEPTANCE.json` and `docs/PPI_BENCHMARK.json`.

Final `npm run test:all` completed after transport cancellation wiring: build passed, 77 tests passed / 0 failed / 0 skipped, 34.94 seconds of test runtime. This includes 29 PPI tests and 48 existing regression tests. At acceptance, no source edits in GBP, Postman remote writes, business HTTP execution, commits, installed-runtime upgrade or service restart had occurred. Runtime validation, deployed database routing and the additional dynamic API remain explicitly unverified.

Read the report and the latest progress entries before reopening historical milestone notes; earlier statements such as "not integrated" describe M1 only, not the current implementation.

## Confirmed repository architecture

Paths below are relative to `0.1.0/CodePilot_MCP_Mac_Setup/`.

| Concern | Owning files and observed behavior | Reuse / consequence |
| --- | --- | --- |
| Runtime/build | `package.json`, `tsconfig.json` | TypeScript strict ESM, Node >=22, better-sqlite3 13.0.3, Zod, node:test; no dependency installation needed. Local validation used Node 26.5.0. |
| MCP registration | `src/index.ts:createServer` | Registers `gbp_api_analysis`, `get_project_workflow`, `fullstack_trace`, `gbp_postman_readiness`, `postman_request_workflow`, `postman_request_verify`, `postman_lookup`, `postman_write`. Extend these after validation exists; avoid duplicate analysis tools. |
| Project authorization | `src/workspace/registry.ts` | `getApprovedProject` checks registry membership and canonical root. IDs are UUID-based; `approval_id` rotates on reapproval. `resolveProjectFilePath` enforces realpath containment, file size and sensitive filename restrictions. |
| Storage | `src/storage.ts`, `src/memory/tasks.ts:openDatabase` | `CODEPILOT_DATA_DIR` defaults to `~/.codepilot-mcp`; existing `memory.sqlite3`, WAL, foreign keys, 5-second busy timeout. Core schema migrations currently 1–6. Existing task/memory/graph-index tables are not a persistent source-to-API index. |
| Backup/health | `src/memory/decisions.ts:backupMemoryDatabase`, `src/health.ts` | Existing SQLite online backup and integrity probe; PPI shares backup coverage. |
| GBP workflow | `src/workflows/gbp.ts` | v5, identity proven using remote repository path and required markers; persisted target bindings. Keep current authentication boundaries and workflow steps. |
| Static analysis | `src/api/fullstack-analyzer.ts:traceFullStack`, `src/api/typescript-class-url.ts` | Existing Angular/route/Java/JOLT/SQL nodes, edges, hashes and line evidence. Explicit unresolved values and static-only results. Bounded file/node expansion, but not a persistent index or a complete dependency graph. Some relations are lexical candidates. Never equate returned edges with completeness. |
| Git | `src/git/workflow.ts`, `src/git/inspect.ts`, `src/workspace/source-identity.ts` | Scoped read-only Git commands, index hash, diff/status/history; whole-project identity hashes broad changes. PPI needs dependency-scoped validation; whole-project head/dirty state alone is insufficient. |
| Readiness | `src/workflows/readiness.ts` | Persists readiness records, source evidence, configuration bindings and hashes. Validates source and remote context before building/materializing a request. Not a reusable recipe registry. |
| Postman lifecycle | `src/workflows/postman-request.ts`, `src/postman-approvals.ts`, `src/index.ts` | Preview, deduplication, approval, field-conflict checks, apply, readback. Verification-only recovery never retries a write. Result explicitly separates configuration verification from runtime authentication. |
| Postman access | `src/adapters/postman.ts` | Read allowlist, raw internal reads, sanitized public output, writes behind existing gates. No controlled runtime-result ingestion interface found. Desktop Send is not trusted runtime evidence. |
| Redaction/logging | `src/memory/tasks.ts:scrub`, `sanitizePostmanData`, `src/index.ts:recordSafely` | Reuse existing sanitization and bounded activity recording, but do not persist arbitrary raw analyzer details: configuration/code may contain credentials. |

Audit routing used the configured standalone GitNexus query first, then standalone Serena symbol/reference verification for `getApprovedProject`, `traceFullStack`, and `openDatabase`. No CodePilot intelligence adapter substituted for these tools.

## Implemented decisions

1. Reuse `openDatabase` and the existing server data directory. PPI adds `ppi_schema_migrations` and `ppi_source_snapshots`; it never writes metadata into the analyzed repository. Core migration numbering remains unchanged.
2. Migrations are transactional and versioned independently. Unknown newer PPI schemas fail closed. WAL/busy timeout are inherited. Reads and writes close their database handle.
3. Every public store operation rechecks project approval. Queries are scoped by project ID, canonical root, approval ID and source path. Reapproval makes old records inaccessible through the store; it does not delete history. This is single-server/local-owner isolation, not multi-user authorization.
4. Snapshot revisions are append-only. `expectedRevision` and an immediate SQLite transaction prevent lost updates. A failed insert or analysis does not erase the last record.
5. Strict metadata input includes source path, analyzer version, dependency completeness, bounded endpoint summaries, evidence hashes and line ranges. Endpoints contain a method, logical base-variable name, route template or explicit dynamic uncertainty. No body, header value, script or arbitrary raw source fields are accepted. Evidence must agree with the dependency hash set.
6. This boundary deliberately does not verify source existence, parse code, or establish freshness. Its callers will be trusted analyzers, not arbitrary MCP input. Stored results always return `validation_state: UNKNOWN` and `cache_state: UNVALIDATED`. No `SOURCE_VERIFIED`, `CONFIGURATION_VERIFIED` or `RUNTIME_VERIFIED` promotion occurs here.
7. Snapshot lookup returns at most one version; input caps are 100 endpoints, 32 evidence references per endpoint and 500 dependencies. Evidence expansion/query pagination belong to later milestones.
8. Database errors return bounded codes without SQLite messages or payloads: `PPI_DATABASE_UNAVAILABLE`, `PPI_DATABASE_CORRUPT`, `PPI_CONCURRENT_UPDATE`, `PPI_SCHEMA_VERSION_UNSUPPORTED`. Invalid inputs/evidence use `PPI_SNAPSHOT_INVALID`, `PPI_PATH_INVALID`, `PPI_SOURCE_EVIDENCE_REQUIRED`, `PPI_EVIDENCE_CONFLICT`. Existing project authorization errors propagate.

## Modified files

- `src/knowledge/store.ts`: strict schemas, migration v1, append-only save and scoped reload.
- `src/knowledge/store.test.ts`: isolated fixtures and cross-process persistence/security/transaction/backup tests.
- `package.json`: `test:ppi`; default `test` includes PPI tests.
- `docs/PPI_PROGRESS.md`: this durable handoff.

Pre-existing untracked root `AGENTS.md` is user-owned and was not edited. No commit, deployment or running-server restart was performed.

## Acceptance and test evidence

- `npm run build`: passed.
- `npm run test:ppi`: build passed; **8 passed, 0 failed, 0 skipped**, 0.36 seconds test duration.
- Regression command: `node --test --test-concurrency=1 dist/index.test.js dist/workspace/registry.test.js dist/api/fullstack-analyzer.test.js dist/adapters/java-dependencies.test.js dist/git/git.test.js dist/workflows/gbp.test.js dist/workflows/boa-session.test.js dist/workflows/readiness.test.js dist/workflows/empty-collection.test.js dist/api/typescript-class-url.test.js dist/workflows/request-verification.test.js` — **38 passed, 0 failed, 0 skipped**, 30.58 seconds.
- M1 acceptance: separate Node process reloads the same stored snapshot; stale authorization cannot reuse it; competing revisions conflict; invalid input never replaces history; malformed payload and corrupt database fail closed; existing SQLite backup includes PPI records. Tests use temporary directories and fixtures. No business HTTP calls or remote Postman access were made.
- GBP source and live Postman collection were not read or written during M1. Real GBP 4002 extraction, remote readback, persistence/cache comparison and repository-state acceptance remain pending. No context-reduction or cache-performance measurement is claimed.

## Unresolved choices and limitations

- **Project move identity:** registry has a stable ID but no verified relocation API. Current store conservatively requires the original canonical root and approval. Options: add explicit authorized relocation that preserves project ID with renewed provenance (preferred), or require re-registration/reanalysis. Never match projects solely by filename or Git remote.
- **Shared database recovery:** reuse gives existing backup coverage, but corruption of shared `memory.sqlite3` can affect other memory tools. Later workflow integration must catch PPI failures and continue the existing analyzer without trusting cached data. Alternative: separate PPI DB with explicit lifecycle/backup support if stronger fault isolation is needed. No corruption repair or silent deletion implemented.
- **Semantic validity:** comment-only changes must eventually be assessed by language-aware fingerprints; M1 stores only content hashes. Changes in branch/head alone must not force source invalidation when dependencies match. Missing/new dependencies and incomplete discovery require conservative reanalysis.
- **Secret protection:** strict metadata rejects credential-bearing fields/URLs; it is not a detector for a secret disguised as an identifier or route segment. Future analyzers must derive templates and sanitize any expanded source evidence before persistence. Never serialize `FlowNode.details` wholesale.
- **Analyzer completeness/budget:** existing fullstack analysis lacks a complete typed dependency closure and a general cancellation/timeout contract. Do not mark it complete automatically. Service wrappers/environment/dynamic URLs need reproducible fixtures.
- **Runtime validation:** no trusted ingestion adapter found. Add a provenance-bearing evidence interface; until then recipes must expose `RUNTIME_UNVERIFIED`, irrespective of HTTP 200 or Postman configuration success.
- **Retention/export:** history is retained indefinitely in M1; existing full DB backup is tested, but per-project safe export, retention, logical recovery and secure cleanup are pending.
- **Platform coverage:** tested locally on macOS/Node 26; minimum Node 22 and Windows execution have not been tested in this milestone.

## Next milestone (M2): persistent source-to-API vertical slice

Read this handoff, `src/knowledge/store.ts`, the analyzer and registry owners. Finish the Phase 2 contracts before extending them: typed dependency roles, discovery completeness, analyzer versions, per-file fingerprint/validation result, bounded metrics and error fallback. Connect an exact-source-path analyzer to append snapshots and reload them through an existing approved-project MCP analysis tool. Use `resolveProjectFilePath` for source reads. The stored metadata is untrusted evidence until that analyzer and validator establish validity.

Add fixtures for single/multiple/shared calls, environment and service wrappers, dynamic unresolved URLs, changed source and reloading after restart. Do not skip Readiness or expose arbitrary snapshot-write tools. Then implement graph persistence (Phase 4), dependency-scoped Git validation (Phase 5), recipe lifecycle (Phase 6), existing workflow integration (Phase 7), real read-only acceptance/performance (Phase 8), and final documentation (Phase 9), closing one milestone at a time.

## M2 — source index (completed)

Implemented `model.ts`, `source.ts`, `source.test.ts`, and additive optional `knowledge` payload in `store.ts`. Source analysis follows exact HttpClient calls and bounded local typed service imports/method arguments; environment properties are represented by logical variables, never concrete values. Unsupported aliases/dynamic methods remain unresolved; no repository expression is executed. Source snapshots reload through the existing transactional store. Limits and cancellation return explicit partial results. Validation: build and 13 store/source tests passed (0 failed/skipped). MCP routing is deferred to M5 integration. Next: persistent typed dependency graph and GBP enrichment, then Git/content validation.

## M3 — graph and dependency-scoped validation (completed fixture acceptance)

Added relational graph projection and invalidation events (PPI migration v2), `graph.ts` bounded reverse impact, `gbp.ts` project-specific enrichment, and `engine.ts` cache/reanalysis coordinator. Snapshots plus graph rows publish atomically. Dependency content hashes detect staged/unstaged changes, while branch/HEAD changes with identical content do not invalidate. TypeScript comment-only edits retain source evidence tied explicitly to original snapshot line ranges. Unknown/incomplete source closure cannot hit cache. Git unavailability falls back to dependency hashes with an explicit reason. Source changes rebuild its closure; BFF changes rebuild BFF/auth/transforms; transform-only edits preserve source mappings. Database failures leave the prior record and allow fresh analysis without persistence.

Build and 18 store/source/engine tests passed, 0 failed/skipped. Fixture acceptance includes branch changes, staged request body edits, revert, rename/deletion, Git unavailable, graph cycles and shared-header reverse impact. Real GBP enrichment and transform-only partial recomputation still require end-to-end acceptance before marking them accepted. Next: recipe registry and workflow integration, then full security/regression/live read-only acceptance.

## M4 — recipe registry (completed)

PPI migration v3 adds append-only recipes and validation records. `recipes.ts` binds a source-matched remote baseline without claiming configuration/runtime success, records body shape with input placeholders (all original values removed), method/environment/body-variant identity, header names and remote/context fingerprints. Duplicate binding returns the existing recipe. Drift preserves the baseline and reports stale/conflict. Only the internal hook after existing verified readback can promote configuration; no MCP tool accepts claimed runtime success. A `ValidationEvidenceProvider` interface exists with no production provider; HTTP status alone is insufficient and missing evidence remains `RUNTIME_UNVERIFIED`. Four recipe fixture tests passed as part of the 72-test full regression checkpoint.

## M5 — existing workflow/MCP integration (completed)

Added `project_knowledge` and `postman_recipe` with strict schemas, consistent output envelopes, bounded queries and authorization. `gbp_api_analysis` now prefers compact persistent knowledge and recipes; `legacy_fullstack:true` preserves the prior analysis response, and `fullstack_trace` remains available unchanged. GBP workflow v5 gains an additive `persistent_intelligence` capability; existing steps and persisted readiness/plan formats remain compatible. Verified apply/recovery append configuration evidence best-effort; cache failure is returned as a PPI warning and can never turn an already completed remote write into a reason to repeat it. No readiness, approval, conflict or readback gate is skipped.

A real MCP stdio test restarts the server, validates strict input/output schemas and project authorization, and reloads the same generation. Full regression checkpoint: 72 passed, 0 failed/skipped. Subsequent hardening adds class/import alias isolation and explicit stale partial results on validation cancellation; final counts are recorded in the implementation report.

## M6 — live read-only acceptance (passed; final analyzer version recheck passed)

`scripts/accept-ppi-gbp.mjs` inspected the registered GBP project and the specified existing `test` collection/request through CodePilot's real Postman adapter. It did not create, update or send any request. The script compared repository and remote fingerprints before/after and verified a separate-process reload. Initial report: 25 source/dependency files analyzed, cache hit analyzes 0; first 708.7 ms, second 73.6 ms, separate-process hit 91.8 ms; 39 graph nodes/49 edges. Compact result 10,979 bytes vs 2,033,411 source bytes (~99.46% context-byte reduction, not measured tokenizer savings). Source mapping, s1 POST, s2 GET, exact authentication property names and existing request binding passed. Runtime is unverified. Recipe baseline is SOURCE_VERIFIED with remote UNCHANGED; historical CONFIGURATION_VERIFIED is not imported as a fresh claim. `docs/PPI_ACCEPTANCE.json` contains the actual observations.


## M7 — final hardening and documentation

Analyzer version `ppi-2.3` tracks discovery directories for imports (including newly added candidates that shadow an index module), shares the unique-file budget and overall analysis deadline across validation/reanalysis, and preserves explicit stale results on cancellation. Graph output bounds now cover seed nodes and reverse impact. Runtime evidence is strictly validated against field types, environment/time and source freshness before/after ingestion. Configuration recipe/evidence publication is one transaction. Real MCP cancellation is wired through `context.mcpReq.signal`.

Added `scripts/benchmark-ppi.mjs` and the measured reproducible full/hit/transform-only report. Final live read-only acceptance passed: first 904.4 ms / 25 files analyzed; hit 68.8 ms / 0 files analyzed; separate-process hit 77.8 ms. 39 nodes, 49 edges, exact s1 POST/s2 GET, existing remote request baseline and unchanged repository/remote fingerprints were verified. No runtime success is claimed. See the implementation report for module/schema/tool contracts, security boundaries, migration/backup/retention, troubleshooting and extension guidance.


Final closure: `npm run test:all` passed on the final source (77/77, no skips, 34.94 s). `git diff --check`, new-file whitespace, script syntax and JSON report checks passed. The final analyzer acceptance and benchmark are recorded in their JSON files and summarized in the implementation report. No background task remains. Installed-runtime rollout, production runtime evidence, broader static-language support and future relocation/retention extensions are outside this completed checkout acceptance and remain documented limitations. At the acceptance handoff, no commit or deployment had been performed; subsequent commits are recorded in Git history.
