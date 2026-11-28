# 06 — Security, Migration, Compatibility & Rollback

每個 WP 的 release gate；任何 security regression 立即停止部署。以下為規格，不授權修改正式資料或部署。

## Threat model
內部原始碼、資料庫查詢、交易資訊、憑證、研究內容、使用者指令與模型輸出。所有新工具必須 reuse getApprovedProject、現有 review/approval 和 project path resolver；Full Trust 可依使用者明確授權，對其授權範圍內的記憶與關聯審核採自動核准；一般模式維持人工審核。任何模式仍須執行 project scope、有效 grant、生命週期、證據及審核快照驗證。不得將 Full Trust 視為跨專案或外部資料傳輸授權。任何 FTS、vector、alias、graph、cache、export、benchmark fixture、error/log 都是獨立的洩漏面。所有資料依 project identity 隔離；cross-project negative tests 使用 synthetic project A/B。對 unauthorized id 回統一 error，避免存在性 oracle。SQL parameters、FTS escaping、path realpath/symlink validation、timeouts、bounded limits、no arbitrary command from stored memory。
Memory body、evidence、graph label 是 untrusted content；prompt injection 不得改變權限或觸發操作。approval state 與 verification 分離，candidate、rejected、superseded 不進 current context；historical opt-in 與 current facts 明確分離。sensitivity=internal 不能自動 public export。擴充 scrub 及 structured redaction，測試 bearer/JWT/PEM、JSON secrets、URL credentials、PII；不要把 regex 當 DLP 保證。
Embedding 僅本機，禁止 auto cloud fallback、遠端 telemetry、把原始 query/body 傳到模型下載端。模型來源、license、checksum、version 需記錄。模型 cache / vector 可推知內部內容，依原資料政策保護；刪除需清衍生資料與 cache。保留檔案/備份最小 OS permissions，SQLite 不等於加密，若需 at-rest encryption 另設計且依公司政策。日誌只記 hash、counts、duration、error class。

## Development & migration
1. 使用 temp dirs、CODEPILOT_DATA_DIR 指向 sandbox 測試資料；驗證實際 runner 不覆蓋 env。測試絕不 open 正式 ~/.codepilot-mcp/memory.sqlite3 writable。真實資料評估僅 owner-authorized local readonly；如需隔離快照用 SQLite backup API（非 cp live WAL file），不得上傳或提交。資料報告只出聚合值/必要 ID。
2. 確認 source repo、runtime build identity；Node >=22，macOS/Windows launcher 相容。既有 npm run build/test 與 node --test；新增測試必須接進 package test scripts（目前明列測試檔，不會自動執行新檔）。測試不啟動真實 Oracle/外部服務。
3. 先設計 versioned migration runner（現有 v1–6，每次 openDatabase 執行 DDL）。實際檢查最新 schema version，選下一可用版本，逐一 transaction、idempotency、migration metadata、concurrent open lock；version 未完成不得標 applied。備份前檢查空間、quick_check、foreign_key_check。不要破壞 memories.id、已批准狀態、evidence 和 task history。遷移使用 additive tables/columns/index；必要重建表須保留 constraints、FK 和 row counts 並做 recovery test。大型 backfill 分批可恢復，index version 完成後才切流量。
4. Old API legacy behavior contract 測試；additive schema only；security corrections 可能改舊 stale 行為，清楚記 release note，不能用 legacy mode 繞過安全。新 feature flags 可獨立 disable lexical_v2、semantic、freshness_v2、context_v2、relations；若 freshness 不可用，降級為 historical/unknown，不偽 verified。
5. 每階段 build/test/benchmark；新增 CLI health/reindex/dry-run 必須預設不破壞資料。測試 crash/restart、busy_timeout、duplicate backfill、orphan/missing FTS/vector、FK 及 migration rollback。對實際部署需先由使用者確認；不擅自 restart Gateway、修改 tunnel、push 或發版。
6. Rollback：先關 feature flag 回 legacy retrieval，保留已遷移資料；需要回舊 binary 時檢查舊版 schema compatibility。若 destructive migration/restore 必需，先停止服務、備份現在資料、使用經驗證的 backup、檢查 WAL 及 integrity，再經使用者授權。不可覆蓋新 approved records 而未交代資料遺失風險。
7. 完成後提供 schema diagram、變更契約、CLI 操作方式、設定範例（不含真實密鑰）、可重現 test report 與 recovery drill。正式資料庫 migration 另行排程。

## Release checklist
- project isolation / review / stale policy / secret handling 全通過。
- FTS/embedding/graph derived index 一致性 100%；legacy snapshot recovery 可驗證。
- provider outage、模型未下載、DB busy、Git unavailable 都有明確 degraded。
- 不新增非必要依賴；license、native build/platform compatibility 有紀錄。
- 各 WP benchmark gate 通過或明確標 blocked；不能用 mock 或無標註命中數當 production efficacy。
