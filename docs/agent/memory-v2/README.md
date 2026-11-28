# CodePilot Memory V2 — Agent 開發入口

規格版本：1.0 | 2026-11-28 | 狀態：待開發
目標：改善 Multilingual Retrieval、Semantic Retrieval、Evidence Verification、Context Assembly、Knowledge Relationship。這不是已完成的功能清單。

## 開發指令（交給 Coding Agent）
先完整閱讀本目錄 README、00、06、07，再依下列順序逐一完成 WP。每個 WP 都要實作、測試、記錄驗收結果後才進入下一個。不要只產出設計或 stub，不要在沒有測試結果時宣稱完成。遇到阻礙先完成獨立可行部分，在 08 記錄 blocker；不得降低安全門檻或捏造測試。使用繁中撰寫進度與報告，程式識別字及 API 使用英文。保留既有功能及公開 MCP contract。

## 閱讀順序與依賴
| 文件 | 內容 | 依賴 |
|---|---|---|
| [00_BASELINE_ARCHITECTURE.md](00_BASELINE_ARCHITECTURE.md) | 已知實證、共用契約、Migration | 無 |
| [01_MULTILINGUAL_RETRIEVAL.md](01_MULTILINGUAL_RETRIEVAL.md) | WP01 中英/符號檢索 | 00、06、07 |
| [02_SEMANTIC_RETRIEVAL.md](02_SEMANTIC_RETRIEVAL.md) | WP02 本機向量、融合 | WP01 |
| [WP02.1_ADAPTIVE_RETRIEVAL.md](WP02.1_ADAPTIVE_RETRIEVAL.md) | WP02.1 Lexical-first 路由、選配語意、降級 | WP01–WP04 |
| [03_EVIDENCE_VERIFICATION.md](03_EVIDENCE_VERIFICATION.md) | WP03 證據與 freshness | 00；與 WP02 可平行 |
| [04_CONTEXT_ASSEMBLY.md](04_CONTEXT_ASSEMBLY.md) | WP04 任務上下文 | WP01、WP03；WP02 可降級 |
| [05_KNOWLEDGE_RELATIONSHIP.md](05_KNOWLEDGE_RELATIONSHIP.md) | WP05 知識關聯 | WP03、WP04 |
| [WP05_OPERATIONS.md](WP05_OPERATIONS.md) | WP05 API、審核、graph、rollback | WP05 |
| [06_SECURITY_MIGRATION.md](06_SECURITY_MIGRATION.md) | 隔離、資料安全、升級與回復 | 每階段必讀 |
| [07_BENCHMARK_ACCEPTANCE.md](07_BENCHMARK_ACCEPTANCE.md) | 測試矩陣、指標、發布 gates | 每階段必讀 |
| [08_PROGRESS_HANDOFF.md](08_PROGRESS_HANDOFF.md) | 持續更新的進度與交接 | 每階段更新 |

## 執行方式
1. 確認真正的開發 repository、分支、Git HEAD、runtime 版本及 dirty tree。本文件位於使用者指定的正式 Git Repository /Users/linli/WebstormProjects/CodePilot-MCP；先核對正式 repo 與先前稽核的 macOS 安裝副本之間的差異，以正式 repo 為開發來源。未確認部署流程前禁止替換正在執行的 Gateway。
2. 讀取 package.json、src/memory/decisions.ts、tasks.ts、task-plans.ts、src/index.ts、src/index.test.ts、src/storage.ts；追查 dist 與 runtime 是否一致。先執行既有測試（隔離資料目錄），建立 benchmark baseline。
3. 開發 WP01 → WP02 → WP03 → WP04 → WP05。WP03 的 schema/validator 可與 WP02 平行設計，但 WP04 不得先於 WP03 的安全 gate 上線。每階段小批次提交；無 Git repository 時不要偽造 commit，記錄檔案差異。不要替使用者 push 或發布。
4. 保留既有 MCP 工具名稱、參數、回傳欄位及審核流程；新增選用欄位與工具。逐步開 feature flags，舊 client 不因升級失效。
5. 每階段交付：程式、migration（如需要）、unit/integration/regression tests、benchmark 對照、操作文件、rollback/disable 說明，更新 08 的狀態。
6. 完成五階段後，再做整合驗收。Serena Markdown export 可列後續工作，不阻礙本期目標；資料庫為主、匯出為衍生文件，不做雙向自動覆寫。

## 不可違反
正式資料庫不可用來做 destructive tests；不得把 GBP 或其他內部資料送至外部 embedding、LLM、telemetry 或公開 Git；不得降低 project scope、人工審核或 secret policy；所有 vector/graph/alias/FTS 候選必須套同一權限與有效性規則。失敗時回傳明確 degraded/unknown，不能把未知當成已驗證。

## Security operations
- [06_SECURITY_OPERATIONS.md](06_SECURITY_OPERATIONS.md) — trust policy, health, backup, staged recovery, index repair, rollback.
- [06_SECURITY_ACCEPTANCE.md](reports/06_SECURITY_ACCEPTANCE.md) — implementation evidence and remaining release gates.

## Integrated acceptance
- [07_BENCHMARK_OPERATIONS.md](07_BENCHMARK_OPERATIONS.md) — unified runner, phase split, core/semantic status, reproduction.
- [WP07_ACCEPTANCE.md](reports/WP07_ACCEPTANCE.md) — final integrated results and remaining release gates.

- [WP02.2_RETRIEVAL_STRATEGY.md](WP02.2_RETRIEVAL_STRATEGY.md) — candidate generation and agent relevance review.

- [09_AGENT_CENTRIC_RETRIEVAL.md](09_AGENT_CENTRIC_RETRIEVAL.md) — owner-approved architecture and Agent workflow. [Latest acceptance](reports/AGENT_CENTRIC_ACCEPTANCE.md).

- [10_MULTI_SOURCE_CODE_INTELLIGENCE.md](10_MULTI_SOURCE_CODE_INTELLIGENCE.md) — WP10 agent routing, source locators, reverse impact, index freshness. [Acceptance](reports/WP10_ACCEPTANCE.md).

- [WP10.1 real-source verification](reports/WP10.1_REAL_SOURCE_VERIFICATION.md) — local standalone provider calls and actual source/isolated memory validation.

- [WP10.2 Provider Compatibility & Fresh Index](reports/WP10.2_PROVIDER_COMPATIBILITY_ACCEPTANCE.md) — verified managed Serena, refreshed GitNexus and current source trace.

- [WP10.3 enterprise integration diagnostic](reports/WP10.3_GBP_INTEGRATION_ACCEPTANCE.md) — real-world snapshot, retrieval, provider constraints and source/runtime evidence checks.

- [11_ENTERPRISE_ARTIFACT_EVIDENCE.md](11_ENTERPRISE_ARTIFACT_EVIDENCE.md) — owner-approved external artifacts, nested archives, historical observation safety, evidence inventory and provider limits. [Acceptance](reports/WP10.4_ENTERPRISE_ACCEPTANCE.md).

- [12_ARTIFACT_PROVENANCE_LIVE_EVIDENCE.md](12_ARTIFACT_PROVENANCE_LIVE_EVIDENCE.md) — artifact reverse provenance, local exact symbol route, explicit Oracle observation capture/compare.

- [Enterprise research agent playbook](13_ENTERPRISE_RESEARCH_AGENT_PLAYBOOK.md) — BFF-style source/dependency/database/evidence routing and implementation handoff.
- [Memory V2 release runbook](14_MEMORY_V2_RELEASE_RUNBOOK.md) — actual backup, migration rehearsal and cutover/rollback gates.
