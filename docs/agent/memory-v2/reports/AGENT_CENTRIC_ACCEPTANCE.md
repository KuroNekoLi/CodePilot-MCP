# Agent-centric Retrieval implementation acceptance

Run memory-acceptance-2026-11-28T02:51:56.024Z. Git 022e8203602faf9d8435a910e88b7b9db56b98ab, dirty working tree. See [integrated raw report](agent-centric-integrated.json) and [summary](agent-centric-integrated.md).

- 83/83 full regression, 16/16 Core gates PASS, optional semantic mechanics PASS, real candidate recall PASS, Agent retrieval contract PASS.
- Real E5 diagnostic candidate Recall@5 100.00%, top1 7/7, P95 666.912 ms, no unreviewed semantic facts. Negative queries may produce discovery leads; candidate returned precision 17.07%.
- Local Stdio contract: selected evidence verified, abstention empty, cross-project/noncandidate/replay/snapshot changes rejected; explicit selected context and empty context pass. Agent choices are scripted, not independent ChatGPT judgments.
- 10k adaptive Core recall 100.00%, returned precision 94.89%, P95 4.181 ms, visibility violations 0. Context task recall 100.00%, max estimated tokens 2668/4000, stale/unknown fact 0.
- Added two regression tests: 20 multilingual candidate IDs retained within 12000-byte serialized preview budget; selected context, abstention, scope, stale evidence and no unnecessary model inference. Context rechecks snapshot before returning. Build/git diff check pass.
- Semantic status BLOCKED, not FAIL, because independent agent final answer evaluation is pending. Runner exit 2 intentional. Production BLOCKED; no live Gateway/DB/flag/deployment change.
- Remaining: larger independently labeled hard-negative corpus, tokenizer-aware lengths/upstream parity, multi-chunk/scalability, real ChatGPT selection and remote Tunnel/receipt continuity, production migration and cross-platform readiness. Preview budget applies only to candidate array, not entire response.
