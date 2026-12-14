# BBC Coordinator 正式部署

本機的輕量部署入口為 `node scripts/deploy-coordinator-production.mjs`。它沿用既有 VPS SSH 身分、`/opt/migration/apps/workflow-coordinator-production/compose.yml`、既有 Coordinator Admin API 與 `backup-coordinator.sh`；不建立新平台、不把 Admin/Firebase 憑證傳回本機，也不操作其他 Compose 專案。

## 部署前

- 確認變更已提交並推送至 `main`，且工作樹乾淨。入口會拒絕部署未推送的 commit。
- 使用已核准的 SSH 私鑰與已驗證的 `known_hosts`；VPS 帳號需可 `sudo -n` 執行正式部署所需 Docker 操作。
- 本機需有 Git、Node.js 22+、OpenSSH `ssh` 及 `scp`。不要把私鑰、Coordinator Admin Token 或 Firebase Publisher 憑證放進參數或聊天。

PowerShell 範例：

```powershell
node scripts/deploy-coordinator-production.mjs `
  --identity "$env:USERPROFILE\.ssh\ovh-vps-ed25519" `
  --commit HEAD
```

預設主機為已核准的 `ubuntu@15.235.244.186:22`。如需不同已核准主機，使用 `--host user@host`；不要以參數傳管理憑證。

## 部署保護與流程

入口先確認部署 commit 等於 `main` 及 `origin/main`，再以 `git archive` 傳送該 commit 的 Coordinator build context。VPS 以該完整 commit SHA 建置 image，驗證 OCI revision label，並以 image 的正式 `node` 執行身分確認 BBC Publisher 所需的 Learning Kit 檔案可讀。

遠端腳本只使用 `workflow-coordinator-production` Compose 專案與服務：

1. 驗證現有 image、容器和 prebuilt-image Compose 設定；保存非 Coordinator 容器清單及 SQLite/Artifacts 掛載資訊。
2. 建置目標 image，接著透過容器內受控 Admin API 啟用 Maintenance。
3. 等待 `drained=true` 且 running count 為零。逾時時停止部署並保持 Maintenance，讓有效租約完成；不得強制終止工作。
4. 將舊 image tag 寫入受限權限的回滾紀錄，先確認備份檔案系統至少有 5 GiB 可用，再把既有 `backup-coordinator.sh` 的暫存放在 `/opt/migration/backups/workflow-coordinator-production/.tmp`，建立 SQLite 與完整 Artifacts 備份。暫存不使用小容量 `/tmp` tmpfs。
5. 原子更新正式 `.env` 中唯一的 Coordinator image tag，只對目標服務執行 `compose up -d --no-deps --no-build --pull never --force-recreate`。沒有 `down` 或刪除 volumes 的步驟。
6. 驗證 `/healthz`、`/readyz` 的 schema v3、執行 image 的 commit label、掛載不變及其他容器 ID 不變，再以相同 generation 關閉 Maintenance。
7. 更新後驗收失敗時，恢復保存的 image tag，只重建 Coordinator，驗證 ready 與掛載後才關閉 Maintenance。若安全回滾驗證失敗，保持 Maintenance 並停止，不碰資料卷或其他服務。

Maintenance 狀態與部署鎖可讓部署安全重跑；備份或建置失敗後，只有在原 generation 仍有效、正式容器仍使用保存的舊 image、Compose 只指向舊版或本次目標時才可續跑。若 Maintenance 原本由其他管理者啟用或狀態不符，入口會拒絕接管。SQLite 與 Artifacts named volumes 由既有 Compose 定義保留，備份目錄為 `/opt/migration/backups/workflow-coordinator-production`。

部署完成只證明 Coordinator image 與服務健康，不代表 BBC Pipeline 已端到端完成。仍須由已授權 Windows Worker 接續中央租約，完成原生 ELP 驗證、server-owned Firebase 發布與讀回、Coordinator `COMPLETED` 及 CSV 投影驗收。


## Cross-platform read-only status

The VPS owner can install the checked-in scripts/coordinator-production-status.py
as the executable /usr/local/bin/codepilot-coordinator-status in a protected
location and explicitly authorize the SSH account to run it with the existing
required read privileges. Do not grant broad new Docker or sudo rights just for
this probe. Without required permissions, fields are null/unknown/unavailable.
The helper never deploys, releases locks, changes Maintenance, reads secret
values into its output, or alters data volumes. It reports health/readiness,
running image revision, the saved deployment target (when present), lock
observation, and Maintenance generation/running count/drained state. The
snapshot is not authorization for deployment; use the existing deployment
entrypoint and its actual lock/drain checks. The remote deployment shell is
always sourced from the pushed commit with LF line endings.

## Coordinator V6 Publisher extraction

See [FIREBASE_PUBLISHER_V6.md](FIREBASE_PUBLISHER_V6.md) for the independent
Publisher image and service configuration. V6 requires one Coordinator cutover
to remove its embedded Firebase executor and migrate Maintenance V2 storage
schema 4 to 5. That first cutover uses the existing Coordinator deployment
supervisor and one GLOBAL Safe Drain. Subsequent Publisher-only updates must use
PUBLISHER scope and must not recreate the Coordinator.

The production Coordinator deployment currently has no Publisher-only
supervisor. Its overlay, Publisher credentials and fixed PUBLISHER deployment
entrypoint must be installed and independently verified before enabling
Publisher production deployment. Keep Firebase credentials mounted only in
the Publisher container after the cutover. Do not run `docker compose down` or
manually release maintenance to recover a failed deployment.

### 2026-12-11 V6 Coordinator cutover

GitHub Actions Coordinator run #89 deployed main commit
`b1deea1760098d18eb954fc3214492e93881c95d` as immutable digest
`sha256:5e33e0ab77f03fca05e1057680cabc22c94456a0fde2673097841dd6c4ab84f3`.
The VPS verified readiness, recreated and started the Coordinator container,
and reported release of the owned maintenance session. The pull plus digest
verification took approximately 22 minutes 03 seconds; Docker reported some
existing layers but did not record transferred bytes or an OCI manifest diff.

This receipt covers the initial Coordinator cutover only. Publisher image
`ghcr.io/kuronekoli/codepilot-publisher@sha256:56782e73ee8ac730a69e578f39ff28ecddc82de1fceddec088c2502d576ca935`
is a GHCR candidate and has not been deployed. Production Firebase publication,
Publisher rollback, VPS resource measurements and Publisher-scoped cutover
remain pending. See [FIREBASE_PUBLISHER_V6.md](FIREBASE_PUBLISHER_V6.md) for
the complete receipt and evidence limits.

Local regression: npm run test:vps and python -B scripts/coordinator-production-status-test.py. The Python tests mock VPS observations; they do not connect to production.


## GitHub Actions / GHCR

See [COORDINATOR_CICD.md](COORDINATOR_CICD.md) for the change-aware image pipeline, digest-based deployment and owner provisioning. The legacy SSH build remains available.

## Incremental production backup (v2)

The owner-installed incremental helper creates a SQLite online backup before every
actual deployment, verifies integrity, and copies only missing SHA-256 objects
into incremental-v1/objects. Each immutable snapshots/<UTC stamp> directory
contains coordinator.sqlite3 and backup-manifest.json. Restore into a separate
empty staging directory using that SQLite file and the shared objects directory
as the artifact root; verify the manifest and all registered hashes first.
The last seven verified SQLite snapshots are retained; shared objects are not
garbage-collected automatically. Legacy tar archives are not automatically removed.
This local backup is not offsite disaster recovery. The original full-backup
script remains available for manual/offsite use.
Production normally deploys GHCR immutable digests. After successful registry
deployment, keep the current image, immediate rollback image and every image
referenced by a container; prune only other production Coordinator references.
The legacy manual build remains an explicit emergency fallback.
Install the new root-owned backup and retention helpers together with the fixed
deployment script before enabling this version of CI deployment.

## Phase 7.6 configurable YouTube discovery
The Coordinator is the authority for YOUTUBE_DISCOVERY_DAYS (default 3; integer 1..30).
Workers read the effective policy from each discovery sweep; the job admission gate
uses the same server setting. Status exposes discovery_policy.retention_days.
To change to seven days, set YOUTUBE_DISCOVERY_DAYS=7 in the production deployment
environment, ensure the production Compose service forwards that variable, and
recreate only the Coordinator through its approved Safe Drain procedure.
Do not use a worker-local environment override. Invalid settings fail closed.
Changing the window is not an instruction to delete materials, existing jobs, or
Firebase objects. Historical BBC cleanup is a separate maintenance operation.


## ELP private projection activation

Content Projection is performed exclusively by the external Firebase Publisher using its existing authorized identity. The retired Coordinator-specific WIF identity and provisioning contract must not be recreated. The Coordinator validates the live publication claim and Publisher receipt, and retains the off-only readiness field for existing deployment checks. See [Publisher-first Projection](ELP_PUBLISHER_PROJECTION_R1.md) for the architecture. Use the existing Publisher activation, maintenance, Safe Drain and rollback procedures for configuration changes.
