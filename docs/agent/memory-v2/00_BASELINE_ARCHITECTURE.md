# 00 — Baseline & Shared Architecture

## 實證基線（2026-11-28 安裝版稽核）
CodePilot MCP 0.1.0，Node >=22、TypeScript、better-sqlite3 13.0.3；實測 driver SQLite 3.53.4，schema migrations 1–6。預設資料路徑 ~/.codepilot-mcp/memory.sqlite3，CODEPILOT_DATA_DIR 可覆寫。不可假定正式 source repo 與 runtime 一致，先核對。
- src/memory/tasks.ts:28–160：openDatabase、WAL、FK、busy timeout、STRICT tables、FTS5 unicode61、事件 backfill。
- src/memory/decisions.ts:39–95 proposeMemory；117–155 reviewMemory；157–182 export/backup；184–217 queryMemories；219–236 listApprovedMemories/staleReason。
- src/index.ts:383–438 task_begin/task_resume context capsule；1105–1199 memory MCP tool。src/index.test.ts:77–128 既有 approval、query、evidence hash、export、backup、secret rejection 測試。
- 現況：query 按空白 split，quote 每詞，AND 串接；bm25 無欄位權重，排序 rank、updated_at。status approved/active/stale；候選、拒絕、取代不應成為正常答案。event 搜尋另依時間排序。freshness 只依 marked stale/branch/部分 category 的 Git HEAD。context capsule 只回最近 5 筆摘要。
- 實測資料庫：99 記憶（93 approved、2 candidate、4 superseded），全部 GBP；99 FTS 無 orphan/missing，quick_check ok、FK violations 0。1852 activity events、6 task events。93 approved 中 38 有結構化 evidence，7 有 file hash evidence，93 有 last_verified_sha，49 confidence=1，87 source_kind=task，0 branch scope。此為時間點快照，不是 migration 必須固定的筆數。
- 現有查詢命中數（未 LIMIT）：Authorization Matrix 20 / OR 53；Authorization Matrix Change Impact 1/53；How does Authorization Matrix work 0/58；核決矩陣 0/0；User BPM 20/66；claimCompleteAndFindNext 5/5；KB_40 2/2；Transaction Audit Trail 2/55。命中數不是 precision/recall；不得當作評分真值。
- 獨立 FTS fixture 重現 unicode61 無中文子字串、無 CamelCase 部分匹配；trigram 可匹配四字中文；兩字詞仍需 CJK bigram/alias。
- 未跑完整測試套件、未確認 live Gateway build identity、未建立 relevance 標註，開發開始時補齊。

## 模組邊界（建議命名，可依實際 repo 調整）
src/memory/retrieval/{normalize,lexical,semantic,fusion,policy}.ts
src/memory/evidence/{registry,validators,freshness}.ts
src/memory/context/{builder,budget}.ts
src/memory/relationships/{store,traverse}.ts
src/memory/migrations/（若既有 migration 分布在 tasks.ts，先建立可測 migration runner）
src/memory/*.test.ts 或既有測試結構；scripts/memory-benchmark.mjs；docs/memory-v2/ 操作手冊。
decisions.ts 保留 façade，index.ts 只負責 MCP schema、權限與結果包裝，不把 ranking 寫進 transport handler。

## 共用資料與契約
Memory ID 不變；維持現有分類、狀態、source、confidence、branch、supersedes_id。新增欄位採可選/nullable，legacy record 沒有新證據時標 unknown 而不是自動 verified。維持所有既有 API 的 legacy 呼叫形狀；新工具須 zod 驗證。
memory_query(project_id,query,limit=10, [mode=legacy|auto|lexical|hybrid], [include_historical=false], [detail=full|summary], [filters])。舊參數保持 response shape memories/events；新 metadata 使用 additive fields retrieval_mode, degraded_reason, query_version, freshness, score_explanation（只在 debug 或 opt-in）。安全過濾是強制條件，不由 mode 覆寫；舊 stale 結果如需相容，明確標 historical、不得作 current context。
memory_get(project_id,memory_id,[include_historical=false])：按 ID 取內容/證據，仍須 project/approval/sensitivity/branch policy。審核候選的管理路徑保持獨立。返回 not_found 或通用拒絕，不洩漏跨專案存在性。
共同 policy：先驗證 approved project；所有候選來源用 project_id、可見狀態、branch scope 過濾；取回 body/證據前再次檢查。stale/unknown 與 approved 是不同維度，freshness 詳見 WP03。查詢結果使用 deterministic tie-break id。
錯誤使用現有 ok/error envelope；empty results 不是 error；provider 不可用明確 degraded。記錄 query hash、耗時、命中數、版本，禁止記錄全文、embedding 或敏感查詢。
