# WP03 證據驗證合成驗收

2026-11-28 在 Apple M3 Pro / macOS arm64、Node v26.5.0、SQLite driver 3.53.4，以獨立本機 Git repository、8 筆附檔案證據的記憶及 1 筆無證據記憶執行。

| 指標 | 結果 |
|---|---:|
| 初始檔案證據驗證 | 8/8 |
| 未提交檔案變更檢出 | 8/8 |
| 檔案變更誤標 verified | 0 |
| 無關 commit 誤標 stale | 0 |
| 無證據 | unknown |
| SQLite 外鍵違規 | 0 |
| 每批 8 筆，warm P95（30 次） | 158.32 ms |

另外測到 JAR checksum、先儲存候選再變更檔案與人工核准被擋下、過期人工觀察被擋下、分支錯誤只回狀態、Git 不可用、symlink escape、跨專案 ID 和 append-only refresh。正式資料的唯讀 coverage 未授權執行，8/8 只適用合成 fixture。

- [機器可讀數據](wp03-evidence.json)
- [操作手冊](../WP03_OPERATIONS.md)
