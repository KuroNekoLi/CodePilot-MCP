# Workflow Coordinator V1 — Phase 2–3 Report

日期：2026-12-05（Asia/Taipei）  
Worktree：`/Users/linli/WebstormProjects/CodePilot-MCP-WPCoord-V1`  
Branch：`codex/workflow-coordinator-v1`  
Phase 1 起始 commit：`571d773e7f5230e0d9b326f31829e8c01e3a48ca`

## 範圍與正式環境保護

本階段沿用 Phase 1 Coordinator 與 BBC Pipeline，僅強化依賴/API 權限並建立獨立 staging。VPS 部署只建立 `migration-workflow-coordinator` 容器及 `migration_workflow_coordinator_data` named volume，使用既有 `migration` Docker network。沒有修改 Caddy、MySQL、既有服務設定或正式 BBC Pipeline 任務來源；沒有停止既有 worker、搬移正式 ledger/checkpoint、使用 Firebase 憑證或寫入 Firebase。既有正式 BBC Worker 僅執行唯讀狀態查詢。

Staging API 只綁定 VPS loopback `127.0.0.1:18090`，沒有 Caddy route 或公開 listener。macOS 驗收透過 SSH local forwarding 連線，無需公開 Coordinator API。管理及 worker token 分開產生並以 `0600` 權限保存於 VPS/local 私有路徑，不在 repo 或 image 中。

## 依賴安全性

修正前 `npm audit` 報告 6 個 findings（3 moderate、3 critical summary）；實際受影響依賴路徑為：

- `@modelcontextprotocol/client@2.4.0` → `cross-spawn@7.0.6`，Windows command injection 與 argument injection advisories。
- `@modelcontextprotocol/sdk@1.32.2` → `@hono/node-server@2.1.5`，request path proxy bypass 與 WebSocket ECONNRESET crash advisories。

使用精確 npm overrides 更新為 `cross-spawn@7.1.1` 與 `@hono/node-server@2.1.11`；npm lockfile 已更新並由 `npm ci` 驗證一致。修正後 `npm audit --audit-level=moderate` 為 0 vulnerabilities，`npm ls` 顯示兩個指定版本均為 overridden resolved dependency。沒有使用 `npm audit fix --force`。

## Coordinator 安全性修正

- Worker capability self-update 僅可移除既有能力，不能自行新增（包含 `firebase.publish`）。
- 建立任務要求 `bbc.pipeline` 能力且固定由 `DISCOVERY` stage 開始；寫入前再次驗證 credential，降低撤銷競態。
- Job、receipt、artifact 清單讀取要求有效租約與 fencing token；job 清單不回傳 checkpoint 內容。
- Artifact 下載改為 job-scoped API，並要求當前 fencing token 及該 job 對 artifact 的引用；移除可任意以全域 SHA 下載的路徑。
- Coordinator 模式的 `bbc_news_pipeline action=sync` fail closed，回傳 `BBC_COORDINATOR_FIREBASE_PUBLISHER_NOT_AVAILABLE`，不使用 Worker 的 Google ADC 寫 Firebase。舊的非 Coordinator legacy 流程未改動；staging 沒有 Firebase 身分。
- 新增回歸測試覆蓋 worker 權限提升、跨 stage 建立、artifact 下載租約隔離與 stale worker 拒絕。

尚未完成具伺服器端 fencing 的 Firebase Publisher。任一持有 Google ADC 並可直接呼叫 Firebase 的舊式 worker，仍可在 Coordinator 外部寫入；SQLite fencing 不能約束外部 Firebase IAM。Production central sync 必須保持停用，直到發布身分/權限邊界改為服務端並完成 Firebase Emulator/隔離專案驗證。staging API 沒有 Firebase 發布端點或 Firebase 憑證，因此本次沒有直接發布通道。

## Build 與程式驗證

- Docker Engine：本機 Docker Desktop 28.4.0，使用 `buildx` 成功建置 `linux/amd64` image。
- Image：`codepilot/workflow-coordinator:phase2-v1`，image ID `sha256:7ff8276d5f06a6c87055095e37d143f0e478a18c65adfd81a82a3010efec17be`，platform `linux/amd64`。
- 初次 build 發現 `.dockerignore` 未排除 macOS `node_modules`，導致跨平台 `Exec format error`；補齊忽略規則後 clean build 成功。未刪除既有 image、volume 或服務。
- `npm run test:coordinator`: 12/12 PASS。
- `npm run test:bbc-pipeline`: 12/12 PASS。
- `npm test`: 95/95 PASS。
- `npm run build`: PASS。
- `npm audit --audit-level=moderate`: 0 vulnerabilities。
- Docker Compose config：PASS。
- `git diff --check`、staging acceptance script `node --check`：PASS。

## VPS Staging 部署與資源

部署到既有 OVHcloud Ubuntu VPS `/opt/migration/apps/workflow-coordinator-staging`。部署前先唯讀盤點。Coordinator 使用專屬 container、SQLite/artifact named volume、獨立 admin/worker token、health/readiness endpoints、container restart policy、read-only rootfs、drop capabilities、no-new-privileges、log rotation、`256 MiB` memory、`0.25 CPU`、`64` PID 上限。對外僅 loopback bind，操作通道為 SSH tunnel。

部署前 / 部署後實測：

| 指標 | 部署前 | 驗收後 | 備註 |
|---|---:|---:|---|
| vCPU / RAM | 2 / 3.7 GiB | 2 / 3.7 GiB | 固定 VPS 規格 |
| RAM available | 約 1.3 GiB | 約 1.3 GiB | 取樣值；系統 cache 會波動 |
| Root disk | 17/38 GiB used，22 GiB free | 18/38 GiB used，21 GiB free | image/volume 建置後約增加 1 GiB |
| Coordinator 容器 | 不存在 | 20.08 MiB / 256 MiB，約 0.01% CPU | 驗收完成取樣 |
| MySQL | 約 560 MiB | 約 561 MiB | 容器仍 Up |
| LinLiNews | 約 448 MiB | 約 449 MiB | 容器仍 Up |
| TWSE Strategy | 約 450 MiB | 約 432 MiB | 容器仍 Up |
| Dictionary API | 約 99 MiB | 約 100 MiB | 容器仍 Up |
| Full Text RSS | 約 351 MiB | 約 354 MiB | 容器仍 Up |
| Caddy | 約 34 MiB | 約 14 MiB | 容器仍 Up；未修改設定 |

部署後六個原有容器均為 `Up`。既有 loopback HTTP 根路徑探測結果為 Full Text RSS 200，其餘 API 服務 404（根路徑不是其業務 health endpoint），因此這些 HTTP status 只證明 listener 可達，不能當作完整應用 health check。Coordinator `/healthz` 回傳 `{"status":"ok"}`；`/readyz` 回傳 `{"status":"ready","schema_version":1}`，Docker health 為 healthy。Coordinator 對主機僅顯示 `127.0.0.1:18090->8090/tcp`。

## VPS Coordinator API 驗收

使用 `scripts/coordinator-staging-acceptance.mjs` 經 SSH tunnel 呼叫實際 VPS API，並透過目前 macOS CodePilot 的 compiled BBC Coordinator client helper 操作 synthetic staging jobs。腳本使用隔離 workflow/job id，不讀取 `BBCNews_progress.csv`、不呼叫 YouTube、不使用 Firebase。

Summary：run `dcbdf2a1d452`，18 組 assertion 覆蓋下列 20 個要求項目；所有 assertion PASS：

1. Coordinator health check；2. readiness check；3. Worker registration；4. capability registration；5. 多 worker 原子認領；6. lease renewal；7. lease expiration；8. fencing token；9. stale worker rejection；10. checkpoint upload/download；11. SHA-256 integrity；12. artifact deduplication；13. quality receipt validation；14. publication state machine；15. publication idempotency；16. container restart；17. SQLite volume persistence；18. artifact volume persistence；19. unauthorized request rejection；20. worker credential revocation；另有 artifact size limit 與 CSV export assertions。

驗收確認跨 worker artifact 寫入遭拒、錯誤 SHA 遭拒、stale fencing token 的下載遭拒、到期 lease 下舊 worker API 請求遭拒、撤銷後 credential 遭拒；container restart 後 SQLite job 與 artifact volume 內容可讀回。CSV export 只含 staging synthetic rows。

Quota 設定有上限與程式保護，但本次沒有填滿 1 GiB quota 壓力測試。checkpoint/artifact SHA 驗證證明資料完整性，不代表 worker quality receipt 是獨立第三方簽章或可信品質評估。

## macOS Worker 驗收

以獨立 `linli-mac-staging` credential 從 macOS 透過 SSH tunnel 完成 registration、capability registration、中央 synthetic job claim、lease renew、checkpoint upload/download 與 artifact upload/download；不需要 `BBCNews_progress.csv`。此驗收使用當前 repo 編譯出的 Coordinator BBC client helper，而不是將使用中的舊式正式 BBC connector/worker 改指向 staging。正式 worker 只做唯讀狀態查詢，當時仍有正式任務執行；其 credential、任務來源與 Firebase 未動。

## Rollback

`0.1.0/CodePilot_MCP_Mac_Setup/scripts/rollback-coordinator-staging.sh` 提供只停止 staging Coordinator 與切換到指定前版 image tag 的操作，使用 `bash` 執行。停止時保留 SQLite/artifact named volume；不得使用 `docker compose down -v`。目前 staging 對外只綁 loopback，停止該單一服務不影響其他 container。

遠端手動步驟（先設定 staging 目錄與有效舊 image tag）：

```sh
cd /opt/migration/apps/workflow-coordinator-staging
sudo bash ./rollback-coordinator-staging.sh stop
sudo bash ./rollback-coordinator-staging.sh image <previous-image-tag>
```

Rollback 操作本身未執行，避免中止仍在提供驗收的 staging 服務；也未演練從 volume 備份還原。保留目前 image 與 volume，執行前應先確認目標舊 image 存在。

## 未完成與下一階段

- Windows 實機尚未驗收：使用隔離 Windows worker、專屬 token 與相同 SSH/VPN 授權通道；驗證 Windows runtime 啟動、register/capabilities、claim/renew、Checkpoint round-trip、lease expiry/stale rejection、artifact hash 與 credential revocation。只使用 synthetic job，不接正式 ledger/Firebase。
- 尚未建立/演練服務端 fenced Firebase Publisher；Coordinator central mode 的正式 sync 保持 fail closed。
- 未做 1 GiB quota 壓力測試、volume 備份還原演練與 rollback 實際切換。
- HTTPS 由 SSH tunnel 加密承載；未設定公開 HTTPS/Caddy route，Coordinator 沒有 public API exposure。
- 隔離專案 Memory Gateway ID 為 `p_463df620043043c6966d3107950e9c0d`。查詢未找到已核准的相關知識。Phase 1 候選 `m_e0636c933a844e4bb077d6b10cbe86ba` 的 review 呼叫回覆 `MEMORY_EVIDENCE_REVIEW_REQUIRED`；本階段新增候選的正常 proposal 呼叫回覆 `MEMORY_EVIDENCE_PATH_DENIED`。因此目前沒有本階段候選可列為已提交或已核准，也沒有讀回驗證；需要 Memory Gateway 管理者修正此專案的證據路徑授權後，再提交 claim-sized proposals 並走 review/readback。未以其他方式寫入或繞過 Gateway。
