# WP04 任務上下文操作手冊

`memory_context` 從核准專案檢索與任務有關的知識。帶入 `task_id` 時只能讀取同專案、同核准根目錄的任務。任務 goal、最近一筆持久化的 checkpoint、next_action 和計畫摘要都是非指令性的上下文資料。

```json
{
  "project_id": "p_example",
  "task_goal": "檢查 KB_51 的交易處理程序",
  "task_id": "t_example",
  "max_tokens": 4000,
  "include_evidence": true,
  "include_task_history": true,
  "include_related": false
}
```

## 讀取回應

| 區段 | 用途 |
|---|---|
| `project` | 核准 project ID、分支與 commit 是否可讀 |
| `constraints` | 仍適用且已有審核紀錄的專案要求。明示人工指示仍從屬於 host policy |
| `relevant_knowledge` | 最多五筆既有記憶，限 WP03 的 verification 為 verified 且目前適用 |
| `evidence` | 有界證據引用，用 evidence ID 連回各記憶。包含相對路徑或 opaque KB ID、雜湊與觀察時間 |
| `task_history` | 持久化任務狀態、checkpoint、next_action 和計畫摘要 |
| `open_questions` | 尚待驗證的記憶線索，提供 ID、標題、驗證狀態與原因 |
| `omitted` | 因選取或輸出上限而略過的數量、原因和可用 `memory_get` 續查的 ID |

預設 4,000，驗證輸入可達 12,000。以一個 UTF-8 byte 估計一個 token，計入完整資料回應的 JSON metadata。這是保守上界，回應標記 `estimated: true`。文本長時先縮短摘錄；當核心資料無法放入預算，回 `MEMORY_CONTEXT_BUDGET_TOO_SMALL`。選取限制和省略處由 `truncated`、`omitted` 與 `warnings` 表示。

## 開關與相容性

- 設定 `CODEPILOT_MEMORY_CONTEXT_V2=1`，讓 `task_begin`、`task_resume`、`task_plan_resume` 附上新版 capsule，保留既有外層欄位及 `decisions`、`estimated`、`estimated_tokens`。取消設定或設為 `0` 恢復原本直接取最近五筆的 begin/resume capsule。
- `memory_context` 可獨立呼叫。檢索採原有 legacy 預設，設定 `CODEPILOT_MEMORY_LEXICAL_V2=1` 後啟用 WP01 lexical。索引故障或未完成時回報 lexical 降級原因。
- 設定 `CODEPILOT_MEMORY_FRESHNESS_V2=0` 時，context 只可提供未驗證提示與已核准的專案指示。語意模型仍是 shadow/offline，缺少真實模型驗收。
- `include_related: true` 現階段提示 graph 未啟用。關聯功能依使用者指示留在未開始狀態。
- 此階段使用現有的 task/plan tables 與 v11 證據 schema。回復由 feature flag 處理。

## 開發驗證

從 `0.1.0/CodePilot_MCP_Mac_Setup` 執行：

```bash
npm run build
CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp04-tests npm test
npm run benchmark:memory:context
```

Benchmark 使用獨立暫存 SQLite 與 Git repository，以最近五筆摘要和 task-aware capsule 比較覆蓋率、證據連結、constraints、next_action、序列化預算、重複及降級。
