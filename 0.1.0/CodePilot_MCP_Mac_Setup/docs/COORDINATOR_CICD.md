# Coordinator CI/CD V2 — Change-aware Deployment

## Coordinator 架構與觸發條件

GitHub Actions workflow: `.github/workflows/coordinator-cicd.yml`。
Firebase Publisher candidate workflow: `.github/workflows/publisher-cicd.yml`.

- Pull request：執行 Coordinator 與 Publisher 專屬編譯及回歸測試，但略過耗時的 macOS／Windows Runtime 規劃與矩陣；不發布 Image、不進入正式環境。Runtime 相容性問題可能在合併後才被發現。
- Push main：完整驗證成功後，計算 SHA-256 Build Fingerprint；若上一個 main workflow 已有成功部署收據且指紋相同，直接跳過 publish 與 deploy。其餘情況查詢 GHCR 的 `fp-<fingerprint>`。命中時不 Docker Build、不重複 Push；缺少 Manifest 才建置、Smoke Test、Push，再以 Digest 拉取並檢查標籤。授權、網路或 Metadata 錯誤直接失敗。
- Push、手動及每週排程仍走既有 Runtime 規劃與 gate（依既有政策重用有效平台證據或執行矩陣）；push 的 Publisher／Coordinator 發布與部署必須等候 gate 成功，PR 的略過不會放寬發布門檻。
- Deployment：預設停用。完成 owner provisioning 後，可由 workflow_dispatch 勾選 deploy，或以 repository variable 開啟自動部署。部署 job 使用既有 VPS 部署入口，不在 VPS Build，不傳送整包原始碼；只傳送已提交的部署腳本。部署前再次檢查 main 是否仍為目前執行版本。
- Gateway：既有 Runtime 建置與更新流程不變。本次 CI/CD 範圍僅為 Coordinator；Gateway-only 修改不應導致 Coordinator Image 重建。

## Publisher 驗證與獨立發布

`publisher-cicd.yml` 使用 Publisher 自己的測試、Fingerprint、GHCR image
與 Registry BuildKit cache，發布後產生 immutable candidate receipt。單純
Publisher 修改不會改變 Coordinator dependency fingerprint。

PR 與 `main`／`fix/elp-content-vnext` push 不再各自啟動重複的 Publisher
workflow；PR 在 Coordinator 驗證成功後執行 Publisher 專屬檢查，push 則還
必須等 Coordinator Runtime gate 成功。已由 Coordinator 成功執行的共用
contract suites 只跑一次。Publisher 的 `workflow_dispatch` 仍保留完整驗證，
且 Publisher 發布與正式部署仍各自受原有成功依賴、分支、環境及部署開關保護。

目前 Publisher workflow 僅發布候選 Image，未連接 Production SSH。正式
部署前必須先安裝並驗證 owner-approved Publisher supervisor、PUBLISHER
maintenance runner、Compose overlay 和 rollback/receipt contract。不得用
Coordinator 的 GLOBAL deployment entrypoint 更新 Publisher。

## Fingerprint 合約

`Dockerfile.coordinator` 使用明確的 COPY 輸入；`tsconfig.coordinator.json` 只編譯 Server 與備份／驗證工具的相依閉包。Coordinator 不再包含 Firebase 寫入程式或 Firebase service account provider；只保留發布 API、最小發布目標設定及品質狀態權威。
`coordinator-build-fingerprint.mjs` 解析本機 COPY 路徑，讀取 Git Tree 中的原始 Blob 位元組、路徑及 mode，依固定排序計算 SHA-256；包含 Dockerfile、Docker Ignore、相關 Git Attributes、Fingerprint 與 Release 規則，以及 linux/amd64 平台和可選 Build Epoch。禁止 COPY .、ADD、未知 COPY 語法、RUN context mount，防止未追蹤的建置依賴。
普通 Gateway／文件變更不影響指紋；隨 Image 整包複製的 Learning Kit 文件仍屬建置輸入。共享 package.json 與 package-lock.json 的變更保守觸發重建。Coordinator 使用獨立 GHCR Registry BuildKit Cache；Publisher 有獨立 Dockerfile、依賴閉包、Fingerprint 與 Cache，詳見 [Firebase Publisher V6](FIREBASE_PUBLISHER_V6.md)。

`COORDINATOR_BUILD_EPOCH`：選用 repository variable，維護者可變更其值並手動重跑 workflow，主動刷新 mutable Node base image 或 apt 安全更新。它不是完全可重現建置的保證；目前 base image 與 apt 仍可能變動。正式環境必須確認 VPS 架構支援 linux/amd64。


## V2 部署決策與收據

`verify` 始終執行原有編譯與回歸測試，並在成功後執行
`scripts/coordinator-deployment-plan.mjs plan`。只有 main push 具有合格前序
workflow run、同一個 build fingerprint 與完整部署收據時，才輸出
`decision=skip`，整個 publish/deploy job 都跳過，不登入 GHCR/VPS，
不進入 production environment，不取得 Maintenance。
決策與 fingerprint 顯示在 GitHub Actions Step Summary。

收據是同一 repository、同一 workflow 的
`coordinator-deployment-receipt-<run_attempt>` Artifact，記錄 commit、
fingerprint、immutable image digest、image revision、run ID/attempt、原始
已驗證 run ID 與結果。只在正式部署入口成功返回（包含已運行相同
digest 的 no-op）後寫入；已過時的 main 提交不寫收據。
純本機／文件變更則承接前序收據，不聲稱重新部署。
驗證 job 的 GitHub token 僅需 contents:read 與 actions:read；
不新增 VPS 權限，也不把憑證寫入收據。

缺少、過期、格式錯誤、讀取失敗、前序未成功、版本不符，或連續 push
使需要部署的前序被取消／跳過時，保守走原有 publish/deploy 驗證入口。
不能只比較單次 git diff，也不能把 GHCR 已有 image 當成成功部署。
V2 首次上線尚無收據，亦走此路徑；相同 digest 的 VPS 最後防線仍維持，
正常情況下不加鎖、不重啟。手動 workflow_dispatch 保留原有 deploy 選項，
不受此 skip gate 限制；AUTO_DEPLOY 未開啟時仍不自動部署。
變更 Build Epoch 同樣會影響指紋。若正式環境曾經由 CI 之外的手動
部署或回滾變更，請使用 workflow_dispatch deploy=true 重新驗證，
因為 skip 收據是 CI 的最後成功證據，不是每次對 VPS 的即時探測。

## Coordinator 部署入口

1. 將此 workflow 合併至 main。先只啟用 CI + GHCR，確認首輪 image publish、digest、smoke 都成功。GitHub Actions 使用最小權限 GITHUB_TOKEN（publish job 才有 packages:write）。
2. GHCR package 名稱固定為 `ghcr.io/kuronekoli/codepilot-coordinator`。維持 package 私有，確認與本 repository 關聯及 Actions 存取權。VPS 的實際 Docker 執行帳號須由擁有者完成 GHCR 唯讀認證（通常是執行 sudo Docker 的帳號）。不要將 token 寫入程式碼、SSH 指令參數或輸出。
3. 以獨立 ed25519 公鑰執行 `scripts/install-coordinator-ci-deployment-identity.sh`（root），建立 `codepilot-deploy` 身分。其 `authorized_keys` 強制執行固定 digest 命令並停用 shell、PTY、agent 與 port forwarding；固定 root-owned 部署程式只接受 digest、revision、fingerprint，sudoers 僅允許該固定程式。不可複製個人 SSH key，不授予 CI 任意 sudo 或 Docker 權限。
4. 建立 GitHub Environment `coordinator-production`，僅允許 main；依可用 GitHub 方案配置 required reviewers／deployment protection。設定 Environment variable `COORDINATOR_DEPLOY_HOST=codepilot-deploy@<VPS host>`，以及 secrets `COORDINATOR_DEPLOY_SSH_KEY`、`COORDINATOR_DEPLOY_KNOWN_HOSTS`。Known Hosts 必須使用獨立核對的 Host Key，不降低既有 SSH 驗證限制。
5. 由擁有者確認既有部署入口授權符合 CI 使用情境，先手動 workflow_dispatch deploy 驗證。安全保護不適合自動部署時，維持手動部署。最後才設定 repository variable `COORDINATOR_AUTO_DEPLOY=true`。未設定時絕不自動連線 VPS。

## 部署契約

CI 輸出 image@sha256、image_revision、fingerprint、rebuilt。部署使用固定 Registry 名稱及 immutable digest。Image revision 是實際建置來源 commit，可能早於目前 main（內容相同時重用），而 deployment source commit 是部署腳本版本，兩者不得混淆。

VPS 在既有 flock 保護下拉取 Digest，核對 revision 與 fingerprint，建立 digest 專屬的本地 Compose Image Alias。若已運行同一 Image ID、readiness 正常、Maintenance 已解除且無未完成部署 state，直接成功離開，不重啟。
不同 Image 才執行原有 Maintenance、Safe Drain、備份、Compose recreate、healthz、readyz/schema v3、Image ID 與 revision、volume/其他服務不變性驗證及必要回滾。VPS 端保留舊 Image 與備份。超時、鎖衝突或認證失敗不強制解除鎖或中止租約。

舊的手動 SSH Build 模式保留。Digest 模式只呼叫 VPS 固定 `deploy` SSH command，不能上傳或執行 CI 提供的 shell 腳本；額外參數為 --image、--image-revision、--fingerprint，必須三者同時提供，並使用已推送且乾淨的 main。
新版唯讀 Status Helper 可回報 image_build_fingerprint 與 image_digest（若沒有權限、舊版 Image 或無法證實 digest 則 null）；Gateway 可解析舊 Helper 結果。Helper 必須由擁有者依既有正式安裝與授權流程更新。

## 驗收

本機：`node --test scripts/coordinator-build-fingerprint.test.mjs`、`bash scripts/coordinator-image-release.test.sh`、`tsc -p tsconfig.coordinator.json`、`tsc -p tsconfig.coordinator-tests.json`。Registry 模擬測試不連線 GHCR 或 VPS。
V2 額外執行 `node --test scripts/coordinator-deployment-plan.test.mjs`，覆蓋指紋未變、變更、缺失收據、前序失敗、重跑與收據承接。正式驗收需實際驗證首次收據建立、純 Gateway／文件提交 skip publish/deploy 且 VPS PID/啟動時間及 Maintenance generation 不變、Coordinator 修改建置新 image、重試部署不重建、部署鎖、Safe Drain、Backup、Rollback 與 Status；不可用本機模擬測試替代。

## V2 正式驗收紀錄

2026-12-09（Asia/Taipei）首次上線：commit `c9905b2`，GitHub Actions
[48188490200](https://github.com/KuroNekoLi/CodePilot-MCP/actions/runs/48188490200)。
8 項 Fingerprint/Decision 測試與 88 項 Coordinator/Publisher 回歸測試通過。
因前版無收據而走既有部署驗證路徑；GHCR fingerprint image 命中，
VPS 確認相同 digest 已運行（no restart or maintenance required），
並成功上傳 `coordinator-deployment-receipt-1`。正式映像仍為 `510f69b`，
不必因本次 CI/CD 控制面變更更新 Gateway 或 Coordinator Runtime。
本份文件更新亦作為後續 doc-only skip 的驗收輸入；以實際 Actions
`verify` 成功、`publish` 與 `deploy` skipped，以及 VPS 啟動時間與
Maintenance generation 不變為通過條件。
