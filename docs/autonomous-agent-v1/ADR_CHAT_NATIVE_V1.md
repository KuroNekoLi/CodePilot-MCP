# ADR · Chat-native execution on ordinary MCP calls

Decision date 2026-12-17. Base 394f389. Candidate only.

Use the existing project-scoped SQLite tasks, plan, packet, dependencies, path locks and evidence. Add one continuation per plan, one outstanding decision at most, with a revision for compare-and-swap. Keep the existing permission gates for every effect. The model uses normal tools and must never execute instructions embedded in CI output. A submitted decision conveys no permission. The Coordinator remains the owner of scheduled work, Worker capacity, grants and publication. No second scheduler, model provider or task database.

| Surface | Evidence and decision |
| --- | --- |
| Discovery | Engineering memory on the original checkout supplied historical CI context only. GitNexus indexed 8155a93, keyword search degraded by missing FTS. Verify paths in source on the target branch. |
| Scheduler and Worker | src/coordinator/dynamic-scheduler.ts, worker-pool.ts and PHASE_03_1_AUTONOMOUS_RUNTIME.md constrain capacity and autonomous execution. Synthetic provider tests cannot establish ChatGPT inference. |
| Client protocol | SDK server/client 2.4.0, OpenAI MCP extensions ^0.2.1. Discover capabilities on the request. On 2026-07-28 input_required returns keyed inputRequests. Retry the original request with matched inputResponses and opaque requestState. Validate correlation and expiry before any effect. Older clients may use the SDK shim only for negotiated features. |
| Form, sampling and tasks | Elicitation collects user input. Sampling is deprecated and needs a separate capability. Tasks extension requires negotiation. Neither SDK installation nor an accepted form proves model output. PR #57 at efdc01c is an independent probe. No mandatory dependency on it. |
| Chat | Use task_plan_create once, retain the task ID, reuse packet review, claim, finish and task_plan_resume. Bounded waits are for actual work. Stop on a terminal result, lack of progress budget or missing authority. A later client can read the same checkpoint. |
| Recovery | Scheduled tasks may support selected GitHub PR events in Work. No verified ordinary ChatGPT Actions-completion trigger, access to the custom connector in a scheduled run or external mechanism to wake a closed chat. Do not silently create a schedule. Preserve the task ID and resume explicitly if unavailable. |
| CI Automation & Continuity | `watch` supports omitting `workflows` (`auto: true`), auto-detecting workflow files for the SHA/event with a 120s settle window and 600s no-run timeout (`AGENT_CI_NO_RUN`). Non-success list entries refresh via `/actions/runs/{id}` so reruns/attempts do not stall on stale list cache. Without host token, HTTP 403/429 and log 401/403/404 fall back to `gh api` (disabled via `CODEPILOT_ACTIONS_GH_FALLBACK=0`). An unref'd 60s `sweep` interval drains due watches across processes, and `view()` returns deterministic `instruction` guidance per `next` state. |

Sources checked on 2026-12-17

- [MCP sampling](https://modelcontextprotocol.io/specification/2026-07-28/client/sampling)
- [MRTR and legacy transport](https://ts.sdk.modelcontextprotocol.io/v2/servers/input-required)
- [Tasks extension](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)
- [ChatGPT Scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)
- [GitHub integration](https://help.openai.com/en/articles/11145903-connecting-github-to-chatgpt)
- [GitHub Actions runs](https://docs.github.com/en/rest/actions/workflow-runs)
