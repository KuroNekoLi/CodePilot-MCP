# WP02 — Semantic Retrieval (P0)

依賴 WP01；WP03 freshness policy 完成前只能在 shadow/offline 評估，不把 stale/unknown 當 validated fact。

## Architecture
以本機 multilingual embedding 做 semantic candidate retrieval。SQLite 保留 authoritative memory；向量為可重建衍生索引，沒有必要先引入外部 vector DB。候選模型可評估 multilingual-e5-small/base、BGE-M3 或其他本機多語模型，實測繁中、英文、混合 technical text、CPU/Mac latency、license、模型大小後再決定，不宣稱某模型必勝。可用本機 ONNX runtime/獨立 local process 等，先確認 Node/macOS/Windows 相容性。外部 API 預設禁用；模型下載需核准來源、版本、checksum 與 license；不把公司資料當下載 payload。

## Contract & persistence
EmbeddingProvider interface: id, modelRevision, dimension, normalizeVersion, embedQuery(text), embedDocuments(texts), health(); async, timeout, bounded concurrency, AbortSignal。模型格式所需 query/passages prefix 由 provider 管理。可測 fake deterministic provider；production provider 必須真正產生 embeddings，不能以詞頻冒充 semantic。
新增 memory_embedding_chunks（project_id,memory_id,chunk_id,model_id,model_revision,normalization_version,content_hash,dimension,vector BLOB,created_at），主鍵含模型與 chunk。向量 Float32 little endian 或明確固定格式，檢查有限值/長度/維度；cosine 用 unit-normalized vectors；零向量拒絕。另加 embedding_jobs/outbox（dedup key, status, attempts,next_attempt,last_error_class），記錄 pending/ready/failed，不保存 sensitive raw error。
內容 hash 覆蓋 title/body、chunking/normalization version；依段落/句界切成 200–400 model tokens、overlap 30–50（可調），保留 title、identifier、section；不得把 raw DB query results/credentials/全量 evidence 塞進 embedding。embedding text 需同敏感資訊政策；模型本機且不外傳。新 approved、內容取代、刪除等事件更新或 purge；候選/拒絕可不建索引。
首次 migration 不同步計算全部 embeddings；建立 resumable CLI/backfill worker，batch、retry、限流、可取消。完成才將版本標 ready，模型改版採雙索引，切換後舊版可清理。記憶刪除時同步失效向量與 cache，備份保留政策見 06。

## Candidate selection
- 先根據 project/status/scope/sensitivity 取得 allowed memory IDs，再算該集合向量相似度（初期 99–幾千筆直接 exact scan，量化 benchmark 再考慮 sqlite-vec/ANN；禁止全域 ANN 後只在 topK 過濾造成漏查或隔離漏洞）。
- 以 chunk score max 或 top2 aggregate 合併到 memory，對多 chunk 偏誤做測試。限定 topK（例如 lexical/semantic 各 30–50）與 budget；未達 relevance 門檻可返回空，而非無條件最相近。
- Lexical + semantic 使用 RRF: sum 1/(60+rank)，權重可配置；exact ID 保留優先層，freshness/權限先 gating 再排序。分數含义與模型版本清楚；不得將 cosine/BM25 生值直接相加。可選 reranker 後續另驗證；local-only。
- query embedding cache keyed by project, provider revision, normalized query hash，短 TTL/容量上限，避免跨專案 cache 共用；不可把查詢原文寫入日誌。
- 新增 mode=hybrid|lexical|auto|legacy（依 00）、retrieval metadata（semantic_ready,index_coverage, fallback_reason）。Provider unavailable、timeout、模型未就緒、索引不完整時確保 lexical 正常，明示 degraded；禁止無聲回退外部服務。

## Tests / Acceptance
用 mock provider 驗證 chunking、dimension、NaN、cosine、RRF、跨 project、stale filter、delete、model mismatch、partial indexing、timeout、retry、重啟與 idempotent job。另跑真實本機模型 smoke/benchmark（不靠 mock 證明語意能力）。
代表 query：「如何避免交易重複執行？」→ Host Execution Idempotency；「核決者可以核決自己的交易嗎？」→ SoD；「儲存後怎麼回原畫面？」→ Form Restoration。建立人工標註，勿將此例假定為現存 ID。
比 WP01 lexical baseline 在 held-out semantic/跨語言 query 的 Recall@5/MRR 有增益，exact Symbol 不退步，無答案 false positive 受控。記錄 cold/warm latency、peak RSS、索引大小、embedding backfill 時間與模型 license。若真實模型不適合 Mac，維持 lexical + 明確 blocker；不可宣稱 semantic 完成。
交付 provider、index worker、hybrid ranking、feature flags、benchmark 及離線安裝/rollback 文件。