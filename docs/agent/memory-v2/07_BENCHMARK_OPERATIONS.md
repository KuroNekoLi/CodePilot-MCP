# 07 — Benchmark & Acceptance Operations

## Scope
Integrated local evaluation framework for the Memory V2 Core (model-free default) and optional Semantic Extension. It does not authorize production data access, migration, deployment, or external transmission. The runner uses isolated temporary data directories; no live Gateway is started. No private corpus support is enabled by default.

## Run from the source package
From `0.1.0/CodePilot_MCP_Mac_Setup`:
```sh
npm run benchmark:memory:acceptance -- --output ../../docs/agent/memory-v2/reports/<unique-prefix>
```
Build and npm test are included. For a transport with a short execution timeout, split the run:
```sh
npm run benchmark:memory:acceptance -- --tests-only --output ../../docs/agent/memory-v2/reports/<unique-test-prefix>
npm run benchmark:memory:acceptance -- --test-report ../../docs/agent/memory-v2/reports/<unique-test-prefix>.json --output ../../docs/agent/memory-v2/reports/<unique-prefix>
```
The test phase checks the regular regression contract without forcing Memory feature flags, while benchmark children explicitly enable the Core flags. The second invocation checks Git HEAD and compiled memory/index/CLI SHA-256 against the test report. A local report is not a signed attestation: use trusted local outputs, rebuild after source edits, and rerun tests if other compiled dependencies or configuration change. Use a fresh prefix, because outputs are exclusive-create. Output parent must exist and must not be under CodePilot's data directories. Use --seed uint32 to reproduce synthetic distractors.

Optional real model (operator-owned, approved manifest):
```sh
CODEPILOT_MEMORY_EMBEDDING_MANIFEST=/absolute/path/to/manifest.json npm run benchmark:memory:acceptance -- --test-report ../../docs/agent/memory-v2/reports/<unique-test-prefix>.json --real-model --output ../../docs/agent/memory-v2/reports/<unique-real-prefix>
```
The model is not needed for Core, and does not enable live semantic mode. Exit code 0: Core gates pass, optional real model not requested; 1: Core/test failure; 2: optional semantic diagnostic or independent acceptance blocked/failed (Core may still pass). Read the JSON track-specific statuses; production status always remains blocked in this synthetic-only runner.

## Evaluation
- 10 fictional topics; 100 retrieval questions grouped 70 tuning / 30 held-out by topic; 5 additional security sentinels. 90 answerable and 15 negative, 20 exact unique identifiers. Synthetic relevance grades 0–3, explicit labels. No ranking tuning during this run. Topic held-out is not independent human-labeled private data.
- 100 / 1000 / 10000 memories, fixed seed, deterministic distractors, two project scopes; compare legacy / lexical / adaptive / adaptive_expanded on identical corpus. Agent expansions are authored fixture inputs, not actual LLM outputs. Report recall, precision@5, attainable precision, returned precision, MRR, nDCG, exact accuracy, false positive and false negative, per category and split, misses and all IDs. 105 cold connection-reopen and 210 warm samples per mode/scale. Cold does not mean OS cache eviction.
- Evidence, context, graph and synthetic semantic/mechanical contract run current compiled code; graph path testing is a separate fixture, not part of retrieval 100. Core includes local MCP stdio request latency (31 calls, 30 warm samples), not remote Tunnel or ChatGPT latency.
- Recovery test opens a new isolated DB concurrently from four processes, observes SQLITE_BUSY with held write lock, kills the fixture process during uncommitted DDL and checks rollback, integrity, FK and restart. This is a limited recovery drill, not exhaustive crash injection.
- Real semantic diagnostic is a separate, small 7-memory/10-query difficult paraphrase fixture. First-per-query includes uncached inference; cache-warm does not. Real diagnostic quality gates use 90% recall, MRR .8, returned precision .75, negative FP <=.1, recall improvement and uncached P95 <=1500ms. Independent held-out labels still required even if diagnostic passes. Do not compare recall between the two different corpora as if they were the same question set.
- The original WP-specific scripts and reports remain available; the integrated JSON contains full raw results and gate decisions.

## Reports
Latest authoritative run: [wp07-integrated-acceptance.md](reports/wp07-integrated-acceptance.md), [JSON](reports/wp07-integrated-acceptance.json); [interpretation](reports/WP07_ACCEPTANCE.md). Earlier runs retained as development history, not final verdict. No schema migration added; v12 remains current. Model-free production candidate still requires separately authorized release readiness checks.

## Agent-centric runner update
Latest [integrated run](reports/agent-centric-integrated.json). --real-model now runs memory-strategy-benchmark and memory-strategy-mcp, with candidate recall/latency and contract gates; candidate precision and negative-list rate are diagnostic. Fixed .8 benchmark remains available separately as historical baseline. Independent agent quality stays blocked; exit 2. See [09](09_AGENT_CENTRIC_RETRIEVAL.md).
