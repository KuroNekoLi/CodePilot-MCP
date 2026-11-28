# WP01 合成資料驗收

2026-11-28 在 macOS arm64 以 Node v26.5.0、better-sqlite3 13.0.3（SQLite 3.53.4）執行。每組 33 題，其中 25 題有答案、8 題無答案，涵蓋 3 個保留主題共 10 題。相同資料集的兩種引擎使用同一雜湊、seed 73425、來源 HEAD 和可稽核的編譯產物雜湊。每組有 66 次 warm 查詢及 33 次重新開啟唯讀 SQLite 連線的 cold 查詢。

## 結果

| 指標 | Legacy | Lexical V2 |
|---|---:|---:|
| 英文 Recall@5（5 題） | 60% | 100% |
| 中文 Recall@5（8 題） | 25% | 100% |
| 中英混合 Recall@5（4 題，含一題多答案） | 25% | 100% |
| 完整識別碼 Top1（7 題） | 6/7 | 7/7 |
| 保留主題 Recall@5（10 題） | 50% | 100% |
| 全部有答案查詢 Recall@5 | 48% | 100% |
| MRR | 0.48 | 0.96 |
| nDCG@5 | 0.48 | 0.9705 |
| Precision@5（固定分母，全 33 題） | 7.27% | 15.76% |
| 返回結果的精確率 | 92.3% | 70.3% |
| 無答案誤命中（8 題） | 0 | 0 |
| 可見性違規 | 0 | 0 |

回傳精確率下降是因為 lexical 引擎找回更多答案，也回傳部分相關性不足的相近項目。這組資料的固定分母 Precision@5 理論上限為 15.76%。完整識別碼 Top1 排除部分符號 `claimComplete`，後者仍計入 Recall@5 和位置指標。

| 資料集 | Legacy warm P95 | Lexical warm P95 | Lexical cold P95 | Lexical 索引 |
|---|---:|---:|---:|---|
| 17 筆 | 0.12 ms | 0.75 ms | 6.45 ms | 一致 |
| 1,000 筆 | 0.19 ms | 1.56 ms | 8.10 ms | 一致 |
| 10,000 筆 | 0.19 ms | 6.70 ms | 15.18 ms | 一致 |

在目前合成資料中，中文 Recall@5、完整識別碼 Top1、英文不退步、可見性、索引一致性和 1,000 筆資料 warm P95 皆達到初始目標。自編題組只有 33 題，相關性標註人數為一組開發流程，且未核准讀取正式語料。WP01 程式已實作和測試，發布驗收維持待確認。延遲涵蓋 SQLite 檢索，MCP 端到端延遲須另行量測。

## 可重現證據

- [17 筆 legacy](wp01-synthetic-legacy.md) · [17 筆 lexical](wp01-synthetic-lexical.md)
- [1,000 筆 legacy](wp01-synthetic-1k-legacy.md) · [1,000 筆 lexical](wp01-synthetic-1k-lexical.md)
- [10,000 筆 legacy](wp01-synthetic-10k-legacy.md) · [10,000 筆 lexical](wp01-synthetic-10k-lexical.md)
- 上述每份報告均有同名 JSON，列出逐題預期、實際結果、版本、效能及可見性違規次數。
- 指令由 [操作手冊](../WP01_OPERATIONS.md) 提供。歷史 [12 題初始基準](baseline-legacy.md) 屬於原始 FTS 診斷，和擴充後的 33 題比較分別解讀。
