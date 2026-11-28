# WP03 — Evidence Verification & Freshness (P0)

## Problem
現有 staleReason 僅檢查 marked_stale、branch mismatch、特定 category 的 Git HEAD 差異。proposeMemory 保存檔案 SHA-256/行號，但 reviewMemory 不重新驗證 hash；無關 commit 會誤報 stale，dirty working tree/外部 JAR/Oracle 設定變動可能漏報。approved 是保存審核，不能等同 verified。

## Schema proposal
保留 memories.status 與 existing memory_evidence row；新增 evidence_type, locator_json, fingerprint_algorithm, fingerprint, observed_at, expires_at, verification_method, schema_version 等 nullable 欄位（依 repo 選擇 additive table）。新增 memory_evidence_verifications(id,project_id,memory_id,evidence_id,checked_at,result,reason,fingerprint,method,verifier_version,revision) append-only；index memory_id/evidence_id、project_id。新增 memory_verification state 或衍生 view，不能僅把 last_verified_sha 更新成 HEAD 當驗證。legacy hash evidence 可 backfill type=source_code，缺失證據 unknown；不可捏造 observed_at 或 runtime result。
Evidence type：source_code（repo identity/path/line/symbol/hash）、git_commit（repo SHA/ancestry）、binary_artifact（approved local artifact locator/version/checksum）、configuration（approved config key/version/hash）、database_query（approved saved query ID/environment identity/redacted result digest/observed_at/TTL）、runtime_trace（trace ID/redacted digest/time/env）、knowledge_document（KB ID/version/section/hash）、user_decision（review reference）、test_result（test ID/build/result hash）。
必須將 evidence locator 當 untrusted input。僅 approved root/explicit artifact scope，拒絕 traversal、symlink escape、任意 URL、任意 executable。Oracle 不允許 Agent 生成任意 SQL 作 validator；僅現有核准 read-only query adapter，預設 manual revalidation，不自動呼叫生產環境。

## Freshness contract
區分 lifecycle_status 與 verification_status: verified | partial | unknown | needs_review | invalidated；scope applicability: applicable | wrong_branch | unknown。每個 evidence: unchanged | changed | missing | unavailable | expired | unsupported | verified_observation；回 reason codes 與 checked_at。approved 且未過期/未改變/足夠 supporting evidence 才 verified；任一 critical evidence 改變或無法驗證 -> needs_review/unknown，不自動宣告 false。invalidated 只在明確反證/人工審核。legacy stale -> historical；wrong_branch 永遠不能當 current result。
- File validator：用現有 resolveProjectFilePath 驗證路徑；比較實際 bytes hash、包含 dirty tree。對大檔使用 bounded streaming/取消，明確 size cap；行號/Symbol 變化先標需審查。後續可增加 region/symbol hash + dependency fingerprint，避免純行號變動造成過多 invalidation；第一版不得將變更檔案自動視為不影響。
- Git validator：record repo identity/branch/head，detached HEAD、Git unavailable -> unknown；透過 ancestry/diff/path evidence 判斷無關 commit，不能只看 HEAD；無可檢查的依賴則 unknown。repo 本身不是唯一 freshness 來源。
- Artifact/config：checksum/版本改變，標 needs_review；路徑不存在/權限不足 unknown；外部 artifact 必須已核准，不能擴大 filesystem scope。
- DB/runtime：觀察證據只表示特定環境與時間點，TTL 到期 needs_review；查詢已批准且使用者授權時才重新取得 redacted digest，snapshot hash 不能保證業務結論。記錄環境、query ID、摘要與時間，不保存 PII/secret。
- user_decision 以 review history 為證，不需要任意 Git change 就 stale。document/test 以版本/hash 判斷；不支持的 validator 明確 unknown。

## Lifecycle / API
memory_validate(project_id,memory_id or bounded ids,[mode=check|refresh],[reason])：預設唯讀檢查，refresh 按權限保存驗證 event；無自動 approval/reject/invalidate。返回 per-evidence result、aggregate、reason、checked_at、method、policy_version。若需要額外權限，明確阻礙。
propose: 存 snapshot；approve: transaction 前重新驗證可檢查 evidence，與候選 snapshot 不一致時要求重新審核，避免 TOCTOU；不把人類同意變成 verified。保留 30 天 expiry/原人工流程。review 時核對 supersession target、project/scope/branch。
query/context: 先狀態/scope policy，top candidates bounded freshness check，cache 以 evidence fingerprint/repo state/TTL 為 key；unknown 單列 warning，不混同 verified。保留 historical opt-in，但不進當前 fact context。不能靠 ranking 抵消權限。
核對 source_ref/commit_sha 存在與格式；source_kind/task 只有 task reference 並非 file proof。禁止向正式 DB 寫測試数据；所有 mutation 走受控 migration/API。

## Tests
使用 temp Git repo：相同 HEAD dirty 修改、無關 commit、相關 commit、branch switch、detached HEAD、missing file、hash mismatch、symlink escape、Git unavailable。模擬 JAR checksum、runtime TTL/環境不符、Oracle unavailable（mock adapter，無正式 DB）；approval 之前 evidence 被更改；stale 與 verified 排序、unknown 不誤報；跨專案 invalid ID；concurrent verify/delete/review；migration legacy rows unknown。記錄 error codes、bounded latency。
驗收：wrong branch/stale 被當 verified 0；known supporting file change 檢出 100% fixture；無關 commit 在證據完整時不誤標；缺證據明確 unknown；人工審核不退化。以已存 93 approved 做 read-only coverage report，但不批次自動補證據/批准。