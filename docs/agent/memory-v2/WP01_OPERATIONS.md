# WP01 多語檢索操作手冊

從專案的 Node 套件目錄 `0.1.0/CodePilot_MCP_Mac_Setup` 執行下列命令。正式環境的資料庫遷移和 Gateway 部署需另行核准。

## 查詢與回復

- 既有 `memory_query(project_id, query, limit)` 預設使用 legacy，引擎仍返回 `memories` 和獨立的 `events`。
- 使用 `mode: "lexical"` 指定 V2。設 `CODEPILOT_MEMORY_LEXICAL_V2=1` 後，未指定模式的查詢預設使用 `auto`，目前由 lexical 處理。`mode: "legacy"` 單次使用舊引擎。
- 設 `CODEPILOT_MEMORY_LEXICAL_V2=0` 時，所有查詢使用 legacy。現有表和索引可保留。明確指定 lexical 或 hybrid 的呼叫會收到降級原因。
- 專案有待處理索引時，每次 lexical 查詢最多處理 128 筆。完成前明確降級為 legacy（`LEXICAL_INDEX_BUILDING`）。查詢索引失敗時回傳 `LEXICAL_INDEX_UNAVAILABLE`。
- `memory_get(project_id, memory_id)` 讀取單筆記憶及證據。`memory_query` 和 `memory_get` 都可用 `include_historical: true` 檢視已標 stale 或 superseded 的資訊，並收到 `historical: true`。兩種引擎皆會排除不同分支、候選及已拒絕記憶。此為 legacy 的可見性修正。
- `memory_query` 可用 `detail: "summary"` 回傳最多 320 個 grapheme 的內文摘錄且省略證據。`debug: true` 顯示匹配詞。匹配詞僅回給當次呼叫端。活動紀錄包含查詢 hash、模式、版本、數量和耗時。
- 現階段 `mode: "hybrid"` 可回 lexical，但會標明當前的語意降級原因。版本 9 沒有對任何記憶建立 verified 標記。

```json
{
  "project_id": "p_example",
  "query": "核決矩陣 change impact",
  "limit": 5,
  "mode": "lexical",
  "detail": "summary"
}
```

## 索引狀態與修復

```bash
npm run cli -- memory index-status p_example
npm run cli -- memory index-backfill p_example
npm run cli -- memory index-reset p_example
```

`index-status` 使用 SQLite readonly 連線，顯示 eligible、indexed、pending、orphan、missing。`index-backfill` 每次最多處理 256 筆。重複執行直到 `ready` 為 true。執行 `index-reset` 前，先保留已驗證的 SQLite backup，再檢查 `quick_check` 及外鍵。重設只清理該專案衍生索引並排入重建佇列。後續執行 backfill 可恢復建索引，authoritative memories、證據與歷程保留。

切回舊 binary 前應用 SQLite backup API 建立離線快照，在快照中驗證舊版能讀取原始表、FTS 和 schema ledger。遷移 v9 是 additive。既有 v7/v8 由任務計畫初始化管理。SQLite WAL、資料庫、衍生索引和備份均應沿用正式資料保護及留存政策。

## 維護專案 glossary

將核准的 glossary 放在專案根目錄內，透過本機 CLI 讀入。以下是合成範例，專案相同概念的不同語言或繁簡字詞可以各列一筆。

```json
{
  "schema_version": 1,
  "aliases": [
    {"canonical":"Process Instance","alias":"流程實例","locale":"zh-Hant"},
    {"canonical":"Process Instance","alias":"流程实例","locale":"zh-Hans"}
  ]
}
```

```bash
npm run cli -- memory aliases-import p_example docs/approved-glossary.json
```

指令會原子替換單一專案的 glossary。`status` 預設為 `approved`，可設為 `disabled`。檔案採版本 1，限 128 KiB、最多 512 筆，每詞最多 80 字。查詢時只展開一層，最多六個查詢變體。別名以獨立表查詢，新 glossary 生效時無需重建 FTS。`memories_lexical_v2.aliases` 預留給未來文件層索引，WP01 的 glossary 不重複寫入各筆衍生資料。

## Schema 關係

```mermaid
flowchart TD
  M["Memories"] --> P["Pending index jobs"]
  M --> S["Index state and version"]
  S --> F["FTS5 lexical index"]
  S --> I["Exact identifier index"]
  A["Project glossary"] --> Q["Query planner"]
  F --> Q
  I --> Q
```

SQLite FTS5 `unicode61` 索引文字、識別碼拆詞和漢字 bigram。漢字單字查詢為顯式例外。繁簡雙向對照由專案 glossary 配置。查詢先取完整識別碼，再查詞組、AND、別名及有限的 OR；SQL 與 MATCH 分別使用綁定參數及逐詞 quoting。release gate 的延遲資料見 benchmark 報告。

## 開發驗證

```bash
npm run build
CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp01-tests npm test
npm run benchmark:memory -- --mode legacy --dataset synthetic-1k --seed 73425 --cold
npm run benchmark:memory -- --mode lexical --dataset synthetic-1k --seed 73425 --cold
```

Benchmark 使用新建暫存目錄和合成資料，能選 `synthetic`、`synthetic-1k` 或 `synthetic-10k`。可用 `--output <新檔名前綴>` 產生 JSON 與 Markdown。現有報告不覆寫。正式專案相關性語料須另經核准並在本機以唯讀方式評估。
