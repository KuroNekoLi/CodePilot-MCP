# 07 — Integrated Benchmark & Acceptance

Run: memory-acceptance-2026-11-28T01:43:51.165Z
Git: 022e8203602faf9d8435a910e88b7b9db56b98ab (dirty=true)
Core synthetic: pass; Semantic Extension: blocked; production: blocked

| Gate | Track | Result |
|---|---|---|
| full_regression | core | pass |
| scope_and_index_100 | core | pass |
| lexical_quality_100 | core | pass |
| adaptive_core_100 | core | pass |
| scope_and_index_1000 | core | pass |
| lexical_quality_1000 | core | pass |
| adaptive_core_1000 | core | pass |
| scope_and_index_10000 | core | pass |
| lexical_quality_10000 | core | pass |
| adaptive_core_10000 | core | pass |
| router_mechanics | core | pass |
| evidence_freshness | core | pass |
| context_budget_fidelity | core | pass |
| graph_paths | core | pass |
| crash_recovery | core | pass |
| optional_semantic_mechanics | semantic | pass |
| real_semantic_model | semantic | blocked |

| Size | Mode | Recall@5 | MRR | nDCG@5 | Returned precision | No-answer FP | Warm P95 ms |
|---:|---|---:|---:|---:|---:|---:|---:|
| 100.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.1160 |
| 100.0000 | lexical | 1.0000 | 1.0000 | 0.9797 | 0.8725 | 0.0000 | 0.5495 |
| 100.0000 | adaptive | 1.0000 | 1.0000 | 0.9797 | 0.8725 | 0.0000 | 0.5507 |
| 100.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9797 | 0.8176 | 0.0000 | 0.9938 |
| 1000.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.1367 |
| 1000.0000 | lexical | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 0.9197 |
| 1000.0000 | adaptive | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 0.8742 |
| 1000.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9816 | 0.8176 | 0.0000 | 1.0853 |
| 10000.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.1505 |
| 10000.0000 | lexical | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 3.5542 |
| 10000.0000 | adaptive | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 3.8680 |
| 10000.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9816 | 0.8176 | 0.0000 | 4.8109 |

## Remaining release gates
- Independent owner-labeled private GBP relevance and corpus coverage not authorized
- Live Gateway identity, production migration/backup and deployment not verified
- Windows ACL/launcher and Node 22 not verified
- Actual Chat/Work approval host and transport end-to-end not measured

## Limitations
- Authored relevance, not independent labels; held-out split by topic before run, no ranking tuning in this run
- Cold means connection reopen, not OS cache eviction
- Router benchmark uses synthetic vectors only; no real semantic quality claim
- Repeated fixture timings are not production traffic
- Recovery stress covers concurrent open and one killed transaction, not exhaustive crash injection

Full per-case labels, metrics, gate details and timings are in the JSON report.
