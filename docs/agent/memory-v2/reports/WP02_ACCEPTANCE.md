# WP02 語意檢索驗收

2026-11-28，在 Apple M3 Pro、macOS arm64、Node v26.5.0 與 SQLite driver 3.53.4 執行離線功能基準。資料集有七筆記憶和十個查詢，其中一筆是另一專案的合成記憶。

| 指標 | 合成向量功能檢查 |
|---|---:|
| 目前專案索引覆蓋率 | 100% |
| 跨專案命中 | 0 |
| Cold 查詢 P95（10 次） | 10.05 ms |
| Warm 快取 P95（40 次） | 0.76 ms |
| 合成向量回填耗時 | 4.32 ms |
| SQLite 檔案 | 266,240 bytes |
| 行程峰值 RSS | 86,768 KiB |

用固定向量隔離模型影響，驗證回填、SQL 範圍、向量掃描與 RRF 排序接線。這些時間只涵蓋合成功能檢查。真實模型的 Recall@5、MRR、no-answer FP、推論 P95 和模型大小為未量測。測試發現本機有 `llama-embedding`，但未取得經核准且可驗證 SHA-256 的模型，因此 `--real-model` 回報 `APPROVED_LOCAL_MODEL_UNAVAILABLE`。

- [合成功能報告](wp02-mechanical.json)
- [真實模型狀態](wp02-real-model-status.json)
- [操作手冊](../WP02_OPERATIONS.md)
