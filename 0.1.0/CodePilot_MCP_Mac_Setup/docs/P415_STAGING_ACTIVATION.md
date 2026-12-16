
# P4.1.5 短片 Staging 啟用契約

Windows 封存與 Owner 信任欄位使用 [P4.1.6 Windows Staging Runtime](P416_WINDOWS_STAGING.md)。

預設關閉。獨立驗收前保留 `executionEnabled=false`，不安裝 `credentials/p415-live-grant.json`，不安排 08:00，不呼叫真正 Codex。Scheduled Remote Publisher 持續停用。

## 預算及品質

只接受既有 Owner 綁定的 Plus、`p414-pm-short-single-chunk-20261212`、24,000 Raw/次、72,000 Raw/單片、每日一部、最多三次、同時一個模型、首次兩窗都至少 20%、各窗剩餘 10% 停止、額外費用 0。核算 Raw = Input + Output，Cached Input 包在 Input 內。實際超出目標後停止新增模型工作，保留原始收據、領據、Checkpoint 和 UNKNOWN。

Native Driver 透過既有 YouTube 及 V3 操作處理本地來源。只採核准來源的同日公開短片與肯定可重用的授權 metadata，完整重取來源時間證據後才下載。缺實際時間或權利資訊時不補歷史影片。第一個模型意圖在 TRANSCRIPTION 審查所有逐字稿分段及官方字幕樣本，同時提交雙語草稿。第二個意圖審查既有 V3 比對的各 cue、gap 與來源。第三個意圖只處理單一 ELP chunk，逐項留下 AI 教材審查，之後由原 Kit 組裝與驗證、由 ELP Dart VM 再核對相同字幕與教材雜湊。人工／獨立驗收仍有獨立紀錄；任何資料、品質或額度不足，保留 Checkpoint，拒絕強行完成或補第四次。

## 簽署及操作

1. Luna 先驗證候選 Commit、驗收 ZIP、Driver SHA、Native receipt、Worker 路由、同一 Plus 帳號與兩窗、費用設定和 Native Scratch ACL。Scratch 為 `LOCALAPPDATA/CodePilotStaging/<instance>/native-scratch`，與已驗收媒體 Native 執行權限一致。使用中央既有 Worker 註冊及專屬 credential。
2. 從固定候選建立獨立 Windows 執行樹。使用 `node scripts/p415-build-runtime-manifest.mjs <absolute-runtime-root> <full-commit> <absolute-owner-dir/Runtime-Manifest.json>` 封存。須含 Windows 原生 SQLite addon。獨立核對 Runtime 依賴、檔案唯讀與信任來源，保存 manifest 原始雜湊。
3. Owner 以獨立受控位置產生或持有 Ed25519 金鑰。以獨立確認的公鑰雜湊和固定候選作 trust anchor。私鑰留在 Owner 位置，Worker 只讀公鑰。Signed body 綁定 Owner、Plus Provider／Usage Account、Instance、Candidate、CLI／Node／Driver、Native receipt、Tool 和 runtime digests、Skill／Kit、核准預算、單一 Business Date、期限和零額外費用。以 `scripts/p415-owner-sign-activation.mjs` 產生獨立 review artifact，由 Owner 審核。
4. 只在 PM 和 Luna 核准後將已驗證授權放入 Staging 所需位置，以既有 `p41-local-staging.mjs <staging-root> --activation-trust <owner-trust-json> <pinned-sha256>` 操作。每個輪詢及模型派送前重驗簽章、期限、Owner Grant、當下 Lease／Fence；替換啟用檔使既有 Worker 停止。
5. 關閉任務或撤回時，移除啟用檔並停止專屬 Worker。保留資料庫與 Checkpoint。UNKNOWN 暫停，不重派，同一內容最多認列一個私有暫存回執。不要直接切換旗標、啟用遠端 Publisher 或改動正式服務。
