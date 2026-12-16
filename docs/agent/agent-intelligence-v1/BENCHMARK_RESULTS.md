# CodePilot Agent Intelligence V1 — Offline Benchmark Results

Generated: `2026-12-16T06:23:00.794Z`
Mode: `offline_routing_and_protocol_proxy` (deterministic routing + fake code intelligence / project registry deps; live client metrics marked unavailable)
Golden Prompts: 36 total (23 dev / 13 holdout) across 16 categories (15 handoff scenarios + specialized workflows).

## Offline A/B Summary

| Metric | Arm A (Baseline All) | Arm B (Dev) | Arm B (Holdout) | Arm B (All) |
|---|---|---|---|---|
| Skill Activation Accuracy | 38.9% | 100% | 100% | 100% |
| False Activation (count) | 0 | 0 | 0 | 0 |
| Profile Accuracy | 19.4% | 100% | 100% | 100% |
| Tool Selection Accuracy | 80.6% | 100% | 100% | 100% |
| Workflow Precedence | 100% | 100% | 100% | 100% |
| Degradation Correctness | 83.3% | 100% | 100% | 100% |
| Avg Planned Tools (proxy) | 2 | 5.8 | 5.2 | 5.6 |
| Avg Context Bytes (proxy) | not measured (baseline has no prepare payload; code_intelligence_plan response size not captured) | 10468.2 | 9024.7 | 9946.9 |
| Avg Estimated Tokens (proxy, bytes/4, estimated) | not measured (baseline has no prepare payload) | 2617.1 | 2256.2 | 2486.7 |

## Live Client Metrics (Not Simulated)

| Metric | Status |
|---|---|
| Task Success Rate | unavailable — requires live client run (see SOP) |
| First-pass Success | unavailable — requires live client run (see SOP) |
| Regression Rate | unavailable — requires live client run (see SOP) |
| Time to Completion | unavailable — requires live client run (see SOP) |
| Human Intervention | unavailable — requires live client run (see SOP) |
| Real Token Usage | unavailable — requires live client run (see SOP) |

## Method & Limitations

- The golden prompt set (dev + holdout) was authored by the development agent in this session before rule tuning.
- Two general regex fixes during implementation were driven by dev entries (`serena-02` excluding "錯誤處理"/"error handling" from bug signals; `wf-02` allowing words between YouTube and download keywords).
- Deterministic routing results verify the routing contract and progressive-disclosure budget, not improved LLM reasoning quality on live tasks.
- Arm A is an offline proxy of CodePilot's pre-existing server instruction surface and does not include live `code_intelligence_plan` response sizes.
