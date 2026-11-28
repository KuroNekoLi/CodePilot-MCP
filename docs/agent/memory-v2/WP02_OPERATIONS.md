# WP02 本機語意索引操作

WP02 使用可重建的 SQLite 衍生向量索引。現階段由本機操作人員透過 CLI 建置，MCP 的 hybrid 請求使用 lexical 並明示原因。證據驗證完成並通過正式語意驗收前，向量僅用於離線評估。

## 操作人員設定

在受控的本機設定目錄準備 manifest。設定檔位置與其中的執行器、模型路徑皆由本機操作人員指定，填絕對路徑及與核准產物一致的 SHA-256，並依專案資料的權限保護設定與檔案。

```json
{
  "schema_version": 1,
  "family": "multilingual-e5-small",
  "revision": "approved-model-revision",
  "runner_path": "/absolute/path/to/llama-embedding",
  "runner_sha256": "<64 lowercase hex characters>",
  "model_path": "/absolute/path/to/approved-model.gguf",
  "model_sha256": "<64 lowercase hex characters>",
  "model_license": "MIT"
}
```

- `family` 可選 `multilingual-e5-small` 或 `bge-m3`。來源模型卡分別列出 MIT、384 維、query/passage 前綴及 MIT、1024 維、不需前綴。實際 GGUF 轉換產物的來源、版本、授權和 checksum 也需要核對。[E5 模型卡](https://huggingface.co/intfloat/multilingual-e5-small) · [BGE-M3 模型卡](https://huggingface.co/BAAI/bge-m3)
- 執行器使用 `llama-embedding` 的本機 `--model` 和 `--offline`。同一 provider 同時間最多一個推論。輸入放在 0600 的新建暫存目錄檔案，完成後移除。部署環境的暫存磁碟應套用內部資料保護政策，程序被強制終止後需依該政策清理殘留暫存檔。[llama.cpp embedding CLI](https://github.com/ggml-org/llama.cpp/blob/master/examples/embedding/README.md)
- 裝置上查到 Apple Silicon 的 `llama-embedding` build 12359（b1b770d90）。一般模型路徑未查到核准 GGUF。DLL/可執行檔、模型格式和實際推論在 Windows/Linux 尚待驗證。模型供應由所核准的離線安裝流程處理。

## 回填與回復

從 `0.1.0/CodePilot_MCP_Mac_Setup` 執行：

```bash
export CODEPILOT_MEMORY_SEMANTIC=shadow
export CODEPILOT_MEMORY_EMBEDDING_MANIFEST=/absolute/path/to/approved-model.json
npm run cli -- memory embedding-status p_example
npm run cli -- memory embedding-backfill p_example
```

一次回填最多 4 筆記憶。可重複執行；遇到暫時失敗，有退避與三次嘗試，程序中斷時 lease 到期後可重取。工作的 `retry`、`failed`、`skipped` 與索引 `coverage` 都有計數。只選取目前專案和目前分支可用的已核准記憶；切換分支後可針對新分支續跑。更換 manifest 會使用新的模型索引；單一專案可同時保留三組模型版本。

停用功能時取消 `CODEPILOT_MEMORY_SEMANTIC`。查詢會使用既有 lexical/legacy 並在明示 hybrid 時回傳 `SEMANTIC_DISABLED`。如確定要清掉指定模型的衍生索引，以該模型 manifest 和 shadow flag 執行 `npm run cli -- memory embedding-discard p_example`。由 foreign-key cascade 清除衍生 jobs/vectors，記憶主資料仍保留。實際 SQLite 歷史頁、WAL、備份與暫存資料依留存政策處理。

## 驗證

```bash
npm run build
CODEPILOT_DATA_DIR=/tmp/codepilot-memory-v2-wp02-tests npm test
node scripts/memory-semantic-benchmark.mjs
node scripts/memory-semantic-benchmark.mjs --real-model
```

第一個 benchmark 使用預先指定的向量驗證 SQLite、候選範圍、索引和 RRF 管線。品質輸出為 `null`。第二個 benchmark 在有核准模型時測量實際 local inference 和合成多語檢索。兩者都建立獨立的暫存 SQLite。真實資料的評估需另核准及人工標註。

## WP02.1 Adaptive Router（更新）
現已提供 auto/lexical/hybrid 路由，預設不要求模型。實際使用方式、active gate、rollback 見 [WP02.1_ADAPTIVE_RETRIEVAL.md](WP02.1_ADAPTIVE_RETRIEVAL.md)。本機 E5 F16 smoke 已成功，但真實 benchmark timeout，正式 semantic 不可啟用。

## WP07 real-model update (2026-11-28)
The installed E5 F16 benchmark completed successfully on two runs. Final diagnostic hybrid Recall@5 71.43%, MRR .7143, returned precision 50%, no-answer FP 33.33%; uncached P95 623.530ms. Quality gate FAIL; active production remains unauthorized. See [WP07 acceptance](reports/WP07_ACCEPTANCE.md). Earlier timeout observations remain historical.
