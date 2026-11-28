# WP04 任務上下文合成驗收

2026-11-28 在 Apple M3 Pro、macOS arm64、Node v26.5.0 與 SQLite driver 3.53.4 執行。測試用 20 筆合成記憶和 10 個持久化任務，讓相關記憶早於最近五筆。新版啟用 lexical 檢索與 WP03 驗證，背景語意提供者未啟用。

| 指標 | 最近五筆 | 任務上下文 |
|---|---:|---:|
| Recall@5（10 個目標） | 0/10 | 10/10 |
| 保留核准專案要求 | — | 10/10 |
| 證據引用正確 | — | 10/10 |
| 保留持久化 next_action | — | 10/10 |
| 過期或未驗證項目被列為知識 | — | 0 |
| 知識內重複 ID | — | 0 |
| 最大序列化預算估計 | — | 2,515 / 4,000 |
| 截短／降級 | — | 0 / 0 |
| Warm P95（30 次） | — | 55.80 ms |

使用的實際本機服務包括專案核准、Git revision、lexical SQL、檔案證據及 capsule 預算。Warm 數據未包含 MCP transport。基準使用人工可追溯的合成 fixture，私人專案的查回品質仍未驗收。

隔離測試涵蓋舊資料排名、超長 Unicode、含 metadata 的預算、stale、superseded 與 wrong branch 排除、惡意文字只當 checkpoint 內容、找不到和錯誤專案任務、相同輸入決定性、不同任務 goal、begin/resume/plan 既有欄位及兩套索引皆故障時仍只建立一筆任務。具真實模型的 provider timeout、關聯擴展及正式套用環境尚未驗收。

- [機器可讀數據](wp04-context.json)
- [操作手冊](../WP04_OPERATIONS.md)
