# Workflow Coordinator V1 — Phase 4B/5 Progress

日期：2026-12-05。分支：`codex/workflow-coordinator-v1`。Phase 4B/5 尚未完成；本文件區分已驗證與待驗證項目。

## 已完成

- Coordinator artifact PUT 使用同目錄 hard-link create-if-absent，避免並行相同 SHA 寫入以 `rename` 覆蓋已存在內容；拒絕覆寫時會驗證既有 bytes 的 SHA-256 與大小。
- Coordinator 啟動時清除超過一小時、符合私有臨時檔命名格式的 abandoned upload temp；GC API 僅由 admin 驗證，且只移除超過保留期限、未登錄、未被目前 upload 使用的 blob。重複 GC 冪等。Registry 中所有 artifact 均保留，因此仍被 Job/Checkpoint/Receipt/Publication 關聯的內容不會被 GC 刪除。
- Artifact 測試已涵蓋同 SHA 並行上傳、GC 保留已登錄 blob、清除舊 temp 與重複 GC。VPS 隔離 quota Coordinator 實際配置 1 GiB，使用 sparse 1 GiB file 驗證真實 API 的下一個 upload 回 413 `COORDINATOR_ARTIFACT_QUOTA_EXCEEDED`；sparse file allocated blocks 為 0，測試專用 volume 已刪除。磁碟真正 ENOSPC 故障注入尚未執行。
- Coordinator CSV 匯出改為 SQLite read transaction，讓分頁讀取使用同一一致性 snapshot。
- `bbc-pipeline-v1` CSV API 輸出恢復舊七欄順序與欄位，遷移列沿用歷史 CSV 欄值；Coordinator 尚未 reconciliation 的列輸出 `RECONCILIATION_REQUIRED`，並在 notes 保留舊 status，避免把歷史 Firebase 狀態冒充中央完成狀態。
- 新增 `scripts/bbc-migration-rehearsal.mjs`：預設 dry-run，以 SQLite online backup 取得一致性 ledger，再逐一穩定檢查 CSV/links；產生私有 snapshot、manifest 與差異報告。Apply 模式使用穩定 `bbc-{video_id}` job key、API batch idempotency、增量去重、衝突跳過、歷史 checkpoint/event metadata 保存、路徑重映射、completion fail-closed，且不上傳媒體。已從 Mac 經 SSH tunnel 對隔離 VPS API 完成兩次 Apply：首次匯入 15,739 筆；第二次新增 0、同源既有 15,724、偵測 15 筆來源變動衝突並保留 VPS 原列；兩次 migration worker 均撤銷。
- 備份腳本使用 SQLite online backup、完整 artifact directory、SHA-256 manifest、隔離 Image 驗證、14 日本機 retention 及可選 rclone offsite copy；restore script 驗證 tar path、manifest、資料庫與 artifact hashes，僅還原至新目錄。VPS archive `coordinator-20261205T092607Z.tar.gz`（7,098,827 bytes）及 restore 均通過；manifest 僅含 SQLite 與 2 個 artifact blob，sidecar 已排除。Restore copy 以現版與舊 Phase 4A Image 啟動並驗證 API readback。
- 新增 `docker-compose.migration-rehearsal.yml`，採獨立 loopback port、container、SQLite/artifact named volumes、CPU/RAM/PID limits、healthcheck、read-only rootfs、log rotation；未加入 Caddy/public network 或 Firebase publisher credential。VPS 上另外修正新 artifact volume 的 node ownership，API upload/readback 現已通過。
- ELP hook 由 `git rev-parse --show-toplevel` 解析當前 worktree，保留 pinned gate runner/hash、Dart package config hash 和完整架構審核。原兩項 staged 測試修改由正常 hook 通過並提交 `7979213`。

## BBC 唯讀來源快照

`bbc-migration-rehearsal.mjs` 最新一致性來源快照：`1b7e1cbe-c289-4e2c-a6f8-92f7dc7b9b0a`，UTC 約 `2026-12-05T07:49Z`。另外在 `2026-12-05T07:50:47Z` 對 SQLite online backup 再做唯讀統計；`integrity_check=ok`。

| 來源 | 數量 / 容量 |
|---|---:|
| SQLite jobs | 238 |
| SQLite events | 4,359（migration snapshot）；4,369（07:50 唯讀統計） |
| SQLite：COMPLETED / REVIEW_REQUIRED / RUNNING / PENDING / RETRYABLE | 142 / 90 / 5 / 1 / 0（07:50 唯讀統計） |
| 有效 lease（07:50 快照時間） | 5 個 jobs / 5 個 worker identities |
| 非空 checkpoint | 238 |
| `BBCNews_progress.csv` | 228 rows，231,261 bytes，7 欄：index、video_id、url、audio、subtitle、status、notes |
| `BBCNews_links.txt` | 15,729 個唯一 video IDs，692,076 bytes |
| ID union / migration candidates | 15,739 |
| CSV-only / Ledger-only / Link-only | 0 / 10 / 15,501 |
| CSV Firebase_VERIFIED 對應 Ledger COMPLETED | 142（Firebase sync status `VERIFIED`；quality review `PASSED`） |
| COMPLETED 缺少 Firebase VERIFIED | 0 |
| Firebase VERIFIED 但非 COMPLETED | 0 |
| Checkpoint 有 ASR evidence、subtitle candidate、bilingual artifact、semantic receipt、ELP kit candidate、native receipt、PUBLISHED_L5 標記的 jobs（依 checkpoint key/marker 統計） | 35 / 13 / 34 / 1 / 4 / 11 / 28 |
| media / subtitle / learning JSON 引用數 | 237 / 228 / 223 |
| media / subtitle / learning JSON bytes | 3,642,223,540 / 7,050,088 / 32,880,579 |
| 上述三類路徑失聯 | 0 |
| SQLite 額外歷史資料表 | 無；僅 `bbc_pipeline_jobs` 與 `bbc_pipeline_events`，上述 receipt/候選計數來自 checkpoint metadata，不代表已轉成 Coordinator 原生 receipt rows |

SQLite 以 SQLite online backup 建立；CSV 與 links 各自於複製前後檢查 size/mtime。三個來源不能保證同一原子瞬間，因此報告保留此時間偏差。Artifact bytes 以 `stat` 盤點，未讀取音訊內容。Workers 在盤點期間持續執行；不同快照的 event count、CSV size 與 job 狀態會變動，不可將本節數字當成之後切換時的最後快照。

## VPS / Build 現況

- 已透過專用 key 的實際私鑰檔完成 SSH 唯讀連線；`~/.ssh/codepilot-vps` 本身是目錄，私鑰位於其子目錄，未輸出或複製秘密。
- VPS 為 2 vCPU、3.7 GiB RAM、根磁碟 38 GiB（約 19 GiB 可用、約 51% 已用）；Coordinator 原 staging 限額為 0.25 CPU / 256 MiB。
- VPS 現有 Coordinator 為 `migration-workflow-coordinator`，其 SQLite volume 為既有 `migration_workflow_coordinator_data`。其他既有容器只做唯讀盤點，未停止或修改。
- 最終 Image 以 `linux/amd64` buildx 實際建置，`org.opencontainers.image.revision=64028b357c659416dace25e45dcbe30fe726cb18`，tag `codepilot/workflow-coordinator:phase4b-64028b3`，manifest/Image ID `sha256:5ef02ea48e96891b8d9e29663113c6e4e4cc864707028fd4824b95f52479584c`。Docker build npm audit `found 0 vulnerabilities`；VPS Image inspect revision、platform 與 digest 均一致。Image 建置對應 code commit `64028b3`，其後只修改驗收文件。
- VPS service/container `migration-workflow-coordinator-rehearsal` 使用最終 Image，僅綁定 `127.0.0.1:18091`，經 SSH tunnel 從 Mac 驗收。獨立 named volumes：`migration_workflow_coordinator_rehearsal_data`、`migration_workflow_coordinator_rehearsal_artifacts`；health/readiness `ok/ready`、schema 2；限制 0.25 CPU、256 MiB RAM、64 PIDs、read-only rootfs、log rotation 10 MiB × 3；未設定 Publisher/Firebase target。SQLite、Dashboard 與 API 未公開網路暴露。以新 image 和全新 named volumes 驗證兩個資料目錄為 `node:node`，健康啟動後已刪除測試 volumes。
- 最終資源讀值：2 vCPU、3.7 GiB RAM，used 約 2.5 GiB、available 約 1.2 GiB；根磁碟 38 GiB，used 顯示 20 GiB、available 19 GiB（52%）。部署前讀值約 used 2.5 GiB、available 1.2 GiB、disk used 19 GiB/available 19 GiB；`df -h` 為四捨五入，不是精確位元組比較。Quota 測試 sparse file 實際 allocated blocks 為 0 並已刪除。
- 部署前後其他既有容器持續執行：`migration-workflow-coordinator`、dictionary API、MySQL、linlinews、TWSE strategy、Caddy、fulltext RSS；沒有停止、重建、重設 volume 或更改其設定。既有 Coordinator health 為 healthy。
- 不得把此階段的 migration candidates 接到正式 Worker；所有匯入起始為 PENDING，且 checkpoint 標記 `reconciliation_required`，絕不由 CSV 或歷史狀態直接宣告完成。

## ELP 現況與限制

- ELP worktree `feat/immutable-learning-publication-v1` 原 staged 的兩項 test-only 調整已正常提交 `7979213`；目前無其餘未提交修改。
- hook 修正位於 owner 安裝的 `.git/hooks/pre-commit`，不屬於 ELP tracked source tree；仍保留 governance runner 雜湊與架構 gate。提交結果為 `SKIPPED_NO_DART_CHANGE`，因變更只觸及 tests。
- ELP full Flutter suite 已知有 `progressive_workspace_test.dart` 三項既有失敗；之前獨立重現。ELP dev `npm audit` 仍有既知 advisories（7 critical、13 high、15 moderate）；本次沒有修改 ELP 依賴或其 immutable publication 實作。
- 本次確認 ELP Immutable worktree `/Users/linli/AndroidStudioProjects/ELP-Immutable-Learning-V1` branch `feat/immutable-learning-publication-v1`、HEAD `7979213e8ba63f2d46817c6e1a16e35648876da9`，working tree clean；指定 ELP checkout `/Users/linli/AndroidStudioProjects/english_learning_player` branch `main`、HEAD `685a349`，working tree clean。owner hook 已依 worktree root 解析 HEAD，並保留 pinned gate checks。最近的 Codex thread inventory 未見執行中的 ELP Immutable Publication task；本次未修改 ELP。
- `progressive_workspace_test.dart` 三項失敗與 ELP dev audit findings 取自此前相同 Immutable worktree 的驗收紀錄，本階段未重跑 ELP Flutter/npm suite；需在專門 ELP 驗收階段重新確認。

## 尚未驗收 / Cutover Blockers

- 離機副本未配置，因未提供/核准 offsite remote；VPS 同機 14 日 retention 不能涵蓋整機故障。
- 磁碟物理 ENOSPC、SIGKILL 中斷上傳恢復與正式高負載保留時間仍未驗收。GC 僅清理未登錄孤兒檔，不刪已登錄歷史產物；artifact quota 是 1 GiB，達上限前需另定經核准的歸檔/擴容政策。
- 歷史 checkpoint/event metadata 已遠端保存；不包含媒體 bytes，也沒有把舊 ASR/subtitle/native/Firebase receipts 轉成 Coordinator 原生 quality receipt/artifact reference。不得把此 rehearsal 描述成品質證據或 Firebase publication 已完整遷移。
- Migration 中斷程序由穩定 key、idempotency batch 與 target scan 支援，但未透過強制終止一個進行中 Apply 再續跑的方式驗收；重跑遇到 15 筆來源變動時已正確回報 conflict，未覆寫既有 snapshot。
- Staging 僅經 SSH loopback tunnel 提供，不接 Caddy/公網；Firebase Publisher 未配置，沒有真實 Firebase/Staging IAM 驗收。
- 正式最後一致性快照、全量/增量差異對比、Maintenance Mode/Safe Drain、權威切換、正式 Worker/credential/Publisher 交接全部只寫演練程序；Phase 5 不執行 Production Cutover。
- Windows 實機驗收延期。

## Rollback 原則

1. Staging rehearsal 使用獨立的 image tag、service/container、loopback port、SQLite volume、artifact volume 與 secrets 檔；rollback 僅停止該 rehearsal container，再以記錄的 prior image 指向同一 rehearsal volume。
2. 若 schema 新版不向後相容，先在空白的 rehearsal volume 以已驗證 backup restore，確認 integrity、job/checkpoint/artifact readback，再啟動舊 image；不得讓舊 image 直接讀取不相容 schema。
3. 保留 backup archive、manifest、Git revision、image digest 與 schema version 對照。正式切換日若 Firebase 已發布，rollback 必須先 reconcile Firebase manifest/readback，禁止只還原 SQLite 並覆蓋或遺失較新發布。
4. 已在獨立 restore copy 以 Phase 4A Image `codepilot/workflow-coordinator:phase4a-finalization`（revision `c4a7f1d4bf1d2750ad4f462c6928eb777c55638b`）實際回退；Health/Readiness schema 2、遷移 Job/checkpoint、已註冊 artifact 的 API SHA-256 readback 均通過。主 rehearsal container 維持最終 revision `64028b3`。

## Staging 操作與回退步驟

1. 連線只經 SSH tunnel：`ssh -i ~/.ssh/codepilot-vps/<專用 key 檔> -L 18091:127.0.0.1:18091 ubuntu@15.235.244.186`；不要對外開放 18091/18092。
2. 部署只操作 `/opt/migration/apps/workflow-coordinator-migration-rehearsal/compose.yml` 與 rehearsal 專用 `.env`。更新 Image 後先 `docker compose ... up -d --no-deps`，確認 `/healthz`、`/readyz`、API readback、volumes 與其他容器狀態。
3. 回退時以 rehearsal 專用 compose project `stop` 該 service，將其 `.env` image tag 改為已在 VPS 驗證的 `codepilot/workflow-coordinator:phase4a-finalization`，再以同一 rehearsal volumes `up -d --no-deps --force-recreate`；不得 `down -v`。驗證失敗時停止該 container，先用 `restore-coordinator.sh` 還原到新的隔離目錄，再由新目錄掛載啟動。
4. 目前 backup 保留 14 日但僅在同一 VPS；整機故障仍會同時失去部署與備份，正式切換前必須配置並實測受權的 offsite copy。

## VPS API 驗收結果

- Health/readiness：HTTP 200；`schema_version=2`。Worker registration、capability registration、heartbeat、job create、雙 Worker 同時 claim（僅一方得 lease）、lease renewal、checkpoint write/read、artifact upload/duplicate upload/download SHA-256 均透過 Mac→SSH tunnel→VPS 真實 API 驗證。
- Lease expiration：30 秒 lease 到期後由 claim 請求標記 `RETRYABLE`，按 backoff 後新 Worker 以 fencing token 2 取得工作；舊 token checkpoint 回 HTTP 409。Worker credential revoke 後 API 回 HTTP 401。
- Legacy CSV export：真實 VPS API 回 HTTP 200、UTF-8 content type、七欄標頭；遷移資料 export 約 2.82 MB。
- GC fault injection：獨立測試 orphan 27 bytes、mtime > 1 小時，preview 精準列入 1 件，GC 刪除 1 件；已註冊 artifact 未被列入且 GC 後透過 API 仍可 SHA-256 readback。
- Restart：主 rehearsal container restart 後仍 ready；15,739 筆 BBC jobs、checkpoint 與 artifact ref/content 均保留。其他既有服務保持運行。
- Backup/restore：SQLite online backup、manifest hash、獨立新目錄 restore、SQLite integrity `ok`，2 個註冊 artifacts/2 個 hash 通過；以 restore data 啟動現版與 Phase 4A Image 均 schema 2 ready，舊版 Image 可讀 Job/checkpoint/artifact 並通過 artifact hash readback。此演練使用同一 VPS，不等於離機災難復原。
