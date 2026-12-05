# Workflow Coordinator V1 — Phase 4B/5 Progress

日期：2026-12-05。分支：`codex/workflow-coordinator-v1`。Phase 4B/5 尚未完成；本文件區分已驗證與待驗證項目。

## 已完成

- Coordinator artifact PUT 使用同目錄 hard-link create-if-absent，避免並行相同 SHA 寫入以 `rename` 覆蓋已存在內容；拒絕覆寫時會驗證既有 bytes 的 SHA-256 與大小。
- Coordinator 啟動時清除超過一小時、符合私有臨時檔命名格式的 abandoned upload temp；GC API 僅由 admin 驗證，且只移除超過保留期限、未登錄、未被目前 upload 使用的 blob。重複 GC 冪等。Registry 中所有 artifact 均保留，因此仍被 Job/Checkpoint/Receipt/Publication 關聯的內容不會被 GC 刪除。
- Artifact 隔離測試已涵蓋同 SHA 並行上傳、32-byte 測試 quota、1 GiB quota 邊界（使用 sparse logical file，不消耗 1 GiB 實體空間）、GC 保留已登錄 blob、清除舊 temp 與重複 GC。磁碟真正 ENOSPC 故障注入尚未執行。
- Coordinator CSV 匯出改為 SQLite read transaction，讓分頁讀取使用同一一致性 snapshot。
- `bbc-pipeline-v1` CSV API 輸出恢復舊七欄順序與欄位，遷移列沿用歷史 CSV 欄值；Coordinator 尚未 reconciliation 的列輸出 `RECONCILIATION_REQUIRED`，並在 notes 保留舊 status，避免把歷史 Firebase 狀態冒充中央完成狀態。
- 新增 `scripts/bbc-migration-rehearsal.mjs`：預設 dry-run，以 SQLite online backup 取得一致性 ledger，再逐一穩定檢查 CSV/links；產生私有 snapshot、manifest 與差異報告。Apply 模式使用穩定 `bbc-{video_id}` job key、API batch idempotency、增量去重、衝突跳過、歷史 checkpoint/event metadata 保存、路徑重映射、completion fail-closed，且不上傳媒體。Apply 必須明確 `--apply`、HTTPS/loopback 及受限 worker/admin credentials，並要求完成後撤銷 migration worker。尚未對 VPS 執行 Apply。
- 備份腳本已增補 SQLite online backup、全 artifact directory、SHA-256 manifest、verify-backup、14 日本機 retention 及可選 rclone offsite copy；新增 restore script 會檢查 tar 路徑、manifest、資料庫與 artifact hashes，並只還原到不存在的新目錄。驗證器由指定 Docker Image 執行以支援 VPS 操作。實際 bundle/restore drill 尚未執行。
- 新增 `docker-compose.migration-rehearsal.yml`，採獨立 loopback port、container、SQLite/artifact named volumes、CPU/RAM/PID limits、healthcheck、read-only rootfs、log rotation；未加入 Caddy/public network 或 Firebase publisher credential。
- ELP hook 由 `git rev-parse --show-toplevel` 解析當前 worktree，保留 pinned gate runner/hash、Dart package config hash 和完整架構審核。原兩項 staged 測試修改由正常 hook 通過並提交 `7979213`。

## BBC 唯讀來源快照

`bbc-migration-rehearsal.mjs` 最近 dry-run：`6a8cb1d2-48f2-4636-a58f-03e81d1fdf42`，UTC `2026-12-05T07:13:38.743Z`。SQLite `integrity_check=ok`。

| 來源 | 數量 / 容量 |
|---|---:|
| SQLite jobs | 238 |
| SQLite events | 4,159 |
| SQLite：COMPLETED / REVIEW_REQUIRED / RUNNING / PENDING | 141 / 89 / 5 / 3 |
| 有效 lease（快照時間） | 5 個 jobs / 5 個 worker identities |
| 非空 checkpoint | 238 |
| `BBCNews_progress.csv` | 228 rows，7 欄：index、video_id、url、audio、subtitle、status、notes |
| `BBCNews_links.txt` | 15,729 個唯一 video IDs |
| ID union / migration candidates | 15,739 |
| CSV-only / Ledger-only / Link-only | 0 / 10 / 15,501 |
| CSV Firebase_VERIFIED 對應 Ledger COMPLETED | 141 |
| COMPLETED 缺少 Firebase VERIFIED | 0 |
| Firebase VERIFIED 但非 COMPLETED | 0 |
| media / subtitle / learning JSON 引用數 | 235 / 228 / 223 |
| media / subtitle / learning JSON bytes | 3,618,368,272 / 7,050,064 / 32,880,533 |
| 上述三類路徑失聯 | 0 |

SQLite 以 SQLite online backup 建立；CSV 與 links 各自於複製前後檢查 size/mtime。三個來源不能保證同一原子瞬間，因此報告保留此時間偏差。Artifact bytes 以 `stat` 盤點，未讀取音訊內容。Workers 在盤點期間持續執行；不同快照的 event count、CSV size 與 job 狀態會變動，不可將本節數字當成之後切換時的最後快照。

## VPS / Build 現況

- 已透過專用 key 的實際私鑰檔完成 SSH 唯讀連線；`~/.ssh/codepilot-vps` 本身是目錄，私鑰位於其子目錄，未輸出或複製秘密。
- VPS 為 2 vCPU、3.7 GiB RAM、根磁碟 38 GiB（約 19 GiB 可用、約 51% 已用）；Coordinator 原 staging 限額為 0.25 CPU / 256 MiB。
- VPS 現有 Coordinator 為 `migration-workflow-coordinator`，其 SQLite volume 為既有 `migration_workflow_coordinator_data`。其他既有容器只做唯讀盤點，未停止或修改。
- 本機 Docker daemon 現在可用；`13166b1` runtime code 已成功建置 `linux/amd64` image，digest `sha256:bb9c7a16e0cf50e971147f712011a57d1ddccb767ed4bfdd39b5acaaf68a94fc`。此 digest 尚未包含後續 CSV compatibility code。隔離 VPS Migration Rehearsal、Backup/Restore 與 Rollback 尚待執行。隔離部署不得掛載上述既有 Coordinator volume，並使用獨立 loopback port、volume 和 credentials。
- 不得把此階段的 migration candidates 接到正式 Worker；所有匯入起始為 PENDING，且 checkpoint 標記 `reconciliation_required`，絕不由 CSV 或歷史狀態直接宣告完成。

## ELP 現況與限制

- ELP worktree `feat/immutable-learning-publication-v1` 原 staged 的兩項 test-only 調整已正常提交 `7979213`；目前無其餘未提交修改。
- hook 修正位於 owner 安裝的 `.git/hooks/pre-commit`，不屬於 ELP tracked source tree；仍保留 governance runner 雜湊與架構 gate。提交結果為 `SKIPPED_NO_DART_CHANGE`，因變更只觸及 tests。
- ELP full Flutter suite 已知有 `progressive_workspace_test.dart` 三項既有失敗；之前獨立重現。ELP dev `npm audit` 仍有既知 advisories（7 critical、13 high、15 moderate）；本次沒有修改 ELP 依賴或其 immutable publication 實作。
- 前次 Codex thread inventory 未見其他正在執行 ELP Immutable Publication 的 Agent；此為當時的 task inventory，不保證其他外部環境的工作狀態。

## 尚未驗收 / Cutover Blockers

- Backup bundle 的 manifest/hash/retention、離機副本與獨立還原演練。
- Artifact 物理磁碟 ENOSPC/恢復、真實容量負載、具備完整清除政策的資料庫 artifact retention；目前 GC 僅清理未登錄孤兒檔，不刪已登錄歷史產物。
- 具獨立 volume 的 VPS rehearsal Coordinator、真實 API 匯入/重複匯入/中斷續傳、故障重啟、回滾、health/readiness 與資源前後比較。
- Migration 將歷史 artifact bytes/quality receipts 轉為 Coordinator 原生 refs 的遠端驗收。當前工具保存歷史 checkpoint/event provenance 與 hash/檔名參照，不宣稱實際媒體或 Firebase receipt 已遷移；不會批量搬運 3.6 GB 音訊。
- 既有正式 Staging API 只可透過 SSH loopback 連線；新 rehearsal 必須與其 DB、artifact volume、worker credentials 隔離。
- 正式最後一致性快照、全量/增量差異對比、Maintenance Mode/Safe Drain、權威切換、正式 Worker/credential/Publisher 交接全部只寫演練程序；Phase 5 不執行 Production Cutover。
- Windows 實機驗收延期。

## Rollback 原則

1. Staging rehearsal 使用獨立的 image tag、service/container、loopback port、SQLite volume、artifact volume 與 secrets 檔；rollback 僅停止該 rehearsal container，再以記錄的 prior image 指向同一 rehearsal volume。
2. 若 schema 新版不向後相容，先在空白的 rehearsal volume 以已驗證 backup restore，確認 integrity、job/checkpoint/artifact readback，再啟動舊 image；不得讓舊 image 直接讀取不相容 schema。
3. 保留 backup archive、manifest、Git revision、image digest 與 schema version 對照。正式切換日若 Firebase 已發布，rollback 必須先 reconcile Firebase manifest/readback，禁止只還原 SQLite 並覆蓋或遺失較新發布。
4. 本節目前是程序原則，尚未實際完成 VPS rollback rehearsal。
