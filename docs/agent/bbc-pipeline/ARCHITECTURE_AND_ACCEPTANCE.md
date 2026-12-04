# BBC News Pipeline — 架構與驗收契約

版本：0.1.0（實作中）  
更新：2026-12-03

## 執行分工

CodePilot MCP 的 `bbc_news_pipeline` 工具保存 Video ID 任務、事件、租約與 checkpoint，並載入 `skills/bbc-news-pipeline/SKILL.md`。目前語意工作（分類、逐段英文校訂、繁中翻譯、教材撰寫及第二次完整校閱）交由當前 ChatGPT Agent 執行；Stage 只有在對應輸出及驗收證據已存在後才可 checkpoint。SQLite 是執行狀態庫，不是英文學習教材庫。iCloud「英文學習」仍為教材唯一真實來源。

## Stage I/O、完成條件與主要失敗處理

| Stage | Input → Output | 完成/品質條件 | 暫停與恢復 |
|---|---|---|---|
| Discovery | YouTube channel + BBC ledgers + local Video IDs → 去重任務 | Video ID、標題、來源網址落入 SQLite；舊未完成項優先 | 網路/yt-dlp 故障保留佇列；下次重新 discovery |
| Download | claimed Video ID → `youtube-download` per-job 暫存媒體 + SHA-256 | 使用既有 download Skill/script、全片 decode、長度與 Video ID 驗證；不另要求權利依據網址 | 暫時網路/工具錯誤 RETRYABLE；只在明確執行/重試 BBC 流程時啟動；不得繞過 DRM、付費牆或下載使用者無權下載的媒體 |
| Classification | 標題、說明、影片/字幕內容、即時資料夾清單 → 分類決策 | 依內容選既有繁中資料夾；必要時記錄新分類理由 | 需完整字幕的判斷留在 Agent；不確定則 REVIEW_REQUIRED |
| Transcription | 驗收媒體 → 原始逐字稿、時間戳、語言與模型記錄 | 覆蓋全片；檢視頭尾、長空白、重複/幻覺、漏句、外語段 | 工具/模型中斷 RETRYABLE；未知語音 REVIEW_REQUIRED |
| Subtitle Generation | 完整逐字稿 + 語言區段 → 雙語 SRT 候選 | cue 結構及時間合理；英文/中文一一對齊 | Agent 可從 checkpoint 接續；原始候選留在私有暫存 |
| Subtitle Review | 全文候選 + 上下文/音訊 → 最終雙語 SRT + 審閱記錄 | 完整英文校訂、繁中精修、再一次全文語言審閱；疑義有記錄 | 未完成人工語意工作為 REVIEW_REQUIRED；不以 schema 代替校閱 |
| Learning Content Generation | 通過校訂的 SRT → `.learning.json` 草稿 | 使用 ELP Kit v1.2；逐 chunk 語意撰寫及第二次教材校閱 | Kit preflight blocked 時停止；保留 Kit 工作目錄，不重用不同版本工作 |
| Content Validation | 最終 SRT + Kit sidecar + 媒體 → gate 報告 | Schema、SHA-256、UTF-16 offsets、cue anchors、素材一致性均通過 | SRT/Schema/媒體變更標記下游 STALE |
| Local Publication | 驗收完的媒體/SRT/sidecar → 單一正式分類目錄 | atomic publication、同 Video ID、hash 不變、無不同內容覆寫 | iCloud placeholder 或來源競爭時停止；僅完成後更新 BBC ledger |
| Firebase Synchronization | 已校閱 receipt + 本機完整檔案 + 固定 Firebase Project/Bucket + 單一 configured Owner UID + Google ADC → ELP current objects/index | 依 ELP media asset/material/subtitle track/learning current/libraryChanges schema 增量同步；同 hash 略過；依序上傳並回讀 Storage bytes 與 Firestore indexes | ADC/IAM、傳輸、競爭或 readback 失敗保留 retryable；不做遠端刪除；服務端 ADC bypasses Security Rules，CodePilot 限制到設定 UID 並在寫前驗證 schema |
| Final Verification | SQLite checkpoint + 本機與遠端觀測 → 最終報告 | 所有 Stage 證據一致且雲端物件與索引讀回相符 | 任何不一致維持未完成/STALE；不可用 mock 取代真實驗收 |

錯誤原則：未知/權利/語意問題 BLOCKED 或 REVIEW_REQUIRED；暫時網路、工具、磁碟或遠端服務問題 RETRYABLE；同一 Stage 有界重試，最多 4 次後停止並回報。人工內容不得偽裝成可安全自動重試。

## Job state 與重複執行

`video_id` 為唯一主鍵；每個 Stage 按順序持有 worker lease。非最終 Stage 驗收成功後可用 `action=advance`（固定以 `PENDING` checkpoint 並推進一階），或直接以 `action=checkpoint, stage_status=PENDING` 推進；`RUNNING` 表示仍由 worker 工作；retryable/blocked/review-required 保留目前 Stage。`COMPLETED` 只用於通過全部 gate 的 `FINAL_VERIFICATION`。Lease heartbeat 只延長當前 owner 的有效 lease；逾期恢復只改成 `RETRYABLE`，不刪除工件或重設 Stage。完成任務只允許在 `FINAL_VERIFICATION`，且品質狀態及 Firebase readback 已核可。媒體、SRT、Schema hash 變動會使對應下游 Stage 失效。

## 驗收級別

- **Unit**：純狀態轉移、hash/schema/字幕 gate、重複 Video ID、租約及依賴失效。
- **Integration**：stdio MCP 新 client 可發現 Skill/tool；SQLite 跨關閉/重開續跑；外部工具僅於明確權利及暫存目錄測試。
- **End-to-end**：真實 YouTube metadata → 明確允許的媒體 → 完整 ASR/雙語全文校閱 → Kit 輸出 → 正式 iCloud 發布 → Firebase 增量上傳與物件/索引讀回。Mock/fixture 僅能標示為自動化核心測試。
- **安全性**：測試不得寫入正式目錄或 Firebase；正式同步禁止 iCloud 尚未下載檔案、驗收失敗輸出、非 BBC 範圍刪除、傳輸未完成先寫正式索引與憑證輸出。

## 現有實作邊界

目前已實作工具註冊、預設 discovery/import、SQLite 工作表/事件、Video ID 去重、atomic claim、lease heartbeat/recovery、checkpoint、final-stage evidence guard、依賴失效、唯讀本機 validator，以及 Firebase direct REST sync action。Firebase 同步從 `gcloud auth application-default print-access-token` 取得 ADC token，不記錄 token；固定 ELP 專案/Storage bucket，owner UID 在 CodePilot data directory 的 mode 0600 `firebase-owner.json` 單值設定。Adapter 僅寫 `users/{configuredOwnerUid}` 下的 ELP media asset、material、雙語字幕 track、learning current 與 folder/title `libraryChanges`，比對 SHA-256、條件寫入索引並讀回雲端 bytes/index；沒有 Firebase delete 操作。ADC 服務端呼叫繞過 Security Rules，因此 adapter 限縮路徑及欄位，但仍需 emulator 和正式 ELP project 實測驗收。當前主機 Firebase CLI 已登入，但 gcloud/ADC 不存在，正式同步會安全停止，不能宣稱已上傳。

既有 `youtube-download` Skill 可供 BBC Agent 在 DOWNLOAD Stage 下載明確 Video ID 至隔離暫存區；不要求額外權利依據 URL，也不跑第二次 BBC discovery 或更新 BBC ledgers。BBC orchestrator 尚未直接執行外部 downloader，仍由當前 Agent 依 Skill 協同呼叫。validator 只處理指定正式學習目錄中的既有三種工件，且不會執行語言審閱。Whisper runner、完整字幕/教材語意 Agent handoff API、iCloud atomic publisher 和完整 E2E 尚未實作。因此這份規格不代表完整 pipeline 或正式部署已驗收。

ELP Kit v1.2 的現行指引要求已校訂 SRT、每個 chunk 都由 Agent 撰寫及實質複閱、經 Kit finish/export。CodePilot Firebase 不依賴 ELP UI/runtime，而使用 ADC 服務端權限和 ELP 已確認資料模型；本機尚無 gcloud ADC，且新 adapter 尚未完成 Emulator/正式遠端驗證。
