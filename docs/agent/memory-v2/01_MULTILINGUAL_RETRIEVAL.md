# WP01 — Multilingual Retrieval (P0)

## Objective
讓繁體中文、英文、中英混合、程式符號與識別碼查詢都能找到既有記憶。不依賴外部服務，保留 FTS5 與 exact lookup。現況 queryMemories 強制 AND，unicode61 不適合中文連續文字。

## Implementation
1. 新增 normalizeQuery/normalizeDocument；保留 original text，索引使用 NFKC、ASCII/Latin case fold、whitespace normalization。不得改寫原始 body。處理 Unicode grapheme、全形字元及中英文標點；限制 query bytes、詞數與展開數；保留重要否定詞（not/no/不/未）。
2. 提取完整技術 identifier：KB_40、BOA_EJ_019、HBC_TXN_DTL_AUD、/transaction/authorize、claimCompleteAndFindNext、Class.method、dotted names、snake_case、SCREAMING_SNAKE_CASE。建立 exact identifier index（project_id, normalized_identifier, memory_id, field），精確命中優先；保留原始大小寫以做第二排序。CamelCase、縮寫、数字與 path segment 拆分後加入 lexical index；不得把所有底線/標點直接刪除導致不同 ID 混淆。
3. CJK：先以 Unicode Han span 生成 overlapping bigrams 及適度 unigram/原詞輔助（單字 query 有明確限制），三字以上可用 FTS5 trigram。測試繁體、簡體、混合與標點；繁簡同義映射採可配置、版本化的本機資源，保留原文。不要假設 trigram 能找到二字詞；避免用全庫 LIKE 作預設。可評估 Intl.Segmenter("zh-Hant") 並使用 n-gram fallback；索引與查詢使用同一 normalization version。
4. 專案 Alias：新增 project-scoped memory_aliases（canonical, alias, locale, status, source, updated_at）；可從核准的 glossary 讀取。例：核決矩陣 ↔ Authorization Matrix；流程實例 ↔ Process Instance；授權佇列 ↔ Authorization Queue；退回經辦 ↔ Send Back Maker；交易稽核 ↔ Transaction Audit。以上僅 GBP fixture，不 hardcode 到全域核心。控制一層 alias expansion，避免循環/爆炸；不可把「核決」所有語義都映射為同一詞；exact identifier 優先。
5. 新增 memories_lexical_v2 FTS5（title, body, identifiers, aliases, cjk_tokens；project_id/memory_id UNINDEXED），可另用 trigram FTS；migration 建表、批次 backfill、index_version、完整性檢查，舊 FTS 暫留。所有新增、刪除、狀態、alias 更新須 transactionally 同步或可靠 outbox，重建可恢復。以實際 SQL schema 確認 FTS tokenizer 可用；不支援 trigram 時回退至 bigram。
6. Query planner：先 exact ID/phrase，再 AND high-signal tokens（排除常見疑問填充詞，但保留語意詞），不足候選再 OR/coverage，補 CJK/alias。每個 MATCH term 使用安全 quoting；SQL bind parameters；限制 100 候選/engine 等可配置預算；不得串接 raw FTS operator。若符號精確查詢有命中，保證 top1 或合理同名歧義提示。
7. Ranking：BM25 欄位權重初始 title 4、body 1、identifier 6、alias 2、CJK 2，依 benchmark 調整；不同索引的原始分數不可直接加總，使用 rank fusion 或明確規則。考慮 token coverage、phrase match、exact ID、freshness policy；穩定排序以 id 收尾。OR 不是預設無限制查詢。
8. Retrieval contract：保持 memories/events；增加可選 query_mode、match_kind、matched_terms、index_version、degraded_reason、摘要長度；新增 memory_get 精確讀取，逐筆授權。事件搜尋獨立且標 event，不當作 approved fact；可延用 legacy event 行為。
9. 工程優化：memory_evidence(memory_id)、memory_events(memory_id) 索引；批量載入 evidence，避免 N+1。索引狀態/重建 CLI 或 health，記錄 query hash 與效能不記錄原文。將新 retrieval 放 feature flag，shadow 評估不影響舊客戶端。

## Tests
- fixture: title Authorization Matrix、中文連續「核決矩陣決定授權層級」、二字詞「核決」、混合 query「核決矩陣 change impact」、長問句「How does Authorization Matrix work」、claimComplete 部分符號、完整 KB_40/HBC_TXN_DTL_AUD/URI、全形及引號。
- cross project alias/identifier/FTS 不可洩漏；candidate/rejected/superseded、不同 branch 過濾；歷史結果明確標記，不作當前答案。測 malicious FTS syntax、過長查詢、空白、emoji、Unicode normalization。
- 重複 indexing、刪除、supersede、alias 更新、migration 中斷與重建，無 orphan/missing/duplicate。所有現有 memory_query 測試仍過。
- 用 WP07 benchmark 評估 precision/recall、MRR、中文與 exact ID，不能只比命中數。先測試，再調權重，保留 held-out query。

## Gate / handoff
交付可運行索引、parser、ranking、migration、tests、benchmark report、操作說明；設定 legacy/lexical rollback。中文/混合 Recall@5 相較 baseline 有量化提升，exact ID 不退步，權限違規 0；若標註集尚不足，記錄未達 release gate，不可宣稱完成。更新 08。