# P4.2.4 發布權威與 durable Credit ADR

狀態為提案，供 PM 裁決。發布時間沿用已核准的 Firestore Publication Decision 邏輯建立時刻。Catalog 可見性、獨立讀回和認列時刻維持各自的證據要求。

## 現況與阻斷

- Coordinator server 的 `COORDINATOR_SCHEDULER_SYNTHETIC_ONLY` 禁止混用現行 Scheduler 與遠端 Publisher 設定。Owner Cancel 目前進入 `executeSchedulerControl` 的 SQLite 交易，Grant／Revoke、I03 Permit、Lease／Fence 及 Manual Demand 也由本地路徑套用。遠端 `openScheduledPublication` 則以 Firestore Scope 前置條件排序獨立的授權狀態。
- 把本地取消提交後再送 Firestore，會留下 Worker 仍能使用舊遠端 Scope 的時間窗。先遠端、後本地的寫入也需要可恢復的命令收據，才能區分已生效、拒絕與回應遺失並安全重試。逐次重讀與重試無法建立過去命令和遠端決定的共同順序。
- `acceptCatalog` 在 SQLite 交易內依賴 `catalogReader.isCurrent` 的同步合成判定，再記入 `RECORD_RECEIPT`。遠端 Catalog Revision 可在最後一次 Firestore 讀取之後、SQLite 交易提交之前更新。即使當次兩次遠端讀取同版、內容正確且讀回少於 30 秒，也仍存在此 TOCTOU 交錯。
- P4.2.4 已在隔離 Emulator 觀察到真正的 Functions Inbox 事件、Catalog V3 更新、同 Inbox 再觸發與獨立教材讀回。這份證據支持投影與讀者路徑。兩庫認列與命令排序仍受上述邊界限制。

檢視入口為 `src/coordinator/server.ts` 的 Synthetic guard、`src/coordinator/store.ts` 的 `executeSchedulerControl`、`src/coordinator/publisher-effect.ts` 的 `acceptCatalog`，以及 ELP 的 `sync-v3-publication-inbox.cjs`。

## 最小調整

1. 讓既有 Coordinator 的發布相關命令以同一 Firestore Scope 作為權威。沿用既有 Owner／Worker 認證、命令輸入、Scheduler policy、Lease／Fence 及 Permit，並由 Coordinator 在回覆前核對 Firestore 同一 CAS 提交中的命令收據。收據綁定請求 ID、主體、命令雜湊及 Scope 版本。同 ID 重播只讀取既有結果。回應遺失期間以權威收據恢復；SQLite 僅接收可重放的工作狀態投影。
2. 將 Grant、Cancel、Lease／Fence、Permit、Manual Demand 同遠端 Dispatch 串入這個 Scope 的版本順序。Manual Demand 在接受手動進入前設置，待綁定代數的手動工作狀態可確認已排空後釋放。未解的命令狀態保持排程 fail-closed。現有決定、容量槽、教材唯一鍵及唯一 Debit 契約沿用。
3. 讓 Coordinator 提交 Catalog 認列時，在同一 Firestore 交易檢查 Publication Decision／Debit、完整綁定、Reader Fence、Readback 觀測錨點、Catalog Manifest／Revision 與目標 Inbox／Partition 的受驗版本。相同 Publication 使用唯一認列索引。由 Coordinator 持久提交的認列記錄提供獨立的 `acceptedAt`。該欄位與 Publication Decision 建立時刻分開保存，且可在 ACK Lost 後讀回。
4. 待 PM 確認 `acceptedAt` 的持久化落點後，以認列記錄的服務端建立時刻檢查讀回 30 秒時效與原有截止。讀回觀測錨點在讀取前由同一權威提供，讓耗時按保守上界驗證。逾期由既有 Credit／LATE 規則分類。對時效不合格的認列嘗試留存結果，只有在權威可確認無 Credit 時才可重新獨立讀回。SQLite 在收到權威收據後以既有 Scheduler 狀態記錄 Credit 投影，結案時需核對收據。
5. 在資格驗收通過以前保留現行 guard。以同一無教材 ID 驗失效先行與合法提交先行、跨日、最後一格容量、Revision 競爭、Reader Fence、I05、ACK Lost、Restart、Replay。採用同一素材、Decision、Debit、Catalog 與 Credit 的端到端收據。

## PM 裁決

請確認 Coordinator 在同一 Firestore database 持久提交的 Catalog 認列收據可作為 `acceptedAt` 的正式儲存點，SQLite 保留目前工作狀態與可重播投影。這項變更需要完成現有命令入口接線和實際競爭驗收。若維持 SQLite 作為唯一正本，當前跨庫路徑無法對 Catalog Revision 提供所需的認列 CAS，遠端排程發布維持 HOLD。
