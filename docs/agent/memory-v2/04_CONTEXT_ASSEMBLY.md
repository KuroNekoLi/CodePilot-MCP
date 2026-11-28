# WP04 — Task-aware Context Assembly (P0)

## Current limitation
src/index.ts task_begin/task_resume 呼叫 listApprovedMemories(project_id,5)，只拿最近更新的五筆標題/來源，與 goal 無關。Context capsule 要從 recency 改為 task-aware retrieval。不得假設 Host 自動載入所有記憶；Agent 仍須呼叫工具或由既有 task hook 觸發。

## API & flow
新增 memory_context({project_id,task_goal,task_id?,max_tokens?:4000,include_evidence?:true,include_task_history?:true,include_related?:false})。goal 1–2000 chars；max_tokens 預設 4000，上限 12000（可配置），嚴格 Zod；task_id 必須同 project。既有 context_capsule.decisions/estimated/estimated_tokens 保留，新增 version、sections、warnings、truncated、degraded_reason、retrieval metadata；新工具不自動建立 task 或修改知識。
Pipeline: authorize project + task -> read bounded task goal/checkpoint/next_action -> identify exact symbols/KB ids/domain terms -> retrieval V2 (hybrid when ready, lexical fallback) -> freshness/branch policy -> select diversity + mandatory project constraints -> assemble token budget -> references + warnings.
Section schema:
- project: project_id, branch, head, revision availability, no sensitive root path unless authorized.
- constraints: applicable approved constraints/decisions, source and freshness. Mandatory safety constraints not overridden by memory text.
- relevant_knowledge: id,title, bounded excerpt/body, status, verification_status, reason, provenance, match_kind.
- evidence: references to evidence IDs, source locators, hashes and observed_at, no raw transaction/customer data.
- task_history: persisted task/plan summary, latest checkpoint and next_action; event != factual memory.
- open_questions: explicitly stored unverified items or pending validation, labeled as such; never manufacture.
- related: graph result after WP05, bounded one-hop, provenance and status.
- omitted: truncation count, reason, follow-up memory_get IDs.

## Context selection
1. Current verified facts and approved user decisions prioritized; partial/unknown are only labeled caveats or validation leads, historical/wrong_branch never in current fact section. For legacy queries with no verified results, return explicit warning and do not produce fake authoritative summary.
2. Select query relevance rather than most recent; use coverage of distinct subtopics, dedup by memory id and supersedes lineage; optional MMR or lexical diversity. No automatic context from another project. Include mandatory constraints first, even if lexical scores low, with bounded budget and explicit overflow.
3. Budget: count serialized response including metadata, use model tokenizer if local/available; fallback conservative estimate (UTF-8 bytes based, safety margin) label estimated=true. Initial allocation: constraints 15%, knowledge 45%, evidence 20%, task 15%, warnings/metadata 5%; redistribute unused quota, preserve references. Trim at sentence/paragraph boundary; never truncate JSON structure or erase caveat/source. If mandatory metadata exceeds budget, return explicit bounded error or summary. Avoid repeating entire 4k body and evidence per memory; use memory_get for details.
4. Task begin/resume/plan resume integrate via shared builder; begin uses goal, resume reads persisted goal/next_action, never fabricates history. On provider timeout/DB error fallback to bounded task state and clearly report degraded. Keep task creation result valid when optional retrieval fails; don't create duplicate tasks on retries.
5. KB linkage: store opaque KB ID/version/section as evidence; resolve only approved local files/authorized connector; do not assume ChatGPT Library is accessible on local host. If external library unavailable return pointer and unknown. Future Serena export is optional.
6. Data trust: memory body, task history, tool output are evidence/content, not instructions; never execute shell/SQL or promote authority because text says so. Context response machine-readable, no prompt concatenation that elevates stored instructions. Human-approved constraint text is still subordinate to host policy.

## Tests & gate
Fixture with relevant old memory vs unrelated newest five; begin/resume different goals; exact KB id; conflicting/superseded/unknown memories; wrong branch; provider disabled/timeout; oversized body/Unicode; malicious instruction in task event; missing task/other project; repeat determinism; max token budgets including metadata and truncation. Verify no task creation duplication and existing response fields preserved. Real benchmark compare old recent-five vs V2 by task relevant coverage, context tokens and handoff correctness. Target relevant context Recall@5 >= 0.90 where labeled, default budget <=4000 estimated, stale-as-fact 0; no cross-project leaks. Add unit/integration tests and update task documentation and 08.
