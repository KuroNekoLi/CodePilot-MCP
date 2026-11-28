# Memory V2 Synthetic Benchmark

- Run: memory-v2-2026-11-27T23-44-03-426Z
- Git SHA: 022e8203602faf9d8435a910e88b7b9db56b98ab
- Mode: legacy
- Corpus: 8 synthetic memories, 12 labeled queries
- Fixture SHA-256: d22814cdb7d6ea2b84023609d4afe2b187f915d1146b2d84355aff9813d413eb
- Node / SQLite: v26.5.0 / 3.53.3

## Metrics

| Group | Queries | Answerable | Recall@5 | MRR | Unique Top1 | Returned precision | No-answer FP |
|---|---:|---:|---:|---:|---:|---:|---:|
| english | 3 | 3 | 0.6666666666666666 | 0.6666666666666666 | 0.6666666666666666 | 0.6666666666666666 | — |
| mixed | 2 | 2 | 0.5 | 0.5 | 0.5 | 1 | — |
| chinese | 3 | 3 | 0.3333333333333333 | 0.3333333333333333 | 0.3333333333333333 | 1 | — |
| symbol | 3 | 3 | 1 | 1 | 1 | 1 | — |
| no_answer | 1 | 0 | — | — | — | — | 0 |
| Overall | 12 | 11 | 0.6363636363636364 | 0.6363636363636364 | 0.6363636363636364 | 0.875 | 0 |

## Cases

| Query | Group | Relevant IDs | Retrieved IDs | Hit |
|---|---|---|---|---|
| q-en-keyword | english | m-auth-matrix | m-auth-matrix, m-auth-change | true |
| q-en-natural | english | m-auth-matrix | none | false |
| q-change-impact | english | m-auth-change | m-auth-change | true |
| q-mixed | mixed | m-auth-matrix | none | false |
| q-user-bpm | mixed | m-user-bpm | m-user-bpm | true |
| q-cn-process | chinese | m-user-bpm | none | false |
| q-exact-symbol | symbol | m-claim-next | m-claim-next | true |
| q-exact-kb | symbol | m-kb40 | m-kb40 | true |
| q-cn-matrix | chinese | m-cn-matrix | m-cn-matrix | true |
| q-cn-two-char | chinese | m-cn-matrix | none | false |
| q-route | symbol | m-route | m-route | true |
| q-no-answer | no_answer | none | none | false |

## Latency and limits

- Cold first-query: 0.31483300000000014 ms; warm p50/p95 over 11 samples: 0.025583999999994944/0.0783750000000012 ms.
- Cross-project leakage count: 0.
- Synthetic 12-query fixture is a diagnostic baseline, not a release-quality human relevance set.
- Legacy API authorization and approved-project plumbing are covered by the existing MCP tests; this isolated harness evaluates FTS retrieval only.
- The installed Gateway build identity and private GBP corpus were not inspected or modified.
