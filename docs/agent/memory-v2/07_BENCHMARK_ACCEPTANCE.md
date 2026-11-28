# 07 — Benchmark & Acceptance Protocol

## Goal
用可重現的證據證明五個 WP 的效果，不以「新增工具」「命中變多」或 mock 成功代替真實品質。先 baseline，後測試 V2；不在正式資料庫執行寫入。

## Corpus & ground truth
1. 建立 synthetic fixtures（公開可提交），包含繁中/英文/混合、CamelCase、Oracle 名稱、URI、KB ID、alias、不同 project/branch、不同 status、evidence、relations、無答案 query。每筆有 deterministic ID、source、expected applicability。fixture 不含公司資料。
2. 經核准在本機以 readonly snapshot 評估 GBP（目前 audit 為 93 approved）；不可將 body/evidence 或內部 query 放入公開 repo。保存 private benchmark manifest（snapshot hash/version、query IDs、expected IDs、graded relevance 0–3、expected freshness/branch、notes）；人工審查相關性。若正式資料未獲授權或版本不一致，報告限制；不要自動猜測 ground truth。
3. 建議 100 題：英文 keyword 15、中文自然語言 20、英文自然語言 15、code symbol/API 15、中英混合 15、關聯 10、無答案/過期 10。切分 tuning 70% / held-out 30%（按主題或相似 query group 防 leakage）；held-out 不用於調權重。題數、資料分布及相關答案不足時記錄實際樣本，不偽造。
4. 比較 legacy AND/BM25、lexical v2、hybrid v2、context recent-five vs task-aware。每次固定 corpus/hash、query、k、model/version、flags、hardware、Node/SQLite/runtime build；cold vs warm 分開。

## Metrics
Recall@5 = retrieved relevant / total labeled relevant（只在有答案 query 計算）。Precision@5 = relevant top5 / 5（若不足 5 須固定定義並報另項 returned precision）；MRR = mean reciprocal rank of first relevant；nDCG@5 用 graded relevance；no-answer false positive rate 與 false-negative 分開。Exact ID accuracy 只用有唯一答案 fixture。多答案 query 若不足五筆相關，Precision@5 理論上限較低，因此同時報 attainable precision/returned precision；不硬套不可達門檻。按 language/query category 統計宏平均、分母和漏查例。
Context：relevant memory coverage、constraint preservation、citation correctness、next_action fidelity、actual/estimated token counts、duplicate rate、truncation、degraded rate。Evidence：false verified、known change detection、unrelated commit false stale。Graph：edge precision（人工審核）、expected path、depth/time budget。
Performance：用 performance.now，warm ≥30 repetitions 或足夠 query samples，p50/p95、cold start、index/build time、RSS peak、DB/vector size、embedding model version。分開 DB-only、model inference、MCP end-to-end，不隱藏超時。正式 99 筆之外使用 1k/10k synthetic scale，固定 seed，禁止複製私有 corpus 到 public fixture。

## Release gates (初始目標，先報 baseline，再由 owner 確認調整)
- 全部 security regression：跨 project/branch scope 洩漏、候選或拒絕當 active、stale/unknown 當 verified = 0；FTS/embedding/relations 一致性 100%；legacy API contract、既有 npm test 全通過。
- WP01：中文 Recall@5 >=85%（或如標註量有限先記錄 CI/分母）；exact symbol unique Top1 >=95%；Lexical warm P95 <=200ms（以本機 1k synthetic + 真實資料集分開測）；英文 recall 不退步，報 Precision/nDCG。
- WP02：semantic/跨語言 held-out Recall@5 比 WP01 增加 ≥10 個百分點作為目標，或達 >=90% 且不退步；總體 Recall@5 >=90%、MRR >=0.8、precision 視可達上限，預期 returned precision >=75%；無答案誤命中率 <=10% 初始目標。Hybrid warm P95 初始 <=1500ms（含 local query embedding），超標可標 experimental，不能宣稱 release passed；provider outage lexical fallback 必過。
- WP03：fixture supporting file change detection 100%，無關 commit 在依賴完整情境誤標 0；dirty changes / JAR / TTL / wrong branch / unavailable 全部明確 status；approval TOCTOU test pass。
- WP04：有答案的 context relevant Recall@5 >=90%，default <=4000 token budget，mandatory constraint/source/next_action fidelity 100% fixtures，unknown/stale 不當事實；舊 recent-five baseline 對照。
- WP05：golden relation/traversal expected path 100%，cycle/depth/budget/cross-scope 全 pass，inferred edge 不當 verified，needs-review suggestion 不改原 approval。
門檻未達標，記錄 fail/blocked 與實際數字，不以空 corpus/測試略過當 pass。任何修改門檻須說明且不得降低 security gate。

## Required commands & outputs
按 repo 實作 scripts/memory-benchmark.mjs（建議 npm run benchmark:memory，synthetic default；private corpus 需 explicit flag）；支援 --mode legacy|lexical|hybrid、--seed、--output、--dataset、--cold。腳本不可默認讀正式資料；fail on unexpected writable production path。
測試：npm run build；npm test（目前固定列 test files，新增須註冊）；針對各 WP unit/integration；migration+rollback fixture；offline real model smoke；private benchmark 另行授權。
報告 JSON + Markdown：run_id、date、git SHA、build identity、corpus/hash、flags、models、queries/test count、metrics per group、latency、failure cases、security results、known blockers、recommendations。原始 private data 不提交。每階段更新 08 並列出可重現命令與 report path。


## 2026-11-28 implementation update
Owner chose Adaptive Retrieval as model-free Core default. Split release tracks without lowering any original safety/quality target: Core synthetic gates and optional Semantic Extension gates are separate. Integrated Runner and report implemented; see [07 operations](07_BENCHMARK_OPERATIONS.md) and [acceptance interpretation](reports/WP07_ACCEPTANCE.md). Core synthetic 16/16; real semantic diagnostic fails quality, production remains blocked. No automatic deployment. Actual independent relevance and private corpus are pending separate authorization.
