# 07 — Integrated Benchmark & Acceptance

Run: memory-acceptance-2026-11-28T03:05:33.092Z
Git: 022e8203602faf9d8435a910e88b7b9db56b98ab (dirty=true)
Core synthetic: not_evaluated; Semantic Extension: blocked; production: blocked

| Gate | Track | Result |
|---|---|---|
| full_regression | core | pass |

| Size | Mode | Recall@5 | MRR | nDCG@5 | Returned precision | No-answer FP | Warm P95 ms |
|---:|---|---:|---:|---:|---:|---:|---:|

## Remaining release gates
- Independent owner-labeled private GBP relevance and corpus coverage not authorized
- Live Gateway identity, production migration/backup and deployment not verified
- Windows ACL/launcher and Node 22 not verified
- Standalone Serena/GitNexus host connectivity, actual symbol/graph results and current index not verified
- Actual Chat/Work approval host and remote Tunnel transport not measured; local MCP stdio measured

## Limitations
- Authored relevance, not independent labels; held-out split by topic before run, no ranking tuning in this run
- Cold means connection reopen, not OS cache eviction
- Router mechanics use synthetic vectors; optional real E5 candidate recall is measured separately; independent agent final selection is not measured
- Repeated fixture timings are not production traffic
- Recovery stress covers concurrent open and one killed transaction, not exhaustive crash injection

Full per-case labels, metrics, gate details and timings are in the JSON report.
