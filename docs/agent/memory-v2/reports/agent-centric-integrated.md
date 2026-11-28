# 07 — Integrated Benchmark & Acceptance

Run: memory-acceptance-2026-11-28T02:51:56.024Z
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
| mcp_stdio_no_model | core | pass |
| optional_semantic_mechanics | semantic | pass |
| real_semantic_candidate_recall | semantic | pass |
| agent_retrieval_contract | semantic | pass |
| real_semantic_model | semantic | blocked |

| Size | Mode | Recall@5 | MRR | nDCG@5 | Returned precision | No-answer FP | Warm P95 ms |
|---:|---|---:|---:|---:|---:|---:|---:|
| 100.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.4735 |
| 100.0000 | lexical | 1.0000 | 1.0000 | 0.9797 | 0.8725 | 0.0000 | 0.9250 |
| 100.0000 | adaptive | 1.0000 | 1.0000 | 0.9797 | 0.9489 | 0.0000 | 1.2507 |
| 100.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9797 | 0.8844 | 0.0000 | 2.5683 |
| 1000.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.6682 |
| 1000.0000 | lexical | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 1.2414 |
| 1000.0000 | adaptive | 1.0000 | 1.0000 | 0.9816 | 0.9489 | 0.0000 | 1.3488 |
| 1000.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9816 | 0.8844 | 0.0000 | 1.3512 |
| 10000.0000 | legacy | 0.7222 | 0.7778 | 0.7686 | 0.9783 | 0.0000 | 0.5565 |
| 10000.0000 | lexical | 1.0000 | 1.0000 | 0.9816 | 0.8725 | 0.0000 | 4.2347 |
| 10000.0000 | adaptive | 1.0000 | 1.0000 | 0.9816 | 0.9489 | 0.0000 | 4.1812 |
| 10000.0000 | adaptive_expanded | 1.0000 | 1.0000 | 0.9816 | 0.8844 | 0.0000 | 4.7662 |

## Remaining release gates
- Independent owner-labeled private GBP relevance and corpus coverage not authorized
- Live Gateway identity, production migration/backup and deployment not verified
- Windows ACL/launcher and Node 22 not verified
- Actual Chat/Work approval host and remote Tunnel transport not measured; local MCP stdio measured

## Limitations
- Authored relevance, not independent labels; held-out split by topic before run, no ranking tuning in this run
- Cold means connection reopen, not OS cache eviction
- Router mechanics use synthetic vectors; optional real E5 candidate recall is measured separately; independent agent final selection is not measured
- Repeated fixture timings are not production traffic
- Recovery stress covers concurrent open and one killed transaction, not exhaustive crash injection

Full per-case labels, metrics, gate details and timings are in the JSON report.
