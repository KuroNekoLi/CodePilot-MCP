# P4.1.7 Windows Principal Boundary

Coordinator 與 Owner 端保留 SQLite、唯一 Timer、Lease／Fence、Budget Ledger、正式品質閘與 Private Vault。Windows Worker 只處理 Driver、Provider 與必要的工件運算。現有 Worker enrollment 照常成為 Coordinator 憑證來源。Worker 僅能透過已驗證的 loopback 通道取得當前工作 Checkpoint 內的 Artifact。Channel 不保存工作，無獨立佇列或排程。

## Host 配置

- 建立專屬 Windows 本機標準帳戶。以 Task Scheduler 的 Password 登入及 LeastPrivilege 啟動；正式啟用前用按需工作驗收。只有主機生命週期需要作業系統觸發器，業務時間由 Coordinator 控制。由 Windows 安全視窗接收密碼。 [Microsoft Task Scheduler](https://learn.microsoft.com/windows/win32/api/taskschd/ne-taskschd-task_logon_type)
- Owner 封存完整 Runtime，安裝目錄、父目錄及 Owner control 只授予 Worker Read／Execute。Coordinator 管理憑證、其他 Worker 憑證、私鑰、資料庫與私有發布 Vault 置於 Owner 權限範圍。Worker Credential 置於 Worker 可讀的受控路徑，Worker profile/scratch 屬於該 Worker。
- `p417-worker-binding.json` 固定 instance、雙方 Windows SID、Runtime/信任檔、Node/Python 路徑及 SHA-256、Worker Credential 路徑、專屬 CODEX_HOME 與 Scratch。在 Owner 指定的 Grant 中綁定其 `workerBindingSha256`。Worker Task 指向 Owner 封存的 `p417-dedicated-worker.mjs`、binding 路徑及 binding SHA-256。Owner 保護 Task action 與參數。Native helper 檢核 Node 的實際程序 Token。Worker 必須是 Batch 或 Service logon，與 Coordinator SID 不同，無 Administrators 群組且未提升。
- 資料傳輸在 127.0.0.1:18742，使用既有 Worker 憑證的雙向 challenge。Coordinator 每次模型派送在既有持久化 Intent 之下驗證 Grant、Lease 與 Fence，該次授權只能用一次。斷線保留原 UNKNOWN 與既有記帳語意。Owner 的 Private Vault 保持獨立於 Worker Scratch。
- Provider 使用專屬 Windows 帳戶的 CODEX_HOME。該帳戶須完成官方 Login 與同帳號驗證後才能通過 Owner Grant。既有帳戶的登入憑證由原身分保管。

## Runtime 與欄位規則

Runtime Manifest 的 inventory 掃描安裝樹所有檔案，完整比較來源、位元與實際選用的 SQLite loader。外部固定工具由 Native receipt、工具摘要及 Owner Grant 維護。不同於之前核對執行路徑子集的做法，新增執行樹根層的非預期檔案也會拒絕。驗收時需將 Evidence、Credential、信任檔與 Runtime Manifest 放在安裝樹外。

同一個專屬離線 Task 可進行 Worker Token／OS DACL probe 與 BBC 兩條測試路由。離線工作使用 `p417-qualification-worker.mjs`，正式入口另用 `p417-dedicated-worker.mjs`。報告只記錄 Token 身分、操作是否成功與 Win32 拒絕碼，不讀出測試金鑰或 Credential 內容。正式啟用須由 Owner 完成授權及獨立驗收。
