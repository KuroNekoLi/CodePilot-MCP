# BBC News Pipeline — WP00 現況稽核

日期：2026-12-02  
專案 checkout：`CodePilot-MCP`, branch `main`, HEAD `65c5d86`（稽核起點）

## 已核實的既有能力

| 領域 | 原始碼或實物證據 | WP00 判定 |
|---|---|---|
| Skill Discovery | `0.1.0/CodePilot_MCP_Mac_Setup/src/workflows/learning-content.ts` 註冊 `learning_content_workflow`；`src/index.ts` 在 `createServer` 註冊 | 可沿用同一註冊入口；目前沒有 BBC skill/tool |
| Learning Content | `skills/learning-content/WORKFLOW.md`、`chatgpt-learning-kit/SKILL.md`、`learning-v1.schema.json`、`learning_kit.py`、`workflow.py` | 可沿用；流程明確禁止自行操作 Firebase，生成及校閱由當前 Agent 執行，離線 Kit 驗證/組裝 |
| Task persistence | `src/memory/tasks.ts` 的 SQLite `memory.sqlite3`、`tasks`、`task_events` | 能跨對話保存通用任務；目前狀態欄位不符合影片/Stage/lease/checkpoint 需求 |
| YouTube downloader / ASR | 現有 `skills/youtube-download/` 提供 bounded discovery、Video ID download、probe、optional full decode 與 SHA-256；本機另有 `yt-dlp`、`ffmpeg`、`whisper-cli` | BBC DOWNLOAD 已定義為調用 downloader Skill 的明確 ID 任務；不另要求 rights URL，不重複寫 BBC ledgers。ASR model/hardware/full BBC e2e 尚未驗證 |
| Firebase | CodePilot learning skill 明確不操作 Firebase；ELP `lib/features/sync/data/firebase_learning_sync.dart` 有 consent、owner/read-only guard 及 conditional-write 同步實作 | Firestore `users/{uid}/materials/{materialId}/learningDocuments/current`; Storage `users/{uid}/learning/{materialId}/current`; 目前僅透過 ELP App repository/runtime 使用，尚未找到安全的 CodePilot 批次入口 |
| Local source of truth | 指定 iCloud 根目錄存在，已有 24 個繁中主題目錄；檔案計數約 906（深度限制 2） | 盤點存在；目錄數和檔案數為稽核時快照，分類必須執行時重掃 |
| BBC ledger | 指定 `BBCNews_progress.csv`、`BBCNews_links.txt` 存在；CSV 約 200 筆資料列；尾端有「QA reviewed、audio pending」等非完成狀態 | Video ID 可作主鍵；僅下載不能算完成，現有 status 必須保留並正規化讀取 |
| Prior BBC QA | `Desktop/BBCNews_QA_20261202`、`BBCNews_QA_20261202_PM` 含驗收 manifest、secondary ASR JSON、教材報告；最新已知教材 `wgDfkkP3Gcw` 89 項/90 occurrences | 真實流程素材和產物存在；該報告標示 Firebase 未同步、完整聆聽/事實查核未完成，不可當成全項驗收 |
| CodePilot Memory | 本次 `memory_query(mode=auto)` 及 `code_intelligence_plan(intent=enterprise_trace)` 對 CodePilot-MCP project ID `c917a902-1421-404f-9e04-a4bde5a09244` 均回 `PROJECT_NOT_APPROVED` | 無法讀取/提案/回讀本專案 Memory；遵守 project isolation，不改用其他專案或直接寫 DB。研究發現的 Memory 持久化未完成 |
| GitNexus / Serena | GitNexus list/query 可用，但索引落後當前 HEAD 8 commits；Serena standalone 對 `registerLearningContentWorkflow` 及 `createServer` 確認了註冊關係 | GitNexus 僅為過期 discovery lead；語義符號以 Serena/source 為準 |

## WP00 尚未驗證

- 下載各影片是否符合授權與 YouTube 條款；不可因為工具能下載便自動推定允許下載/保存。
- 本機 Whisper 模型的名稱、版本、語言能力、GPU/Metal 使用、熱機效能與真實 BBC 音訊品質。
- CodePilot 可安全取得 ELP 當前 authenticated UID/consent/materialId/current revision 的方式，或呼叫現有 `FirebaseLearningSync` 的受支援批次入口。
- Firebase Rules/index 版本與本次部署環境下的現況；WP-32.3.1 的驗收文件是歷史證據。
- `ELP-20261202-v1` 完整計畫文件及第 18–24 批品質報告的權威版本/完整驗收門檻。
- CodePilot Mac 安裝 checkout、Gateway 重啟/部署後的新 tool discovery，以及全新對話驗收。

## 稽核結論

實際可重用的能力目前限於 ELP v1.2 ChatGPT Learning Kit、ELP Firebase sync 核心、CodePilot 通用 SQLite 任務底層、既有 `youtube-download` Skill、本機 `yt-dlp`/`ffmpeg`/`whisper-cli` executable 及 BBC 追蹤/品質資料。ELP sync 核心目前沒有 CodePilot 批次呼叫入口；BBC 各 Stage runner、ASR、完整 Stage quality gate 和跨系統 E2E 尚未在 CodePilot 實作，後續逐項按實際程式、測試和執行證據標記。Memory gateway 因專案未核准拒絕，不能宣告研究知識已保存。

## 授權證據補充

2026-12-02 的 metadata discovery 在頻道最新 50 則找到 ID `2vyUdJoee8A`（「The contraception conspiracy | BBC News」），逐片 metadata 回報 `license=null`、`availability=public`、duration 1028 秒；當時沒有下載。使用者後續確認既有 `youtube-download` Skill 執行不需要額外權利依據網址，並於 2026-12-21 進一步確認改為**頻道層級管理**：移除逐影片授權證據的強制要求與重複的人工授權審查，已確認具備使用權的頻道直接進入正式教材流程（同步保留教材品質驗收、去重、Worker 安全機制及自動發布流程）。詳見 `0.1.0/CodePilot_MCP_Mac_Setup/docs/MULTI_SOURCE_PRODUCTION_ADMISSION_V1.md`。參考 [YouTube Terms](https://www.youtube.com/t/terms) 與 [YouTube license types](https://support.google.com/youtube/answer/2797468?hl=en)。
