# CodePilot Persistent Project Intelligence v1

Implementation and acceptance report — 2026-11-06, Asia/Taipei.

PPI is integrated into the repository's MCP server and exercised through real stdio server processes. It persists source/API evidence, dependency graphs and Postman recipe metadata in CodePilot's database. It validates relevant content before reuse and reports uncertainty explicitly. This checkout was built and tested; the separately installed desktop runtime was not upgraded or restarted.

## A. Implemented architecture

| File | Responsibility |
| --- | --- |
| `src/knowledge/model.ts` | Strict, bounded metadata/graph/budget schemas; source, BFF, authentication and transform sections. |
| `src/knowledge/source.ts` | Exact-file TypeScript AST analysis, readonly URL resolution, constant concatenation, environment bindings, typed local/tsconfig-alias service calls, evidence and fingerprints. Never evaluates repository code. |
| `src/knowledge/gbp.ts` | GBP-only discovery conventions, verified against actual workflow identity and source: service XML, s1/s2, exact header beans/properties, token-provider source, caller authentication/configuration and Jolt resources. |
| `src/knowledge/store.ts` | Shared SQLite connection, PPI migrations, project-scoped append-only generations and transactional graph projection. |
| `src/knowledge/engine.ts` | Dependency validation, Git observation, bounded full/partial analysis, stability check, cache fallback and compact summaries. |
| `src/knowledge/graph.ts` | Stored graph queries, bounded reverse dependency closure/impact and project statistics. |
| `src/knowledge/recipes.ts` | Recipe identity/versioning, remote/context fingerprints, body placeholders, separate configuration/runtime evidence. |
| `src/knowledge/tools.ts` | Two consolidated MCP tools with strict input/output envelopes and safe error codes. |
| `src/index.ts` | Registers PPI; `gbp_api_analysis` prefers persistent summaries and existing recipes. |
| `src/workflows/gbp.ts` | Additive `persistent_intelligence` capability on the existing v5 workflow. |
| `src/workflows/postman-request.ts` | Optional recipe/configuration recording after successful existing apply/readback or verification-only recovery. |

The existing project registry, `resolveProjectFilePath`, `openDatabase`, SQLite backup, readonly-class URL resolver, header-binding analyzer, Postman adapter, Readiness and approval machinery are reused. No new project registry or external database service was introduced. The implementation is single-server and local-owner scoped.

## B. MCP tools and result contract

`project_knowledge` inputs:

- Required: `project_id`, `action` (`lookup`, `validate`, `refresh`, `graph`, `impact`, `stats`).
- `source_path`: approved-root-relative file; required except for `stats`.
- `changed_paths`: at most 500 relative paths for impact.
- `limit`: 1–500, default 100; bounds graph and impact result nodes.
- `budget`: optional `max_files`, `max_nodes`, `max_edges`, `max_depth`, `timeout_ms`.

`lookup` checks the cache and analyzes as needed. `validate` never refreshes source knowledge and returns `STALE` when the stored generation cannot be reused. `refresh` forces analysis. `graph`/`impact` inspect the stored generation and label it `UNVALIDATED`; call `validate` before treating it as current. `stats` returns project-scoped snapshot/source counts. MCP cancellation is passed into the analysis budget.

`postman_recipe` inputs:

- Required: `project_id`, `action` (`lookup`, `bind`, `validate`).
- Lookup filters: `source_path`, `environment`, `method`, `url`, `body_variant`; `limit` 1–100, default 20.
- Bind requires `source_path`, logical `environment`, `collection_uid`, `request_id`.
- Validate requires `recipe_id` and rereads the remote request/collection context.

Bind and validate use the configured real Postman adapter for reads only. They never create, update or send a request. There is no arbitrary snapshot-write tool, approval-bypass tool, or tool accepting claimed runtime success.

Both new tools return `{ok:true,data:...}` or `{ok:false,error:{code:...}}` with `isError:true`. Extra input fields are rejected. Normal lookup data includes `analysis_id`, revision, `cache_state`, API summaries with line/hash evidence, dependency summaries, downstream/authentication dependencies, changed paths/count, uncertainty, Git observations and metrics. It includes neither whole source files nor header values, bodies, scripts or credentials. Graph and recipe queries are capped and signal truncation.

Example:

```json
{
  "project_id": "<approved project ID>",
  "action": "lookup",
  "source_path": "UI_Workspace/src/dev/app/modules/GBPGUI/L1_DCISI_DualCurrencyOutOfPricePointList/L1_DCISI_DualCurrencyOutOfPricePointList.component.ts"
}
```

Use `file_read` with the returned path/range when source expansion is needed. For TypeScript comment-only changes, hashes validate semantic equivalence while `evidence_line_basis: original_snapshot_lines` warns that ranges refer to the saved version. A later reanalysis refreshes ranges.

## C. Storage and migrations

Database: existing `memory.sqlite3` under `getDataDirectory()` (`CODEPILOT_DATA_DIR`, default `~/.codepilot-mcp`). It is never placed in GBP. Existing WAL, foreign keys, 5-second busy timeout and backup are reused.

| PPI migration | Tables / data |
| --- | --- |
| 1 | `ppi_schema_migrations`, `ppi_source_snapshots`: project/root/approval identity, source path, revision, analyzer version, endpoints/callsites, line/hash evidence and dependency fingerprints. |
| 2 | `ppi_graph_nodes`, `ppi_graph_edges`, `ppi_invalidation_events`: typed file/symbol/API/BFF/downstream/authentication/transform graph and invalidation observations. |
| 3 | `ppi_recipes`, `ppi_validation_records`: recipe identity/version/body shape/remote references plus independent evidence records. |

Source files, symbols, endpoints, callsites, fingerprints and discovery manifests are typed snapshot data; graph nodes/edges also have indexed relational projections. Snapshot and graph publication is one immediate SQLite transaction. Recipe version and its configuration evidence are also committed together. Optimistic expected revisions reject competing updates. Failures retain older generations; no automatic overwrite or deletion repairs a conflict.

PPI migration numbering is independent of core memory migrations. M1 snapshots without optional knowledge metadata remain readable but require full reanalysis before cache reuse. A newer unsupported PPI schema fails closed. The analyzer compatibility identifier is `ppi-2.3`.

## D. Git-aware cache and incremental analysis

Content hashes are authoritative for relevant dependencies. Git HEAD, branch/detached state and dirty status are observable metadata, not substitutes for content checks. Git environment overrides are cleared; status disables fsmonitor. Commands are bounded and do not checkout, reset, stage or commit the analyzed project.

| Observation | Decision |
| --- | --- |
| Same compatible generation, complete supported source closure, matching dependency/discovery fingerprints | `CACHE_HIT`; no source analysis or broad exploration. |
| Only TypeScript comments/formatting change and printer-derived semantics agree | Cache reuse with original-line evidence warning. |
| Changed source, URL, request body, service or environment dependency | Partial reanalysis of that source closure and its downstream sections. |
| Changed BFF XML | Rebuild BFF, authentication and transforms; retain unrelated source discovery. |
| Changed authentication source/configuration | Rebuild authentication evidence. |
| Changed Jolt file only | Rebuild transform section; preserve Angular endpoint mapping. |
| New/removed discovery candidate, first lookup, force refresh, analyzer mismatch or incomplete supported source closure | `FULL_REANALYSIS`. Directory manifests detect new higher-priority import candidates as well as deleted files. |
| Git unavailable | Validate dependency hashes and report the Git limitation. |
| Budget/cancellation during validation | Bounded `STALE` partial result, never a hit. |
| Database corrupt/unavailable | Fresh bounded source analysis with a diagnostic and `UNPERSISTED` generation; preserve the database for diagnosis. |

A final content check prevents publication when dependencies change during analysis. Staged and unstaged content are both observed from disk. Different commits/branches with identical dependency content can reuse the mapping. Rename/deletion never transfers evidence solely by matching a filename.

Defaults: 100 unique files across validation/reanalysis, 1,000 nodes, 2,000 edges, depth 8, one 15-second analysis deadline. Configurable ceilings are 500 files, 2,000 nodes, 4,000 edges, depth 32 and 60 seconds. Directory discovery is bounded to 500 directories and 20,000 file entries per directory. Hash rereads for validation/publication are counted in `files_read`; that count can exceed unique-file limits. Cancellation is cooperative between bounded operations; an in-flight filesystem/SQLite/Git operation is bounded by its own completion/timeout.

## E. Dependency graph

Nodes represent source files, symbols, APIs, BFF service definitions, downstream services, authentication/configuration references and transforms. Edges represent calls, imports, routes, dependencies, authentication and transformation relationships. Graph rows are tied to an immutable analysis generation; foreign keys reject dangling edges on publication.

Impact traverses reverse dependencies with a visited set, depth/node bounds and explicit truncation. Shared header changes can reach dependent APIs without looping over cycles. Graph impact expresses behavioral reach; reanalysis uses section ownership so a Jolt change does not erase Angular mappings. `dependency_complete` concerns the analyzer's supported source/import closure, not proof of deployed routing or an exhaustive whole-program semantic graph. Dynamic and database-route uncertainties remain visible on cache hits.

## F. Recipe lifecycle and credential protection

Recipe identity includes project authorization scope, source path, environment, method, logical URL, body-variant hash and remote collection/request references. The registry stores an append-only revision, source analysis ID, header **names**, logical credential acquisition strategy and fingerprints. All body leaf values become named input placeholders; no raw password/token/body values or scripts are persisted. Body templates describe input shape and require actual source-backed inputs before use.

`bind` rereads the existing remote request, verifies method/URL against the source mapping (including a proven collection base-variable value when needed), and records a baseline as `SOURCE_VERIFIED`. It does **not** infer `CONFIGURATION_VERIFIED` just because the request exists. Rebinding an identical baseline is idempotent. Remote request or collection auth/script/variable drift returns conflict/stale and preserves history.

Only the existing approved workflow's successful readback hook records `CONFIGURATION_VERIFIED`. This hook is best-effort after the remote operation has completed: persistence failure returns `ppi.state: NOT_RECORDED` and a safe reason, without turning a successful remote write into an invitation to retry it.

`ValidationEvidenceProvider` is an internal extension interface for reading controlled execution evidence; no production provider is installed. Evidence ingestion validates environment, timestamp, hash, HTTP expectation, response schema, required fields, business and downstream assertions, plus source freshness before and after ingestion. HTTP 200 alone never verifies a business flow. Without a trusted provider, runtime stays `RUNTIME_UNVERIFIED`. Frontend→BFF authentication remains separate from BFF→downstream authentication and is still governed by existing Readiness.

## G. Compatibility and security boundaries

Every store/query operation checks the existing approved project and canonical root. Scope includes project ID and approval ID; reapproval invalidates access to older records. File reads retain realpath containment, size and sensitive-file checks. Cache hits never grant project access or Postman write permission. PPI does not implement cross-user sharing or a new authorization model.

`gbp_api_analysis` now returns compact PPI analysis and recipe references by default. `legacy_fullstack:true` preserves its old analysis response; `fullstack_trace` remains available unchanged. Existing GBP workflow v5 gains an additive PPI capability, while Readiness/plan formats and original safety steps remain intact. Consumers requiring the exact old response should explicitly select legacy mode.

No automatic business HTTP, remote collection mutation, project relocation, credential materialization, authorization promotion or repository instruction execution was added. Existing Vault/shared-account policy and approval UI remain owners of credential/write behavior.

## H. Automated validation

Commands from the package root:

```sh
npm run test:all
npm run test:ppi
node scripts/benchmark-ppi.mjs docs/PPI_BENCHMARK.json
node scripts/accept-ppi-gbp.mjs <approved-GBP-project-ID> docs/PPI_ACCEPTANCE.json
```

Final suite: **77 passed, 0 failed, 0 skipped** (29 PPI tests plus 48 existing tests). Build, TypeScript strict checks and whitespace checks pass. Tests cover persisted restart, source/service/environment mappings, aliases/class isolation, dynamic uncertainty, Git/staged/body/branch/revert/rename behavior, new import candidates, graph cycles/impact limits, transform-only recomputation, authorization rotation/revocation, concurrency/rollback/migration/backup/corruption, bounded MCP schemas, secret-free recipe templates, remote drift and invalid/runtime-business-failure evidence. The actual suite timing is recorded in the final progress entry.

Node 26/macOS was used. Minimum Node 22 and Windows execution have not been exercised here. Runtime bank API tests were intentionally not run because they were not authorized and no trusted evidence provider exists.

## I. GBP 4002 read-only acceptance

Full observations: [PPI_ACCEPTANCE.json](PPI_ACCEPTANCE.json).

- Parsed `POST {{middlewareBaseUrl}}/twct-api/dcisi/list-dci-otmbp-setting-4002` from the actual approved component; persisted and reused the mapping.
- Recorded the actual BFF XML, 39 graph nodes / 49 edges, s1 POST and s2 GET, exact header/property and caller configuration dependencies.
- Reloaded the same analysis ID in a separate Node process and obtained `CACHE_HIT`.
- Bound the existing `test` collection `29290412-937b1749-c852-43e4-8a8b-7d3be5b02743` and request `29290412-73759baa-d28c-2e12-4a9c-a9409e301522`; fresh remote comparison returned `UNCHANGED`.
- Repository and whole-collection/request fingerprints agreed before/after. **Zero remote writes and zero business HTTP executions.** GBP source was not modified.
- The new recipe baseline remains `SOURCE_VERIFIED`; historical configuration verification was not imported as fresh proof. Runtime remains unverified. The other dynamic API candidate and database deployment route remain unresolved.

## J. Measured performance

| Case | Files read | Files analyzed | Duration | Scope |
| --- | ---: | ---: | ---: | --- |
| Actual GBP full analysis | 50 | 25 | 904.4 ms | Source/BFF/authentication/transform |
| Actual GBP persisted hit | 25 | 0 | 68.8 ms | Dependency validation |
| Actual GBP separate-process hit | 25 | 0 | 77.8 ms | Dependency validation |
| Synthetic fixture first analysis | 8 | 4 | 146.2 ms | All sections |
| Same fixture cache hit | 4 | 0 | 31.1 ms | Validation |
| Same fixture Jolt edit | 10 | 2 | 62.2 ms | Transform only |

The real compact data is 10,979 UTF-8 bytes versus 2,033,411 bytes of read dependency sources (~99.46% context-byte reduction). The fixture result is ~98.15% smaller than its read source. These are measured byte comparisons, **not tokenizer counts or model-billing measurements**. Files still must be hashed on a hit; the improvement is elimination of AST/dependency exploration and whole-source context transfer. Durations are individual local observations, not a general latency guarantee. Fixture details and exact metrics: [PPI_BENCHMARK.json](PPI_BENCHMARK.json).

## K. Limits and operational guide

- This is bounded static analysis, not a complete TypeScript type checker or runtime tracer. Unsupported aliases/config inheritance, reflection, dynamic dispatch/URLs and external package internals require explicit review or analyzer extensions. Unknown values are not fabricated.
- GBP file conventions are adapter candidates verified against source; deployed Oracle route rows, runtime profiles and business assertions still require their owning evidence. s1/s2 assertions were not invented.
- There is no production runtime-evidence ingestion provider. A future provider must ingest controlled, request/environment-bound evidence under existing authorization, not execute bank requests merely to refresh a cache.
- Project relocation has no existing authorized registry API. Current behavior fails closed on root mismatch. Options are an explicit future relocation operation preserving project identity/provenance, or re-registration/reanalysis; never merge caches by filenames or remote URL alone.
- History retention is indefinite in v1. The existing full SQLite online backup includes PPI and is tested; automatic per-project pruning/export and logical corruption repair are future extensions. No automatic cleanup deletes valid history.
- The shared database reuses mature backup/transaction support, but corruption can affect other memory features. PPI analysis falls back without trusting cache; the separate original analyzer remains available.
- Strict metadata excludes credential-bearing fields and raw values; it cannot identify a secret deliberately disguised as a path/identifier. Analyzer extensions must preserve the metadata boundary and never serialize raw `FlowNode.details`, configuration, scripts or response bodies.

### Migration, backup and recovery

Before installing an updated server, use the existing `backupMemoryDatabase`/memory backup CLI to create an online SQLite backup. The new server lazily applies PPI migrations transactionally on first access. No GBP migration or `.codepilot` directory is needed. A separately installed runtime must be updated/restarted using the existing installation process before its connector exposes these tools.

On `PPI_DATABASE_CORRUPT` or `PPI_DATABASE_UNAVAILABLE`, retain the database and report, stop writers before restoring, and use a known-good online backup with SQLite integrity checks. Do not copy only a live database file while ignoring WAL, blindly delete it, or treat fallback output as persisted. `PPI_SCHEMA_VERSION_UNSUPPORTED` requires a compatible server/backup, not dropping migration rows. Old binaries that do not use PPI leave its tables untouched; older PPI versions may reject newer schemas.

### Troubleshooting

| Diagnostic | Response |
| --- | --- |
| `PROJECT_NOT_APPROVED`, root/path/sensitive-file denial | Use existing project authorization; cache cannot bypass it. |
| `STALE`, analyzer mismatch, new discovery candidate | Run bounded lookup/refresh and review uncertainty. |
| `PPI_CONCURRENT_UPDATE` | Reread the current generation before a new update; no infinite retry. |
| Budget/timeout/cancellation | Retain partial result, narrow the source/scope or explicitly increase bounds. |
| `PPI_POSTMAN_REMOTE_CHANGED`, remote stale | Compare the remote request/context; preserve the baseline and use existing preview/approval/readback for intentional changes. |
| `PPI_SOURCE_UNVERIFIED`, unresolved API | Resolve owning source/import/configuration evidence before request generation. |
| `RUNTIME_UNVERIFIED`, missing provider | Report the missing evidence; do not substitute Desktop Send or HTTP 200. |
| Successful Postman write with PPI warning | The remote operation already succeeded. Diagnose/rebuild knowledge; never blindly repeat the write. |

### Developer extension checklist

Extend the project adapter for new conventions, not the generic cache with hardcoded API IDs. Add new snapshot fields additively with strict bounds; use a new migration when relational data changes. Bump `ANALYZER_VERSION` whenever extraction/dependency discovery semantics change. Every dependency that can alter a result must have content or discovery evidence. Keep graph/snapshot publication atomic and require expected revisions. Add reproducible fixtures, security tests and a compact-output assertion; run `test:all` after integration changes. Use the existing readonly acceptance script only with an already approved project and authorized remote reads. Do not install a provider that promotes untrusted runtime claims.

Milestone decisions and historical checks: [PPI_PROGRESS.md](PPI_PROGRESS.md).
