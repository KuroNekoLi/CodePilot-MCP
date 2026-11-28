# WP07 — Integrated Benchmark Acceptance

2026-11-28 (Taipei), final run memory-acceptance-2026-11-28T01:47:54.941Z. main HEAD 022e820, dirty working tree; Apple M3 Pro arm64, Node 26.5.0, SQLite 3.53.4. Compiled memory/index/CLI fingerprint in JSON. No production DB, deployment, commit or push.

## Verdict
- Core synthetic acceptance: PASS 16/16. Full regression 81/81; no skipped tests.
- Optional semantic mechanical contract: PASS. Real offline diagnostic: FAIL quality, not timeout on final two runs; independent model acceptance remains BLOCKED. Runner exit 2 is intentional for requested optional model.
- Production release: BLOCKED pending independent private relevance labels, approved migration/backup, runtime build identity, host approval/tunnel, Windows/Node22 checks.

## Retrieval (same synthetic corpus per mode)
| Metric (1k; accuracy unchanged at 100 and 10k) | Legacy | Lexical / Adaptive | Adaptive + expansions |
|---|---:|---:|---:|
| Recall@5 | 72.22% | 100% | 100% |
| Chinese recall | 50% | 100% | 100% |
| Held-out recall | 72.22% | 100% | 100% |
| MRR | .7778 | 1 | 1 |
| nDCG@5 | .7686 | .9816 | .9816 |
| Returned precision | 97.83% | 87.25% | 81.76% |
| Exact unique Top1 | 100% | 100% | 100% |
| Negative FP | 0/15 | 0/15 | 0/15 |
| Precision@5 (fixed; attainable 24.76%) | 17.14% | 24.76% | 24.76% |

105 synthetic cases (70 tuning + 30 topic-held-out + 5 security); 90 answerable; 20 exact. Expansion added irrelevant hits without recall benefit in this corpus. Recommend selective expansion, not an unconditional extra query. All three scales have zero visibility violations, FK errors and lexical index inconsistencies. These labels are authored and relatively easy; no assertion of 100% production recall.

| Scale | Legacy P95 ms | Lexical P95 ms | Adaptive P95 ms | Expanded P95 ms | DB bytes | Build/index ms |
|---:|---:|---:|---:|---:|---:|---:|
| 100 | .212 | .749 | .770 | 1.089 | 421888 | 20.946 |
| 1000 | .163 | 1.099 | .918 | 1.381 | 1208320 | 73.771 |
| 10000 | .389 | 4.081 | 3.990 | 4.239 | 8785920 | 639.280 |

SQLite/router latency only; local MCP stdio 31/31 correct, 30 warm, P95 119.563ms, no hidden hits, explicit hybrid no-model fallback passed. Not remote latency. Context recent-five 0/10 vs task-aware 10/10, constraints/citations/next action 100%, no stale/unknown fact, max estimated 2668/4000 tokens. Evidence change detection 8/8, false verified and unrelated commit false stale 0. Graph golden paths 30/30, P95 56.438ms, no hidden/foreign/false fact/FK violations. Four concurrent opens passed, SQLITE_BUSY observed, uncommitted DDL rolled back after forced termination, quick_check ok, restart passed.

## Real model
MIT multilingual-e5-small F16 GGUF, 384 dimensions, pinned model and runner hashes; see WP02 and raw report provider metadata. Final real test ran successfully, 7 memories and 10 questions (7 answerable, 3 negatives). Lexical recall 1/7 vs hybrid 5/7 (14.29% -> 71.43%, +57.14 percentage points), MRR .7143, returned precision 5/10=50%, false positives 1/3=33.33%. Uncached first-query P95 623.530ms, cache-hit P95 .745ms. Latency passes initial target in this run; recall, MRR, precision and negative FP fail quality target. Prior timeout remains historical; no guarantee of consistent latency. Do not enable active semantic in production. Need larger independent held-out semantic corpus and calibration. No model output/private data transferred externally.

## Changes and failure history
Implemented deterministic corpus, graded metric functions, 3-scale retrieval, unified report runner, phase reuse with build hash, stdio latency benchmark and process recovery drill. Recovery found a concurrent first-time WAL open race; added bounded retry for SQLITE_BUSY/LOCKED and avoid redundant WAL mode set. Fixed recovery fixture to retain live DB handle and terminate its children. No additional schema migration. First integrated transport call interrupted; first phase run 80/81 with inherited forced flags (specific failing test not retained); separated default regression environment and reran 81/81. Earlier reports retained. Final semantic gate fails intentionally; no threshold lowered.

Reproduction and limitations: [07 operations](../07_BENCHMARK_OPERATIONS.md). Raw [final JSON](wp07-integrated-acceptance.json), [summary](wp07-integrated-acceptance.md).
