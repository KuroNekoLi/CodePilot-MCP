# WP05 — Knowledge Relationship (P0)

## Objective
從獨立 memory record 進化為可探索、可驗證的知識關聯；不是把 Codebase Memory 的 symbol graph 再實作一次。使用 SQLite adjacency table + bounded traversal，現階段不新增 Neo4j 等服務。

## Data model
新增 memory_relations(id,project_id,from_memory_id,to_memory_id,relation_type,status,confidence,source_kind,source_ref,evidence_json,created_at,updated_at,reviewed_at,reviewed_by)，兩端引用同一專案 memory；建議 composite FK (project_id,id) 對 memories unique index；如無法 additive migration，transactional endpoint check + DB trigger，並用測試防止跨專案 edge。status candidate/approved/rejected/stale/superseded；unique(project_id,from,to,type) for current active edges，保留 relation events 歷史。index(project_id,from,status,type)、(project_id,to,status,type)。明確 delete/retire policy，避免 orphan；不得破壞原 supersedes_id FK 歷史。
Relation semantics:
- supports: A 的證據支持 B；directed，非邏輯證明。
- contradicts: A/B 結論衝突；symmetric，canonical order，要求 review。
- depends_on: A 的成立依賴 B；directed。
- supersedes: A 取代 B；directed，從既有 approved lifecycle 衍生，不能自行繞過 reviewMemory。
- related_to: 主題相近；symmetric，僅 discovery。
- derived_from: A 根據 B 衍生；directed。
- affects: A 變更可能影響 B；directed，不能等同已驗證 impact。
證據來源可以是 KB reference、symbol、file hash、人工決策。confidence != verification。edge 的 freshness 跟兩端與自身 evidence 相關；任何 invalidated/wrong branch 不進 current graph context。

## MCP & workflows
memory_related({project_id,memory_id,types?,direction?:both,depth?:1,limit?:20,include_historical?:false})；depth 1–3，limit <=100（預設 20），node/edge/time budget，回 nodes/edges/path/truncated/reasons。每一步 JOIN project_id/status/branch policy；不能先遍歷全庫再篩。visited set 防 cycles，穩定排序，避免 recursive CTE path explosion；可用 BFS with batched SQL 或 bounded CTE。回傳 edge provenance/verification，不把 transitive inferred relation 當 asserted edge。
memory_relation_manage({action:propose|review|deprecate,...})；使用現有 requestChatApproval / local CLI fallback；讀取不觸發審核，候選 edge 不進正常查詢。reject/approve 同時校驗端點、project/scope、evidence；競態時 transaction + unique constraint，review state compare-and-set。
Backfill：從現有 supersedes_id 生成可追溯 deterministic edge（僅當合法且已正式核准）；不把 title 相似自動當成支持或矛盾。其他候選可由 lexical/semantic similarity、共同 source/symbol/KB ID 產生，但必須人工確認；related_to 可作明確未審核建議，不進正式 edge。可建立 memory_relation_suggest，先 dry-run、bounded limit。
Change impact：當 evidence 變更，沿 depends_on/derived_from/affects 產出 needs_review 候選及 path；不可自動判定所有下游失效、不可自動改 approval status。對 contradicts 單列 conflict warning，要求 Agent 回到證據。WP04 僅一跳、有限 budget，避免每次查詢擴張全圖。不要把 graph score 覆蓋 exact symbol 或 security gates。
與 Codebase Graph 的連結：以 repository identity + symbol/path/version 作 typed locator；若 Codebase adapter 不可用，回 degraded，仍可用知識圖。不得強制啟動外部 adapter 或跨專案擴權。

## Tests / acceptance
跨專案 edge propose/review/traverse、dangling FK、self-loop、duplicate、symmetric canonicalization、cycles、max depth/limit/time budget、delete/supersede、wrong branch、candidate/rejected、edge evidence stale、concurrent review、backfill idempotency、graph expansion token limits。驗證 A depends_on B、B changed -> A needs-review suggestion（非自動 invalidated）；A contradicts B -> conflict；A supersedes B -> B 仍可在 historical 模式見但非 current。固定 fixture golden paths，無越權、無無界 traversal；現有 lifecycle 流程不退化。
交付 schema/migration、tool contracts、unit/integration tests、graph query examples、benchmark 與 08 狀態。