# 08 — Agent Progress & Handoff

狀態（2026-11-28）：WP01、WP03、WP04 與 WP02.1 Adaptive Router 已實作並通過合成驗收；WP02 核心已實作且本機 E5 F16 smoke 成功，真實模型候選召回及 Agent 契約驗收通過；獨立 Agent 最終相關性驗收待補。WP05 已完成核心實作及合成驗收，正式部署未授權。

## Stage tracker
| Stage | Status | Implementation / migration | Test / benchmark evidence | Next |
|---|---|---|---|---|
| Baseline | implemented | 核對 Git repo、版本和共用 schema ledger | 隔離環境的既有 npm test 52/52，另有 12 題 legacy 診斷報告 | 運行中的 Gateway build 身分與正式資料集待核准核對 |
| WP01 Multilingual | implemented | 多語索引、查詢策略、API、CLI、schema v9 | npm test 59/59，33 題 benchmark 合成目標達標，正式資料集驗收待核准 | 進入 WP02 本機模型與向量索引 |
| WP02 Semantic | blocked | schema v10、E5 F16、Agent-centric candidate retrieval | 真實候選 Recall@5 100% (7/7)；Agent 契約 PASS | 保持 optional；獨立 Agent 最終品質待驗收 |
| WP02.1 Adaptive Router | implemented | auto/lexical/hybrid、query expansions、context hooks、沿用 v11 | npm test 73/73、stdio 7/7、90 次合成路由測試 | WP05；正式 semantic 另驗收 |
| WP03 Evidence | implemented | schema v11、證據型別與驗證、approval 重查 | npm test 68/68，合成檔案異動 8/8、false verified 0，正式 coverage 待授權 | WP04 使用 freshness 資料與可驗證證據 |
| WP04 Context | implemented | task-aware builder、MCP 與 begin/resume/plan hooks；沿用 v11 | npm test 71/71，合成 Recall@5 10/10、零錯誤事實和預算違規 | 依使用者指示在此暫停 |
| WP05 Relationship | implemented | schema v12、typed edges、review、BFS、impact、context | npm test 77/77；合成 golden paths 30/30；P95 65.966 ms | 正式驗收／外部 Codebase Graph locator 待補 |
| 06 Security / Migration | implemented | Full Trust policy clarified, review snapshot, scoped writes/export, health, checked backup/stage, legacy repair, atomic v7/v8 | isolated npm test 81/81; staged recovery fixture pass | Windows/production/host/stress gates pending |
| 07 Benchmark & Acceptance | implemented | 105 題合成 corpus、3 scale、graded metrics、runner、stdio、process recovery | 81/81 tests；Core 16/16 gates；semantic 品質 fail | 獨立標註、私有 corpus／正式 release readiness |
| 09 Agent-centric Retrieval | implemented | MCP instructions、候選預覽限制、agent-selected context、integrated candidate/contract gates | 83/83 tests；Core 16/16；semantic candidate/contract PASS | independent agent selection, production readiness |
| WP10 Multi-source Code Intelligence | implemented | typed code locator, routing plan, bidirectional anchors, one-hop reviewed impact, GitNexus metadata diagnostic; v12 | 86/86 tests; Core 17/17; 1k/10k exact anchor benchmark PASS | standalone provider host connectivity and current graph validation pending |
| Integrated release | blocked | model-free Core synthetic acceptance passed | production runtime/migration/owner-labeled corpus not verified | separately authorized release readiness/deployment |

合法狀態：pending / in_progress / blocked / implemented / verified / released。implemented 不等於 verified；released 需要部署授權和實際驗證。每次新對話先讀 README、00、06、07、本檔及當前 WP；不要從頭重做 verified 的工作。

## 每次交接必填
- Timestamp / Agent / active WP:
- Repository root / branch / start HEAD / end HEAD（無 Git 則明記）:
- Runtime version / migration version / feature flags:
- Goal / scope / explicit non-goals:
- Changed files + reason（path/line）:
- Schema/API contract changes:
- Tests executed / exact commands / results（pass/fail/skipped）:
- Benchmark report path / baseline vs new / gate outcome:
- Security and data isolation checks:
- Decision log（選擇理由與替代方案）:
- Known issues / blockers / assumptions / unverified claims:
- Rollback instructions:
- Next concrete action（下一階段第一個可執行步驟）:

## Definition of Done
一個 WP 只有程式、migration、可重現測試、驗收數據、文檔及 rollback 都完成，才標 verified。未執行的測試明列；不得將預期值當實測。不得為完成任務跳過人工審核、變更現有 GBP 記憶、修改正式資料庫或重新啟動 Gateway。若 user 授權後續部署，另建 deployment checklist、確認 backup、版本及 recovery drill。

## Initial notes
- 規格已保存於使用者指定且已確認為 Git Repository 的 /Users/linli/WebstormProjects/CodePilot-MCP/docs/agent/memory-v2。先前稽核基於 macOS 安裝副本；正式 repo 與執行版本仍須比對，不直接部署安裝副本。
- 上次 audit 的 99 筆記憶、93 approved、FTS5 BM25、unicode61、嚴格 AND、最近五筆 context 均有原始碼或唯讀查詢支持；數字可能隨時間變化。尚未跑完整 test suite 或 real model benchmark。
- 不需要先修 Serena adapter timeout 才能實作 Memory V2；它是獨立問題。若 Codebase Graph/Serena 不可用，knowledge relations 與 retrieval 必須仍可運行。


## 2026-11-28 Baseline 核對

- Repo 為 `/Users/linli/WebstormProjects/CodePilot-MCP`，分支 `main`，起始 HEAD `022e8203602faf9d8435a910e88b7b9db56b98ab`。規格原本未追蹤，GitNexus 索引落後 18 commits，關鍵呼叫點改用目前的 Serena 及檔案核對。
- Node v26.5.0，npm 11.17.0，`better-sqlite3` 13.0.3 實測 SQLite 3.53.4。Node 內建 SQLite 3.53.3 與 driver 版本不同。運行中的 Gateway binary 身分未核實。
- 稽核涵蓋 Memory 基礎 DDL v1–6、legacy AND/unicode61、BM25、最低限度 freshness，以及 task capsule 最近五筆。共用 ledger 另有 `src/memory/task-plans.ts` 的 v7/v8，WP01 使用 v9。
- `CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-baseline-data npm test` 52/52 成功。首份 [12 題 legacy 診斷報告](reports/baseline-legacy.md) 的中文 Recall@5 為 1/3，中英混合為 1/2，完整識別碼 Top1 為 3/3。這份報告比較 FTS 行為，屬小樣本初始診斷。


## 2026-11-28 WP01 交接

- Agent `gpt-6.2-sol`。套件路徑 `0.1.0/CodePilot_MCP_Mac_Setup`，分支 `main`，起訖 HEAD `022e8203602faf9d8435a910e88b7b9db56b98ab`，本次改動位於工作樹。依本機 Node、SQLite driver 版本測試，正式 Gateway 版本待核實。
- `src/memory/migrations/runner.ts` 的 immediate transaction 重新核對版本後套用遷移。 `migrations/lexical.ts` 建立 schema v9，新增全文索引、識別碼、別名、索引狀態和待處理表，及證據和事件查詢索引。 `src/memory/tasks.ts` 串接 runner 並保留 v1–8 資料格式。
- `src/memory/retrieval/{normalize,search,policy,aliases,lexical-index,redaction,maintenance}.ts` 實作正規化、FTS 查詢規劃、專案和分支可見性、glossary、索引同步、常見敏感資料遮蔽和 CLI 維護。選擇 bigram 加 `unicode61`，兩字詞可命中。不依賴外部詞庫，繁簡變體由版本化專案 glossary 配置。別名採查詢時擴展，更新時維持原子且不用重建全文索引。
- `src/memory/decisions.ts` 批量載入證據、共用政策，套用相同 visibility gate 後再取正文。 `src/index.ts` 新增 `memory_get` 以及 `memory_query` 可選的 mode、include_historical、detail、debug。候選 ID、拒絕記憶和錯誤分支不會出現在正常與歷史搜尋。legacy 仍保留 memories/events，stale 和 superseded 須透過明示歷史模式讀取並標記。審核保留原先的 Chat/Work 或本機人工流程。
- `src/cli.ts` 新增索引狀態、批次回填、重設、匯入已核准 glossary。 `src/memory/retrieval.test.ts` 納入 `package.json` 的 npm test。 `scripts/memory-benchmark.mjs` 量測編譯後的實際檢索 SQL，產出 JSON/Markdown。
- 在套件目錄執行 `npm run build` 成功，`CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp01-tests npm test` 為 59/59。包括合成 v8→v9 實測、SQLite backup 重開、遷移失敗 rollback、索引中斷續跑、跨專案及分支、真實 MCP stdio、FTS quoting 和敏感資料案例。 `git diff --check` 成功。
- Benchmark 用 `node scripts/memory-benchmark.mjs --mode <legacy|lexical> --dataset <synthetic|synthetic-1k|synthetic-10k> --seed 73425 --cold --output <new-prefix>`。詳見 [WP01 驗收](reports/WP01_ACCEPTANCE.md)。中文及混合 Recall@5 均 25%→100%，英文 60%→100%，完整識別碼 Top1 6/7→7/7，1,000 筆 lexical warm P95 1.56 ms，可見性違規 0，索引一致。正式 Gateway、私有相關性資料和端到端效能未經核准驗收，維持 `implemented`。
- 測試和 benchmark 使用獨立暫存資料庫。維護指令、回復步驟和相容性說明見 [WP01 操作手冊](WP01_OPERATIONS.md)。設定 `CODEPILOT_MEMORY_LEXICAL_V2=0` 讓查詢回到 legacy，保留 v9 資料和共同可見性檢查。
- 下一步是 WP02，讀取規格後先檢查本機 embedding runner、模型檔案、授權和 checksum。正式語意驗收需要真實模型，並遵守 WP03 完成前的 shadow/offline 限制。

## 2026-11-28 WP02 交接

- Agent `gpt-6.2-sol`，套件位於 `0.1.0/CodePilot_MCP_Mac_Setup`，分支 `main`，起訖 HEAD `022e8203602faf9d8435a910e88b7b9db56b98ab`，改動位於工作樹。Node v26.5.0，SQLite driver 3.53.4。
- `src/memory/migrations/semantic.ts` 加入 schema v10，新增 model registry、可續跑 jobs 和 Float32LE 向量。觸發器以 lifecycle/content 更新為準，刪除或取代會移除衍生向量。模型切換以 project、model revision、normalization version 獨立保存。
- `src/memory/embedding/{provider,vector,llama,store,search,maintenance}.ts` 提供 provider 契約、切段、正規化向量、憑證遮蔽、可取消的離線 runner、租約和退避、SQL 權限預篩、限量 cosine scan、RRF 及有界 project/model cache。切段以 grapheme 和保守估計配額處理，不依賴遠端 tokenizer。選擇 llama.cpp CLI 是因為本機已有 Darwin arm64 runner，毋須增加執行期 npm 依賴。
- `src/cli.ts` 提供 embedding-status/backfill/discard。 `src/memory/decisions.ts` 為明示 hybrid 提供 `semantic_ready: false`、`index_coverage` 和具體降級原因。 `CODEPILOT_MEMORY_SEMANTIC` 預設停用，`shadow` 允許 CLI 回填與離線評估，MCP 仍只回 lexical。WP03 完成並另通過模型 gate 前不把向量結果當目前的 verified facts。
- `npm run build` 通過。 `CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp02-tests npm test` 通過 63/63，含 4 項 WP02 測試。獨立向量測試含索引續跑與冪等、版本不符、project/branch/lifecycle、刪除、時間限制、重試、競態、cache 和降級。 `git diff --check` 無錯誤。
- `node scripts/memory-semantic-benchmark.mjs` 測得合成 vectors coverage 100%、跨專案命中 0、warm P95 0.76 ms（40 樣本）。真實模型 benchmark `node scripts/memory-semantic-benchmark.mjs --real-model` 回傳阻擋原因 `APPROVED_LOCAL_MODEL_UNAVAILABLE`，exit 2。沒有真實模型的 smoke、檢索品質或推論數據。已核對 runner help 與上游文件，但未以實際核准且鎖定雜湊的 GGUF 驗證 runner flags。詳見 [WP02 驗收報告](reports/WP02_ACCEPTANCE.md)。
- 正式資料與模型資產均未變動。回復時取消 shadow flag，保留 v10；只在確定要清除特定衍生模型時使用它的 manifest 執行 discard。見 [WP02 操作手冊](WP02_OPERATIONS.md)。
- 下一步是 WP03 的 typed evidence、file fingerprint validator、人工回填及 TOCTOU 檢查。語意發布驗收待操作人員提供已核准本機模型；取得後先跑 `--real-model`，再評估 Windows/Linux 與獨立私有語料。


## 2026-11-28 WP03 交接

- Agent `gpt-6.2-sol`，`main`，起訖 HEAD `022e8203602faf9d8435a910e88b7b9db56b98ab`，改動在工作樹。Node v26.5.0，SQLite driver 3.53.4。GitNexus 索引落後 18 commits，已以 standalone Serena 核對 `resolveProjectFilePath` 的目前呼叫點與 `reviewMemory`。
- `src/memory/migrations/evidence.ts` 新增 schema v11 和 append-only checks。舊檔案 hash 可標 source_code，沒有填入虛構 observed_at 或驗證紀錄。 `src/memory/evidence/{types,files,validators,freshness}.ts` 定義 typed locators、read-only fingerprint 和 Git ancestry、需求審查與限量校驗。
- `src/memory/decisions.ts` 候選核准時重查檔案、Git 及證據期限。在交易內確認記憶、證據快照和檔案身分未變，且 supersedes 目標同專案與 scope。人為核准不產生 verified。 `user_decision` 需要指向不同且適用的核准決策及其獨立 review 事件。
- `src/index.ts` 註冊 `memory_validate`，預設 readonly check，refresh 必須具寫入權、經人工核准，並在保存前確認 branch 和 HEAD。分支不符僅回狀態，其他專案、候選和拒絕 ID 不回內容。 `src/cli.ts` 提供 validate/validate-refresh，人為同意後才刷新。 `src/workspace/registry.ts` 對 binary artifact 的顯式路徑讀取上限為 64 MiB，既有呼叫預設上限維持 2 MiB。
- `CODEPILOT_MEMORY_FRESHNESS_V2=1` 時查詢補充 verification 與 `usable_as_current_fact`，在其他條件符合時可用檔案 fingerprint 延續無關 commit 前的記憶。未驗證的 HEAD drift 仍需歷史 opt-in。停用 flag 時回 legacy freshness，保留 v11、explicit validate 與核准檢查。參見 [WP03 操作手冊](WP03_OPERATIONS.md)。
- `npm run build`、`CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp03-tests npm test` 68/68 通過，含 5 項 WP03 測試及 v8 快照遷移回歸。 `npm run benchmark:memory:evidence` 得知 8/8 dirty changes、無關 commit 誤標 0、dirty false verified 0、FK violations 0，8 筆一批 warm P95 158.32 ms（30 次）。參見 [WP03 驗收](reports/WP03_ACCEPTANCE.md)。
- Oracle、runtime trace 為手動觀察型證據，未接通可驗證的核准引用及環境時回 unavailable/unknown，過期需要審查。外部 KB/測試指標可提供指標引用及本機文件雜湊，沒有自動連到遠端工具。正式資料 coverage 尚未核准執行。
- 下一步 WP04 接上 task-aware context。分開 approved 人工指示、已驗證知識、未知或過期提醒，並限制總序列化輸出。


## 2026-11-28 WP04 交接

- Agent `gpt-6.2-sol`，`main`，起訖 HEAD `022e8203602faf9d8435a910e88b7b9db56b98ab`，改動在工作樹。Node v26.5.0，better-sqlite3 13.0.3 / SQLite 3.53.4。用 GitNexus 查看 task/plan 呼叫點後，以 standalone Serena 和現行來源確認 `listApprovedMemories` 與 `resumeTaskPlan`。
- `src/memory/context/{builder,budget,task}.ts` 新增查詢選取、權限與版本驗證、可追溯的 evidence IDs、任務 checkpoint 與計畫摘要，以及序列化 UTF-8 預算。核准要求標示從屬 host policy，未知只輸出驗證線索，task history 標示為不可信內容。選取時保留完整識別碼、已核准要求和 next_action，超限提供省略原因與續查 ID。
- `src/index.ts` 新增 `memory_context`，並以 `CODEPILOT_MEMORY_CONTEXT_V2=1` 啟用 begin/resume/plan resume hooks。舊外層欄位保留，context 失敗不取消已完成任務，並以有界任務狀態回應。 `src/memory/task-plans.ts` 在解除租約前加上相同 project_id 檢查。WP04 沿用 v11，無 schema 改動。
- `npm run build` 和 `CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp04-tests npm test` 通過 71/71，含 3 個 WP04 測試群組。 `git diff --check` 通過。實測覆蓋 relevant-old、wrong branch/stale/superseded、超長 Unicode、惡意 task event、遺失與跨專案、完全相同的 capsule 結果、MCP outer contract、不同任務 goal 與 context 故障後單一任務保存。
- `npm run benchmark:memory:context` 比較原最近五筆與 task-aware selection。20 筆記憶、10 個目標，Recall@5 0/10→10/10，constraints/citation/next_action 各 10/10，stale 或 unknown 作為目前事實為 0，最大保守序列化估計 2,515/4,000，warm P95 55.80 ms（30 次）。合成 gate 達標，正式 Gateway 和真實模型 timeout 尚無實測。 [WP04 驗收報告](reports/WP04_ACCEPTANCE.md)。
- 設定 `CODEPILOT_MEMORY_CONTEXT_V2=0` 恢復既有 task capsule。 `CODEPILOT_MEMORY_LEXICAL_V2=1` 才啟用 lexical，其他情況回 legacy。 `CODEPILOT_MEMORY_FRESHNESS_V2=0` 時不列出已驗證知識。 [WP04 操作手冊](WP04_OPERATIONS.md)。
- 完成 WP04 後停止。WP05 的關聯資料表、API、行為及 benchmark 尚未開始。正式發布另待核准驗收。


## 2026-11-28 WP02.1 交接

- 正式 repo main，改動在工作樹，未 commit/push；沿用 schema v11，無正式 DB / Gateway mutation。
- 新增 src/memory/retrieval/adaptive.ts（lexical first、heuristic、optional semantic、RRF、diagnostics），search.ts 擴充 match_kind；decisions.ts 整合 router 並沿用 authoritative visibility / freshness；index.ts 增 query_expansions；context/builder.ts 主要 goal 最多一次語意檢索；embedding.test.ts / retrieval.test.ts 新增 route 與 stdio 回歸。
- npm run build、隔離 npm test 73/73 成功；新增 stdio assertion 後 retrieval.test.js 7/7；git diff --check 通過。npm run benchmark:memory:adaptive 對三個 fixture queries 重複 30 次，60 fast paths / 30 semantic pipelines，P95 0.689/3.271ms（合成 provider），foreign hits 0。見 [驗收報告](reports/WP02.1_ACCEPTANCE.md)。
- [操作契約](WP02.1_ADAPTIVE_RETRIEVAL.md)：lexical flag=1 預設 auto；semantic 預設停用，shadow 只做離線；active 需 operator 核准與 freshness=1 / 完整索引。未部署及未啟用 active。取消 semantic flag 不影響 lexical；lexical flag=0 可退回 legacy。
- E5 F16 真實 smoke 成功但原 benchmark 1500ms timeout，語意品質未知；WP02 保持 blocked，Router 可獨立正常工作。下一步 WP05 或真實模型效能與語意驗收，依使用者決定。

## 2026-11-28 WP05 交接

- 正式 repo main，改動保留工作樹，未 commit/push/deploy；schema v12。原始碼與 benchmark 不接觸正式 GBP DB。
- src/memory/migrations/relations.ts：建立 typed adjacency、composite FK、partial unique、relation event history，既有核准 supersession deterministic backfill；tasks.ts 串 migration，decisions.ts 在核准取代同一 transaction 同步。
- src/memory/relationships/store.ts：候選、人工 review snapshot、evidence ref/hash、CAS、30 天 expiry、對稱 canonical order。traverse.ts：bounded BFS、雙端 scope gate、freshness、conflict、impact suggestions、lexical dry-run。
- src/index.ts：memory_related、memory_relation_manage、memory_relation_suggest；審核刻意不用 generic Full Trust auto-approve shortcut。src/cli.ts 本機明示確認 fallback；context/builder.ts opt-in one-hop，budget、non-fact hints。
- src/memory/relationships.test.ts 4 組；npm test 77/77、git diff --check PASS；1002 memories/1003 relations 合成 benchmark 30/30 golden paths、P95 65.966 ms、foreign/hidden/FK/false fact=0。v11 snapshot migration 與 v8 regression 通過。[驗收](reports/WP05_ACCEPTANCE.md) / [操作手冊](WP05_OPERATIONS.md)。
- CODEPILOT_MEMORY_RELATIONS_V2=0 可停用，不刪 v12。正式 DB 未遷移，未修改 Gateway/flags。真實 Chat/Work 人工審核 UI、Codebase Graph typed locator/adapter resolution、真實 GBP corpus、正式 backup/restore 待驗證；目前 relation provenance 為既有 evidence refs，關聯不是已驗證事實。
- 下一步 Memory V2 Integration Audit，檢查五模組安全/相容性、版本與正式 rollout；WP02 真實模型仍 timeout，semantic optional 不阻擋 lexical/adaptive 使用。不得擅自部署。


## 2026-11-28 Security / Migration implementation (06)

- Owner confirmed Full Trust may bypass interactive memory_manage approval. Preserved scoped automatic approval; applied same policy to memory validation refresh and relation review, with normal-mode human/CLI fallback. Original 06 and WP05 operations updated. Approval != verification.
- src/approvals.ts optional require_human; src/index.ts / decisions.ts / cli.ts review snapshot, scope and evidence rechecks; project write gates, public-only export option, branch filtering, freshness-disabled unknown and async read snapshot checks.
- src/memory/safety.ts: read-only health, aggregate consistency, checked online SQLite backup with SHA-256/permissions/free-space, stage-only recovery. tasks.ts rejects newer schema and unsafe DB links, POSIX owner mode, secure_delete; task-plans.ts atomic DDL v7/v8. Schema remains v12.
- retrieval/maintenance.ts scoped dry-run/explicit legacy FTS repair; embedding/maintenance.ts write gate; embedding/search.ts invalidates in-flight cache on purge. security.test.ts 4 groups, registered npm test.
- First run 80/81 (legacy FTS iterator busy), fixed via bounded pages; final isolated npm test 81/81, git diff --check pass. See [06 acceptance](reports/06_SECURITY_ACCEPTANCE.md), [operations](06_SECURITY_OPERATIONS.md).
- Main HEAD 022e820, worktree only. No production DB change, Gateway restart, deploy, commit. Real restore (not stage), Windows ACL/launcher, multi-process crash stress, live host approval and private data benchmark pending. Next: WP07 integrated benchmark / release audit. Real semantic timeout remains blocked.


## 2026-11-28 WP07 final handoff

- Unified acceptance runner `scripts/memory-acceptance.mjs` plus corpus/metrics/retrieval/recovery/MCP scripts. 105 cases, 70/30 topic split + 5 security; scale 100/1k/10k; deterministic seed and corpus/build hash. No private data, schema v12 unchanged.
- Concurrent first-open WAL race surfaced in process drill; tasks.ts retries SQLite lock errors in a bounded window and avoids redundant WAL mode write. Four processes opened, SQLITE_BUSY detected, killed transaction rolled back, restart/quick_check/FK pass. Fixed recovery fixture DB handle retention/cleanup.
- Initial long tool call interrupted; phase split allows build hash-matched test reuse; initial 80/81 test run under forced flags, final default regression 81/81. Final Core 16/16 gates; actual local MCP 31/31 with no model, P95 119.563ms. All core scales recall 100%, legacy 72.22%; returned precision 87.25%, expansion 81.76%; no negative FP/visibility leaks on fixtures. 10k adaptive P95 3.990ms.
- Real E5 F16 diagnostic completed on final two runs, no timeout; final 7-answerable/3-negative results recall 71.43%, MRR .7143, precision 50%, FP 33.33%, uncached P95 623.530ms. Quality gate FAIL; optional real release BLOCKED pending independent held-out and improved retrieval. Do not set live semantic active. Runner exit 2 distinguishes this from core failure (1).
- [07 operations](07_BENCHMARK_OPERATIONS.md), [acceptance](reports/WP07_ACCEPTANCE.md), [raw final](reports/wp07-integrated-acceptance.json). Older runs historical, final report authoritative.
- No live database, Gateway, commit/push or deployment. Next phase: release readiness, owner-authorized private read-only snapshot relevance evaluation, real host/tunnel/Windows/Node22 compatibility and safe rollout. Do not assume synthetic pass equals production pass.


## 2026-11-28 WP02.2 root cause audit (diagnostic, not implementation)
- [Audit report](reports/WP02.2_SEMANTIC_PIPELINE_AUDIT.md), [raw scores](reports/wp02.2-semantic-audit.json), reproducible scripts/memory-semantic-audit.mjs.
- Correct E5 prefixes/mean/L2 verified from code and ablations. Seven answerable cases all rank correct vector first; .8 cutoff discards .799565/.796322; negative .804406 passes. No tested threshold/topK/margin policy meets all quality gates (380 combinations). RRF preserves semantic order in these empty lexical lists, not the primary cause. Local batch/single cosine >.99999995. Context 4096 vs train 511 warning; tokenizer-aware bounds and independent upstream parity still pending. All six visible fixture docs one chunk. Keep active semantic off. No production code/DB/flags/Gateway changes; audit script and reports only.


## 2026-11-28 WP02.2 strategy implementation
- Owner confirmed no-answer queries may generate candidates because ChatGPT performs relevance judgment. Separate candidate recall from final relevance. Candidate stage real E5 7/7 top1 and Recall@5 100%, P95 622.437ms, negative candidate lists 2/3; no automatic semantic facts. Final answer quality unmeasured.
- candidates.ts, adaptive.ts, decisions.ts, index.ts: bounded RRF candidate generation, selective expansions/reassessment, structured missing ID guard, separate unreviewed previews, memory_review_candidates receipt and scoped snapshot recheck; Context warning, no semantic-only injection. Explicit lexical partial symbol compatibility retained.
- 81/81 full npm test, real E5 stdio selection/abstention/safety contract PASS, synthetic router/no-model stdio/10k Core regression PASS. No schema change (v12). [Strategy](WP02.2_RETRIEVAL_STRATEGY.md), [acceptance](reports/WP02.2_STRATEGY_ACCEPTANCE.md). Independent agent judgments, larger corpus, tokenizer and release checks pending. No production changes.


## 2026-11-28 Agent-centric integration
Owner explicitly adopted Agent-centric Retrieval Architecture. [09 architecture](09_AGENT_CENTRIC_RETRIEVAL.md), [acceptance](reports/AGENT_CENTRIC_ACCEPTANCE.md), [raw](reports/agent-centric-integrated.json).
- MCP initialize instructions and tools describe lexical-first discovery, independent Agent relevance, optional receipt-based review, evidence validity and explicit abstention.
- Candidate previews serialized max 12000 UTF-8 bytes; retain ranked IDs first, shorten excerpts and disclose truncation/omissions. Receipt and preview snapshot captured within same SQLite transaction.
- Context default lexical only, explicit selected_memory_ids (0–5) replaces automatic knowledge without dropping constraints/history. Recheck scope, evidence, revision and rows; unknown/stale not facts. No extra inference on task hooks.
- Full regression 83/83, integrated Core 16/16, optional mechanical/real candidate/Agent contract pass; independent final selection remains blocked, runner exit 2. Prior fixed .8 quality failure is historical. No production changes.


## 2026-11-28 WP10
[WP10 spec](10_MULTI_SOURCE_CODE_INTELLIGENCE.md), [acceptance](reports/WP10_ACCEPTANCE.md), [integrated](reports/wp10-integrated.json).
- New code_intelligence_plan and memory_code_links; typed code_locator in existing evidence JSON, file hash verified separately from unverified external symbol/call edge. Reverse exact path/symbol lookup including deleted paths; optional bounded reviewed dependency impact, no status mutation. Schema v12, no new dependencies.
- Local GitNexus metadata stale (3207849 vs 022e820); Codex config shows Serena enabled, GitNexus false at check, standalone tools not exposed in current conversation. Do not conflate CodePilot adapters with standalone provider. No provider invocation or reindex.
- 86/86 tests and 17/17 Core gates; 1k/10k direct anchor benchmark recall/precision 100%, zero violations. Real semantic candidate/contract pass, independent agent quality blocked. No live DB/Gateway/config/deployment/commit changes. Next: standalone connectivity and fresh-index validation, actual cross-source trace and release readiness.


## 2026-11-28 WP10.1 real-source verification
[Report](reports/WP10.1_REAL_SOURCE_VERIFICATION.md), [raw](reports/wp10.1-real-source.json). Both installed standalone providers connected through local SDK Stdio, not ChatGPT Host direct tools. Serena actual queryMemories symbol and references succeeded, source 309–412 and caller index.ts 1543; schema name_path_pattern differs from old optional managed adapter name_path. GitNexus context/impact succeeded but provider itself reports 18 commits behind HEAD (3207849 vs 022e820); graph stale and not accepted as current. Isolated memory proposal/review/query, 2 forward/reverse source anchors, and selected context 2691/4000 verified; test DB removed. No production DB/config/reindex/deploy/commit. Fresh graph and direct host connectivity still pending.


## 2026-11-28 WP10.2 provider compatibility & fresh index
- Serena managed adapter now negotiates modern name_path_pattern vs legacy name_path and validates decoded JSON-string paths; opaque outputs fail closed. Modern/legacy test fixtures, full 86/86 regression and build pass. Actual local CodePilot Stdio code_find and code_impact pass with temporary provider env; no permanent runtime config change.
- Actual GitNexus index rebuilt using --index-only --force --workers 4, old index backed up (temporary path in raw report); 16.6s, 333 files / 7484 nodes / 20458 edges / 162 clusters / 650 flows; commit matches HEAD and seven target file hashes match. Git status unchanged during reindex. Provider no longer emits 18-commit lag, queryMemories lines 309–412 and new routeAdaptive/evidence/candidate edges match current source. Indexer warns of incomplete flows and size limits. Dirty-tree whole-index state remains unknown, not provider attestation.
- [Acceptance](reports/WP10.2_PROVIDER_COMPATIBILITY_ACCEPTANCE.md), [raw](reports/wp10.2-provider-fresh-index.json). No production DB, Gateway, config edit, commit/push/deploy. Direct host tools, GBP trace and production readiness remain open; no integrated runner rerun after adapter-only fix.

## 2026-11-28 WP10.3 enterprise integration diagnostic
- [Redacted acceptance](reports/WP10.3_GBP_INTEGRATION_ACCEPTANCE.md). Owner-only detailed local report kept outside repository. Actual v6 snapshot -> v12, quick/FK checks pass, original unchanged; 5/6 useful retrieval probes, Chinese miss recovered by 2 Agent expansions (4 leads), verified source anchor forward/reverse 1/1, 2982/4000 context.
- Actual enterprise graph stale, metadata >1MiB, lower-bound/truncated graph, Serena timeout; source/JAR and read-only audit evidence corroborated selected paths, historic BPM lookup empty. No full runtime trace claim. No model quality claim or production changes. Next WP10.4 large-repository compatibility; maintain private evidence boundaries.

## 2026-11-28 WP10.4 enterprise artifact integration
- [Model and operations](11_ENTERPRISE_ARTIFACT_EVIDENCE.md), [acceptance](reports/WP10.4_ENTERPRISE_ACCEPTANCE.md), [aggregate raw](reports/wp10.4-enterprise-diagnostic.json). Owner clarified complete artifact model beyond source files. External owner-pinned registry, nested JAR/member hash, configuration/doc/test and historical SQL/runtime snapshots; no current fact from observation bytes. Schema v12 unchanged.
- Metadata 16MiB bounded summary, real 2.54MB stale detected; Chinese alias concept lookup 0->5 on isolated enterprise memory; real 176MB external JAR and nested XML digest verified and context assembled. Read-only inventory 55 missing/38 legacy-only, no live enrichment writes. 89/89 full regression; context benchmark pass.
- Serena initialize/discovery pass, symbol 25s timeout persists; actual performance optimization, graph refresh, systematic enrichment, semantic evaluation, full integration/release pending. No production changes.

## 2026-11-28 WP10.5 provenance and live evidence
- [Implementation](12_ARTIFACT_PROVENANCE_LIVE_EVIDENCE.md), [actual results](reports/wp10.5-enterprise-actual.json). New memory_artifact_links, oracle_verify_evidence, oracle_observation_get; exact TS/JS local AST route in code_find, TypeScript runtime dependency. Real enterprise symbol cold 78ms/warm 11–15ms, archive provenance reverse 116ms and 1/1 links, member hash matched. No new schema.
- Oracle repeated ORA-12541 including DUAL, receipt fixture pass only; native live verification blocked. Receipt references manual, no automatic live claim promotion. Serena semantic performance and fresh enterprise graph still pending; no full regression rerun, build/diff check pass. No production DB changes/deployment/commit/push.

## 2026-11-28 WP10.6 enterprise workflow and release rehearsal
- New native scoped TS/JS reference candidates and cross-language code_source_search; enterprise_trace routing. Actual enterprise query and reference candidates subsecond, capped and nonsemantic. Existing 89 regression + 12 launcher tests pass. Launcher feature flags validated.
- Checked live backup/recovery stage and isolated v6->v12 migration, 97 indexed, all five existing authoritative original-column hashes match, health ready; live unchanged v6, mode too broad. No deployment. Oracle ORA-12541, JetBrains fetch failed, Serena semantic unresolved; two large GitNexus rebuilds interrupted, original graph/meta/worktree identical.
- [Agent playbook](13_ENTERPRISE_RESEARCH_AGENT_PLAYBOOK.md), [release runbook](14_MEMORY_V2_RELEASE_RUNBOOK.md), [aggregate](reports/wp10.6-release-readiness.json).

## 2026-11-28 Enterprise Infrastructure 續接

- CodePilot `main`，起訖 HEAD `022e820`，保留原工作樹。此輪變更留在工作樹。Schema 維持 v12。Mac Gateway 的行程使用 source checkout 的 launcher 與 dist，因此使用獨立目錄執行 `npm ci`、`npm run build`、`npm run test:launcher` 和 staged MCP，避免建置覆蓋服務中的檔案。
- GBP 使用 `gitnexus analyze --index-only --workers 4`，重建 371.8 秒。GitNexus 本身的 PID 檢查確認先前同一台 Mac 的舊鎖已無持有者，確認 macOS 本機主機名稱後把鎖移到私有執行紀錄。原索引備份保留。新索引與分支及 HEAD 相符，`gitnexus status` 驗證 14,082 個涵蓋檔案，兩個 context 查詢成功，獨立抽查四個涵蓋檔案 SHA-256 相符。大於 512 KiB 的 Angular 共用設定檔由 scoped source 補查。重建前後 Git status 與 tracked diff 相同。圖譜仍有跨語言解析及流程輸出限制。計畫工具只回 metadata，即使 GitNexus CLI 驗證成功，dirty tree 的 metadata-only 判斷仍保留 unknown。
- Serena 調查定位兩個成本。MCP adapter 未讀取 stderr 可能阻塞 provider。GBP 的舊 TypeScript 符號快取約 2.5 GB，本次載入路徑約 60 秒，並拖住同一工作區的 Java 查詢。Adapter 現在丟棄 stderr，保留 Serena 本機日誌，並提供 owner-only isolated home。新選用參數在同一個 session 查符號與語意參照，校驗 project approval 與目標檔案身分。原 provider 與全域設定保留。真實 GBP 在隔離 runtime 測得 Java 10.3 秒，TypeScript 14.0 秒。Java 為 XML dispatch 案例，回傳 0 筆 Java 參照。高扇出 TypeScript 宣告取得 100 筆語意參照，標示截斷。Standalone 原快取模式的 Java 查詢在 45 秒超時。
- 研究計畫在 staged stdio 用兩個已核准本機 scope 驗證，額外 scope 的 revision 和 index metadata 按專案回傳，未核准的主 scope 或額外 scope 均拒絕。真實 Java 字串查詢約 249 ms，四個候選。獨立檢查本機 BAR boot archive 下的 nested JAR 與 service XML，僅建立靜態 artifact 證據。原 Angular endpoint 與測試專用 Java/XML route 分開。Maven 本機 repository volume 未掛載，完整部署依賴鏈、BPMN dispatch 與即時 audit 尚未串起。
- 隔離演練使用既有 SHA-256 相符的備份，恢復至獨立副本後從 v6 遷移、回填，五張歷史表原欄位的內容 SHA-256 相同，health ready。Node 22、26 均可開 SQLite。正式 Mac Gateway health 可達。正式 DB/WAL/SHM 仍是 0644，待維護窗口處理。Docker CLI 存在，daemon 與 digest-pinned runner image 尚未就緒。
- 既有完整回歸 89/89、Launcher 12/12，最終 staged build、既有針對性回歸 10/10 與實際 scoped MCP flow 通過。Oracle 依使用者指示暫停連線驗收。staged 工具已能探索 Receipt capture/read，未發出 Oracle 查詢。連線恢復後先驗同一核准 profile 的 identity，再完成 capture、baseline compare 和 receipt readback。現行 Receipt 仍以手動引用保存歷史觀測。未部署或改寫既有 Gateway。

## 2026-11-28 Mac Memory V2 Core 正式切換

- 使用者核准 Mac Gateway Core 切換。停機後製作 SHA-256 核對的 SQLite 備份並暫存恢復副本，離線遷移並核對五張歷史表原欄位雜湊。沿用原 Gateway 入口，以隔離驗證過的 build 切換，備份舊 dist、config 與資料供回復。
- 正式 schema v12，GBP 建立 97 筆索引，待處理 0，SQLite quick check ok、FK 0，DB/WAL/SHM owner-only。Core 的 lexical、freshness、context、relations 啟用，semantic 停用。
- ChatGPT Mac Tunnel 實測兩個 GBP 查詢走 lexical，分別回傳 4 與 3 筆記憶，含 freshness 欄位。未核准專案遭拒，Gateway ready。兩個查詢僅驗證上線可用性。Oracle 與完整企業研究品質驗收仍待執行。見 [切換紀錄](14_MEMORY_V2_RELEASE_RUNBOOK.md#mac-core-cutover-record)。

## 2026-11-28 WP11 Enterprise Research Operationalization

| 工作項目 | 驗收與交棒 |
| --- | --- |
| WP11.1 GitNexus | 沿用與 GBP 分支及 HEAD 相符的索引。狀態核對 14,082 個涵蓋檔案，代表性 Java、TypeScript、POM、XML 指紋及 Angular/BFF 的兩個 context 通過，工作樹狀態一致，原索引備份保留。大型全域設定超出 512 KiB 預設上限，透過 scoped source 補查。跨語言完整流程仍有缺口。 |
| WP11.2 正式 Artifact Registry | 以私有正式 registry 登記 13 筆具版本、SHA-256 與 GBP scope 的資料，涵蓋 BAR Boot JAR、精確版本的 Maven source/binary JAR、BPMN、XML 及既有研究報告。巢狀成員沿用 archive locator。隔離驗收完成一筆 Memory 的正查，循同一版 BAR 指紋反查得到 8 筆證據關聯。 |
| WP11.3 Memory 補證 | 正式盤點 93 筆核准知識，其中 55 筆缺證、31 筆僅 legacy、3 筆混合、4 筆全為型別化證據。建立涵蓋優先主題的 10 筆窄範圍候選與 28 個來源或封裝定位點。候選待人工審查，原核准內容及歷史保留。89 筆仍有盤點線索，涉及即時 Oracle 的部分繼續待驗。 |
| WP11.4 GBP 詞彙與檢索 | 正式新增 9 組審查詞彙。四個實際中文查詢的候選數從 0、0、0、1 增至各 5 筆。兩個查詢亦經正式 Mac Tunnel 驗證，均走 lexical。相關性仍逐筆判斷，vectors 維持停用。 |
| WP11.5 Oracle Observation | 型別化 `observation_id`、收據檔 SHA-256、同查詢參數及身份的直接後繼、有效期限、變更影響與降級在隔離驗收通過。歷史收據校驗與 Oracle 當前狀態各自回報。按既有指示暫停連線，未接觸 Listener。Live 驗收待原核准連線恢復。 |
| WP11.6 企業研究 | 以 GBP Navigate 實查 Angular 路由、BFF 5.1.7 框架、BAR Boot 巢狀 JAR、設定 SQL、Service XML、Java 與 BPMN。IDE dependency resolver 不可用，改以本機同版本 Maven 封裝及成員指紋建立靜態證據。BPMN 執行個體與同一請求的即時 Oracle/EJ/Queue/Activiti/Audit 都還缺直接佐證。 |

WP11 在隔離目錄通過 TypeScript build、22 項既有回歸及 GBP 案例驗收，`git diff --check` 通過。正式 Mac Gateway 保留既有 Core，SQLite 保持 v12。正式資料作業限於登記授權 Artifact、合併詞彙與建立待審候選。完整追蹤、逐筆補證清單及原始驗收輸出存於 owner-only 研究目錄，助理操作流程見 [Agent playbook](13_ENTERPRISE_RESEARCH_AGENT_PLAYBOOK.md)。

## 2026-11-28 WP11 real Checker research follow-up
- Official Mac Tunnel retrieval used first; three lexical queries yielded 5/2/1 leads. Actual local standalone refreshed graph and isolated Serena both located target, graph outgoing incomplete (2.3s and 10.2s); native literal/source and registered archives corroborated static dispatch. Historical model expression distinguished direct Java delegate from integration gateway Java channel; private detailed source/SQL/history kept outside repo.
- Formal Memory normal proposal/review: five approved writes including one same-turn refinement supersession, four active branch claims with 17 structured anchors; verified new claim readbacks via official Tunnel. Old broad/pending claims untouched. No live Oracle, HTTP replay or GBP source change.
- Reproduced actual large SQL path candidate omission, source-search.ts now allows SQL <=64MiB (other types 16MiB); staged actual query two hits/zero skipped vs one skipped, ~117ms. Evidence validators distinguish nonancestor/missing/budget/unavailable, actual historical commit check staged returns nonancestor. Isolated TypeScript build and git diff --check pass, no full suite/new tests, no deployment. Core v12 remains active, WP11 host tool schemas/rollout pending. Oracle runtime mapping, deployed versions and full task history unresolved.

## 2026-11-29 — Registered Markdown search/read
- Added knowledge_search and knowledge_read in src/knowledge/markdown.ts and tools.ts, scoped owner-private Markdown reader in memory/evidence/artifacts.ts. Optional prior research step in code_intelligence_plan; AGENTS and playbook updated.
- Reused lexical normalization, approved project aliases (read-only SQLite), pinned Artifact Registry and trust boundary. No schema change, vector model, Serena change or research document mutation.
- Isolated TypeScript build and targeted real MCP tests passed (2/2 including project_knowledge regression). Staged Stdio MCP tools/list and tools/call on actual approved corpus: 78 Markdown docs, 1,448,088 bytes, 1,150 sections, no skips. Three queries 275/161/128ms; pinned range read 28ms; unapproved project denied. Full identifier matching reduced noise; not independent semantic relevance validation. Normal trust audit may record access.
- Existing Gateway not restarted or deployed. Host schema refresh and full regression pending. Controlled release per 14_MEMORY_V2_RELEASE_RUNBOOK.md.


## 2026-11-29 — Mandatory Research Knowledge Persistence
- Added a mandatory research completion rule to root AGENTS.md and the enterprise research playbook for all approved CodePilot projects, explicitly including GBP BFF/BAR/BPM.
- Every completed substantive research task/batch must save new or corrected reusable claims to the correct project's Memory Database using normal proposal/review/supersession and verify approved retrieval. Existing sufficient knowledge is reused without duplicates. Markdown and Artifact registration are complementary.
- Require explicit incomplete persistence status for unavailable Gateway, failed readback, pending review or authorization restrictions. Preserve evidence/freshness distinctions, project isolation, historical versions and normal approval/security controls; no direct SQLite writes or private research in Git.
- Documentation-only policy: no runtime interception, schema change, deployment or Gateway restart required.

## 2026-11-30 — Adaptive Lexical MCP contract (GBP Phase 18E.3)
- Keep Semantic Retrieval disabled: diagnostic GBP set (24 answerable, 6 unanswerable) showed expanded lexical Hit@5 24/24 vs adaptive hybrid 21/24, MRR@5 0.815 vs 0.692. Expansions were pre-labelled, not an independent agent benchmark. Defer vector maintenance, fusion and timeout fixes until semantic rollout is reconsidered.
- Current source/compiled worker already supports mode, query_expansions (max 3), memory_get and candidate review. Actual running worker points at source checkout, not older installed package. No duplicate handler or change to ranking.
- Extended retrieval.test.ts to verify Stdio tools/list schema, original three-argument call, four-expansion rejection and exact scoped read; explicit semantic disabled. Isolated TypeScript build and retrieval/evidence/security tests: 19/19 passed.
- Actual ChatGPT Mac tool descriptor still exposes only project_id/query/limit; live query returns lexical, expansion_count=0, semantic_ready=false. Native MCP expansion and get verified locally, not through current ChatGPT host. Original Chinese question returned no hit; a separate technical-keyword query retrieved correct memory at rank 1. Host rediscovery required; do not mark end-to-end integration complete until new descriptor and real expanded call pass.
- No gateway restart, migration, live index backfill, or memory modification. Continue evidence binding work without waiting for optional semantic activation. Follow release runbook for host re-discovery acceptance.
