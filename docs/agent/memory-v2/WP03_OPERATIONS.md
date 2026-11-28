# WP03 證據驗證操作手冊

Memory 的 `approved` 是人工審核狀態。`verification_status` 由來源檢查產生。只有目前分支可用、尚未退役且有足夠支持證據的記憶會回 `usable_as_current_fact: true`。

## API

- `memory_validate({project_id, memory_id})` 預設以唯讀 SQLite 連線檢查。可改用 `memory_ids`，每次至多 10 個。回應包括 lifecycle、applicability、verification status、逐項 reason code、時間與方法。
- `mode: "refresh"` 需要專案寫入權及人工核准。它會追加檢查結果，保留原本的記憶核准狀態。刷新前會再核對專案核准、分支、HEAD、證據與記憶快照。
- 跨專案、不存在、候選或已拒絕的 ID 回通用錯誤。同一專案且記憶分支不同時，validate 會回 `wrong_branch` 和空證據清單；正常查詢和記憶本文查閱仍不提供錯誤分支的內容。
- 設定 `CODEPILOT_MEMORY_FRESHNESS_V2=1` 後，`memory_query` 和 `memory_get` 會加上 freshness。查詢最多驗證前八筆和 24 個證據，總預算 300 ms；其餘標記 unknown。若 HEAD 已變且來源證據無法確認目前有效，須用歷史模式或明示 validate。
- 未設定或設為 `0` 時，既有查詢回到 legacy freshness。候選核准前的證據重查、project/branch scope 和 explicit validate 仍適用。

## 支援範圍

| 證據 | 檢查方法 |
|---|---|
| `source_code`、`configuration` | 已核准專案內檔案的實際 SHA-256，含 dirty working tree |
| `binary_artifact` | 相同範圍的檔案串流雜湊，最多 64 MiB，檔案不會執行 |
| `git_commit` | 本機完整 Git commit ID 存在，且屬目前分支 HEAD 的祖先。只有 Git 依據而無支持檔案時標 partial |
| `knowledge_document`、`test_result` | 已核准範圍的本機檔案能驗證。只有外部 KB 或測試 ID 時標 unknown |
| `user_decision` | 用 `reference_id` 指向不同的、仍適用且已有審核紀錄的人工決策。可用該筆 `memory_id` 或 review 回傳的 `review_event_id` |
| `database_query`、`runtime_trace` | 保存核准引用、環境識別、摘要 hash 與期限。線上重新驗證預設 unavailable，過期導致 needs_review |

`memory_manage` 新增可選的 `evidence_type`、`reference_id`、`environment`、`version`、`fingerprint`、`observed_at`、`expires_at` 及 `critical`。證據 path 經已核准專案的路徑解析、realpath 和有界讀取檢查。外部連結、跨目錄、任意 SQL 與可執行內容均不會交由驗證器。真實資料庫與服務的手動觀察流程仍由操作人員處理。

```bash
npm run cli -- memory validate p_example m_example
npm run cli -- memory validate-refresh p_example m_example
npm run benchmark:memory:evidence
```

遷移 v11 加入可選 evidence 欄位和 append-only 驗證表。舊有檔案 hash 可轉成 source_code 證據，歷史記錄不會自動補觀察時間或標 verified。關閉 freshness flag 後可保留 v11。回到舊 binary 前，使用 SQLite backup API 建立快照並驗證舊程式的讀寫相容性。
