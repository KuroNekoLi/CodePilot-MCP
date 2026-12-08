# Windows CodePilot — BBC 同步接入指引

目的：讓新的 Windows 電腦使用同一個 VPS Workflow Coordinator，接續 Mac 已遷移的 BBC 任務，不複製舊電腦資料，也不取得 Firebase 發布私密憑證。此文件是 Windows 接入操作指引，並非 Windows 實機通過報告。

## 1. 安裝 Windows Runtime

使用最新已驗收 main；先安全更新 Gateway 並刷新 Connector，確認工具有 action=preflight。參考 [共用安裝指引](CROSS_PLATFORM_SETUP.md) 與 [Windows Agent Setup Prompt](WINDOWS_AGENT_SETUP_PROMPT.md)，在 Windows 使用獨立的 OpenAI Secure MCP Tunnel、Runtime key、Connector，先完成 hello 及 ready 驗證。

在專案的 `0.1.0/CodePilot_MCP_Mac_Setup` 目錄使用 Node.js 22+、Git、npm；確認 Windows OpenSSH Client、FFmpeg/ffprobe、yt-dlp、實際可用的 ASR 工具與模型、Python 及 ELP Kit/Native Validator。工具清單是本機能力偵測資訊，不是階段授權或品質收據。缺少必要工具時，保存 Checkpoint 並交回其他 Worker；不得偽造收據。

## 2. 建立 Windows 專屬 SSH 連線

OpenAI Secure MCP Tunnel 是 ChatGPT 到 Windows Gateway 的連線；以下 SSH local forward 是 Windows 到 VPS Coordinator 的另一條連線。

由 VPS 管理者提供既有正式主機、SSH 帳號及已核對的主機金鑰指紋，並核准 Windows 專用公鑰。不可複製 Mac 私鑰，不可公開 Coordinator 18092。用 Windows OpenSSH 在目前帳號下建立專用 key，管理者僅取得公鑰；先用可信渠道核對 VPS host key，將其存入該帳號的 known_hosts。

PowerShell（先替換範例值）：

```powershell
$VpsHost = 'user@your-approved-vps'
$Key = Join-Path $env:USERPROFILE '.ssh\codepilot-vps-windows'
ssh-keygen -t ed25519 -f $Key
# 完成公鑰授權及 known_hosts 核對後，在獨立終端執行：
ssh.exe -N -T -i $Key -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:18092:127.0.0.1:18092 $VpsHost
```

非互動連線需能透過已解鎖的 ssh-agent 或符合本機安全政策的專用身分使用 key。若 SSH 未能認證，修復授權，不關閉 host key 驗證。保持此終端運行；另開 PowerShell：

```powershell
Invoke-RestMethod http://127.0.0.1:18092/readyz
```

必須回報 ready。此為連線健康檢查，不等於 Worker 已驗證。Windows 可使用共用 Supervisor：完成公鑰核准、known_hosts 與 SSH 認證後，執行 node scripts/bbc-coordinator-tunnel.mjs install <user@host> <absolute-key-path> 18092。它透過目前登入使用者的 Task Scheduler 啟動並在執行期間自動重連；保留嚴格 host key 驗證。必須實機核對排程與 readyz，不視為已驗收。Mac LaunchAgent 不適用於 Windows。

## 3. 取得獨立中央 Worker Credential

請 VPS 管理者透過既有受控 Coordinator admin provisioning（`scripts/bbc-coordinator-bootstrap.mjs worker` 或正式管理入口）註冊 Windows 專屬 worker_id、device_id 與 platform=win32。BBC Worker 的 `bbc.pipeline` 是完整 BBC Workflow 授權；bootstrap 預設即使用此範圍，不需要逐項核准階段能力。它不授予 Coordinator 管理員或其他 Workflow 權限，也不允許 Worker 發布 Firebase。

註冊後，透過 BBC Skill 的 `action=capabilities` 更新本機實際偵測到的工具，例如 `youtube.download,asr,subtitle.generate,subtitle.review,learning.content,elp.kit.validate,elp.native.validate,bbc.classify,bbc.library.write`。這些值只供工具可用性檢查及任務分配最佳化；Coordinator 仍要求每個階段實際產出 Artifact、Quality Receipt 與 ELP Native Validation 證據。若某工具不存在，保存 Checkpoint 並交回可接續的 Worker。Bootstrap 會依執行 OS 設定 platform；Windows Worker 的正式註冊須由 Windows 上受控 provisioning 執行，或由能明確指定 `platform=win32` 的正式 Coordinator admin 入口執行，不冒用 Mac 身分。不要把 admin token 發給 Worker。

VPS 管理者將一次性 Worker Credential 經核准安全渠道交付後，Windows 使用者依下一段將 token 存入 DPAPI；Launcher 以該 token 驗證中央已註冊能力。不要將能力清單或 Worker ID 當成授權憑證。

將一次性 Worker Credential 透過核准安全渠道交給 Windows 使用者，於本機隱藏輸入提示保存：

```powershell
node scripts/codepilot.mjs key bbc-worker
```

這是 BBC Worker token，和 OpenAI Runtime key 不同。Windows 透過目前使用者的 DPAPI 加密存放，Launcher 啟動時自動載入。不得貼進 ChatGPT、Git、JSON 或命令參數，也不得讀回輸出至聊天。

## 4. 持久化中央 Authority

修改既有 `%APPDATA%\CodePilotMCP\config.json` 的 env 區段（保留 Tunnel ID、其他現有設定）：

```json
{
  "BBC_WORKFLOW_COORDINATOR_URL": "http://127.0.0.1:18092",
  "BBC_WORKFLOW_WORKER_ID": "<管理者註冊的獨立 Windows Worker ID>",
  "BBC_WORKFLOW_REQUIRE_COORDINATOR": "1",
  "BBC_WORKFLOW_ARTIFACT_DIRECTORY": "C:/Users/<使用者>/.codepilot-mcp/bbc-artifacts"
}
```

將範例替換為實際絕對路徑。不要設定為 0；中央失聯時必須 fail-closed，禁止回退至本機 CSV/SQLite 或直接 Firebase 發布。保留原 Mac 的 Maintenance/Legacy 設定，不由 Windows 修改。

```powershell
node scripts/codepilot.mjs doctor
node scripts/codepilot.mjs connect
node scripts/codepilot.mjs status
```

Gateway 重啟後須保持中央配置；確認 process_running、healthy、ready 均為 true。重新連線 Windows Connector 或開新 ChatGPT 對話，確認最新工具包含 publication-prepare/status。

## 5. 首次使用與驗收

在 ChatGPT 選擇 CodePilot MCP - Windows，先呼叫 action=preflight，依回傳的 SETUP_REQUIRED / UPDATE_REQUIRED / BLOCKED 及 next_actions 修復；READY 後要求查詢 BBC 中央狀態（`bbc_news_pipeline action=status`）。必須讀到 authority=vps-coordinator；中央不可用、未認證、Maintenance 中或 schema 過期就停止認領，修復連線後再接續。

確認無誤後，只需輸入「BBC 同步」。每次依 Coordinator 租約認領任務，下載共享 Artifact、驗證 SHA-256、沿用 Checkpoint、定期 Heartbeat，完成原音與字幕／教材語意複核、L5 和 ELP Native Validation。依既有 server-owned Publisher 發布並讀回 Firebase，再由中央更新 COMPLETED/CSV。確認 Publication/Readback、中央 COMPLETED 與 CSV 均驗收通過後，刪除該 Video ID 專屬的本機生成目錄和暫存檔；仍在執行或可恢復的任務及其他使用者檔案須保留。

不需要 Mac 的 CSV、TXT、SQLite、歷史工作目錄、原始音檔或 Firebase Credential。未遷移完整的歷史任務仍隔離；不得重做已完成的可信工作。Mac 可關機，前提是 Windows 的 SSH、Runtime 與中央共享產物均已就緒。

### 可交給 Windows Agent 的 Prompt

> 使用本 repo 的 Windows CodePilot BBC 同步指引完成新 Worker 接入。先驗證 Windows Runtime、獨立 SSH local forward、中央 Worker ID 與 DPAPI 憑證配置，確認重啟後仍為 vps-coordinator。需要 VPS 管理者授權時列出精確操作，不暴露任何 token 或複製 Mac 金鑰。先查中央狀態，不依賴 Mac 檔案。已取得獨立 Worker 授權及確認中央可用後，執行 BBC 同步：接續一筆可恢復任務，驗證共享 Artifact SHA-256，沿用品質證據並完成剩餘工作。維持 Lease、Fencing、Quality First、Fail-closed；只使用 VPS Publisher。若缺少原生驗證能力，安全交回具能力 Worker。最終回報 Windows Runtime 身分、中央 authority、Job/Checkpoint 恢復證據、必要品質收據與正式 Publication/Readback、中央 CSV；未實測的項目不得宣告通過。

## 6. 常見問題

| 問題 | 處理 |
|---|---|
| BBC_COORDINATOR_UNAVAILABLE | 先檢查 SSH 終端、18092 轉發與 readyz；不要反覆認領或回退 Legacy。 |
| BBC_COORDINATOR_CONFIGURATION_REQUIRED | 檢查持久化 config.json，保留 REQUIRE_COORDINATOR=1。 |
| BBC_COORDINATOR_WORKER_CREDENTIALS_REQUIRED / 401 | 核對獨立 Worker ID、正式註冊與 DPAPI 保存的 token；必要時由管理者重新核發。 |
| BBC_MAINTENANCE_DRAINING | 由正式管理入口確認維護狀態，不自行改 SQLite。 |
| 原生驗證能力缺失 | 保存 Checkpoint，依正式租約流程交給已具能力的 Worker。 |
| 發布工具未出現 | 更新 Windows Runtime，刷新對應 Windows Connector。 |

## 7. Coordinator Safe Drain 部署操作

正式 VPS 部署請使用 [Coordinator 正式部署入口](BBC_COORDINATOR_PRODUCTION_DEPLOYMENT.md)。入口依既有 Compose、Admin API 與備份腳本執行 Safe Drain，只重建 Coordinator，保留 SQLite/Artifacts volumes，並在失敗時安全回滾。不得以手動重建容器或 `action=maintenance-enter` 取代中央 Safe Drain；Coordinator Admin Token 僅留在 VPS 受控容器環境。

Safe Drain 期間，新 Worker／Publisher 認領會被拒絕；已持有租約的 Worker 可續 Heartbeat、Checkpoint 並交回租約，已開始的 Publisher 可完成。必須等中央回報 `drained=true` 且 `running_count=0` 才更新服務。部署後以相同 generation 關閉 Maintenance；錯誤 generation 或仍有執行中的工作會被拒絕，不得直接改 SQLite。從 Coordinator schema v2 首次升級時，啟動會自動啟用持久 Safe Drain；確認 drained 才用回傳 generation 開放認領。

正式驗收以實體 Windows 不依賴 Mac 歷史目錄的恢復、品質與遠端讀回證據為準；本文不代表該驗收已完成。

## Preflight 與正式模式

未設定中央時預設拒絕認領，不建立本機 BBC Ledger。只有明確設定 BBC_WORKFLOW_MODE=legacy、沒有中央 URL 且 REQUIRE_COORDINATOR 未啟用，才使用相容流程。

PATH 不足時可在 Launcher env 設定 YT_DLP_PATH、FFMPEG_PATH、FFPROBE_PATH、PYTHON_PATH、BBC_WHISPER_PATH、BBC_WHISPER_MODEL、BBC_ELP_NATIVE_VALIDATOR。Native Validator 設為真正可執行的驗證入口（支援 --help），偵測結果不等於原生驗收。Whisper 模型須確認來源與相容性；缺少階段工具時保存 checkpoint 並交回。


## Full Trust 自動初始化

正常使用 action=run；action=bootstrap 只準備環境、不認領，action=preflight 只讀。已存憑證優先驗證重用；缺少時僅使用管理者預先配置的獨立註冊入口。Full Trust 不等於 VPS Admin；一般 SSH 通道也不等於委派註冊。不要要求 Agent 搜尋或擷取 Admin Token。

管理者可在受信任的管理端部署 scripts/bbc-worker-enrollment-provider.mjs，重用現有 POST /api/v1/admin/workers。管理端自行配置原有中央 URL/admin 授權及 BBC_ENROLLMENT_ASSIGNED_WORKER_ID、BBC_ENROLLMENT_ASSIGNED_DEVICE_ID、BBC_ENROLLMENT_ASSIGNED_PLATFORM，將入口限制為該裝置的已認證呼叫（例如專用 SSH key 的 forced command，禁止其他指令、PTY、轉發及 agent forwarding）。管理端入口需要已 build 的 dist；不要在 Worker 上配置管理憑證。每個裝置分別委派，不能共享身份。管理端腳本只能向授權 Worker 回傳自己的 Worker Credential，固定 bbc.pipeline，不允許任意指定身分/能力/中央目的地。

在 Worker Launcher env 由管理者設定 BBC_WORKER_ENROLLMENT_PROVIDER（受信任的本機絕對路徑可執行入口），或 BBC_WORKER_ENROLLMENT_SSH_HOST 與 BBC_WORKER_ENROLLMENT_SSH_IDENTITY（專用已核准 SSH 身分，非普通 VPS Shell）。入口由 stdin 收到 JSON：coordinator_url、platform、可選 worker_id；成功回傳僅包含 worker_id 與 credential 的 JSON。這是受保護的程序通道，不可在聊天或 log 顯示。未配置入口時回傳 ADMIN_ENROLLMENT_PROVIDER_REQUIRED，不自行推測或繞過。若憑證或授權遭撤銷，停止並請管理端檢查；不自動輪替。新核發憑證會先經正式 Worker API 驗證，再以 DPAPI/Keychain 非覆蓋模式保存。設定競爭或中斷後需確認已保存憑證與 Worker ID，勿重複核發。

Bootstrap 自動辨識現有 ELP repo 與 Dart SDK；可明確配置 BBC_ELP_PROJECT_ROOT、BBC_ELP_DART_PATH。若缺專案或依賴，Full Trust Agent 依獲授權的 repo 與官方依賴指引安裝，不需要另一輪 CodePilot 授權。正式 native document validation 使用 node scripts/bbc-native-validate.mjs <SRT> <learning JSON>，驗證精確 SHA-256；不等同於 native UI/播放驗收。未獲授權的私有 repo 或依賴仍須合法存取權限。

## 已實測的 Windows BBC Bootstrap 修復紀錄

以下項目來自 2026-12 Windows 實機接入及 BBC Pipeline 工作。適用於後續裝置排查；不可將本機 Worker ID、主機名稱、金鑰或憑證複製到其他電腦。

1. **先確認 Coordinator 租約與中央授權。** 以正式 Coordinator Worker API 查詢 `authority=vps-coordinator`；由受控管理入口配置該裝置專屬 Enrollment Provider。已驗證做法是重用 `bbc-worker-enrollment-provider.mjs` 及既有 Workers 管理 API，Provider 以固定 worker/device/platform 和 `bbc.pipeline` 範圍執行，透過專用 SSH 身分強制命令提供註冊；禁止 PTY、轉發、agent forwarding 及任意 shell。Worker 僅收到自己的 Worker Credential，管理憑證只留在管理端。Full Trust 不代表 VPS 管理授權。
2. **排查 Bootstrap 子程序環境。** 若已部署 Provider 但 Windows 回報 `OS_SECRET_STORE_UNAVAILABLE_OR_ALREADY_CONFIGURED`，檢查 SSH 子程序是否保留 Windows DPAPI 需要的 `PROGRAMDATA`。本次在 `bbc-bootstrap.ts` 的環境 allowlist 加入 `PROGRAMDATA` 後重新部署 Gateway，Bootstrap 才能完成並驗證 Coordinator Worker Credential。部署後確認 Gateway `process_running/healthy/ready`，再用 `action=bootstrap` 或 `action=run`；不得手動讀出 DPAPI XML 或輸出 token。
3. **排查 DPAPI PowerShell 模組載入。** 過濾後的 SSH 環境可能缺少 `PSModulePath`，造成 Windows PowerShell 無法自動解析 `ConvertTo-SecureString`。`scripts/tunnel-key-windows.ps1` 應從 `$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1` 明確載入該系統模組，再使用目前登入使用者範圍的 DPAPI。只用假值驗證保存/載入 round-trip；驗收正式憑證時只核對檔案存在、ACL/時間及 Coordinator 認證結果，不輸出內容。
4. **安全續接 BBC 工作。** 每次開始及長時間操作後檢查 `status`，用目前 `fencing_token` heartbeat；租約過期時等 Coordinator 重新分配並使用新 token，不沿用舊 token，也不直接改中央資料。回報 `RETRYABLE` 後需待 `available_at` 再認領。字幕、教材等審閱工作每隔數分鐘續租；Artifact、receipt 和 checkpoint 均需記錄依賴 SHA-256。沒有獨立人工聽審能力時，明確記錄限制並讓中央品質閘門決定可否前進，不可宣稱人工聽審通過。
5. **Windows 產物工具相容性。** 若 `skills/youtube-download/workflow.py` 在 Windows 因 `fcntl` 匯入失敗，使用 `msvcrt` 實作互斥鎖，Unix 繼續使用 `fcntl`；解析 yt-dlp/FFmpeg 子程序輸出時指定 UTF-8 並使用明確錯誤處理，避免傳統 OEM code page 解碼失敗。若 ELP Kit `check` 因發行檔雜湊不符，先檢查 Git `core.autocrlf` 是否把套件檔 CRLF 化；本套件需以 `core.autocrlf=false` 保持 `BUILD-MANIFEST` 對應原始位元組，然後重跑 `check`、`preflight`、`prepare`、`assemble`、`publish --dry-run`、`publish`、`validate`。
6. **ELP 原生驗證與正式完成。** 明確設定並檢查 `BBC_ELP_PROJECT_ROOT`、`BBC_ELP_DART_PATH`，讓 `scripts/bbc-native-validate.mjs` 呼叫正式 ELP Dart Validator；將最終字幕及教材精確檔案交給它，確認 SHA-256 與 Coordinator receipt 一致。這只驗證文件契約，不代替音訊人工審聽。Pipeline 最後仍必須通過中央 Publisher、Firebase 寫入及讀回、Coordinator `COMPLETED` 與正式 CSV；程式測試或本機產物完成都不足以宣告端到端成功。
7. **字幕已進中央後又修訂時。** 在進入下一階段前確認字幕最終拼字與 SHA-256，讓教材以該字幕版本產生。若中央已有舊 `bilingual_srt` Artifact，確認部署版 Publisher 會依 Coordinator checkpoint 中的最終 SHA-256 選取字幕，再繼續發布。本機 CodePilot source 已加入這項選取規則及回歸測試；在 VPS Coordinator 尚未更新前，舊版會回報 `COORDINATOR_PUBLICATION_ARTIFACT_AMBIGUOUS`。遇到此錯誤就停止發布，使用管理端核准的 stale Artifact 復原或先正式部署更新版；不要直接改 Coordinator SQLite，也不要重複寫 Firebase。此次 Windows 驗收遇到此情況，因此 Firebase 寫入/讀回尚未驗收，不能標記完成。

## Phase 7.6 ??YouTube multi-source synchronization
Use the existing bbc_news_pipeline tool for YouTube learning synchronization.
The Coordinator serves the enabled channel list and discovery_policy; default
retention is 3 days and can be configured to 7 days without recompilation.
Use source_channel_id for a named source; do not override central lease rules.
The publisher caption route is eligible only after actual source and sampled
audio validation. See docs/BBC_PIPELINE_V3.md for the exact operations.
