# P4.1.6 Windows Staging Runtime

Windows Developer Acceptance 的終點是私有教材暫存。Staging 保持預設關閉，Scheduled Remote Publisher 持續停用。

## 執行樹封存

1. 從已核對的完整 Commit 使用 `git archive` 匯入專屬 Windows 樹。用該 Commit 的 lockfile 與已合格的 Windows 依賴建置。固定 Node 可執行檔與 ABI。獨立確認實際選用的 SQLite addon。
2. 以 `node scripts/p416-seal-elp.mjs <qualified-elp> <qualified-local-pub-cache> <runtime>` 重新定位已驗收的 Dart VM 專案及三項套件。Package config 只指向該樹內的相對路徑。使用既有 Native receipt 固定 Dart、Whisper、Whisper DLL、模型、FFmpeg、FFprobe、yt-dlp 與 Python 的絕對路徑和 SHA-256。
3. 以 `node scripts/p415-build-runtime-manifest.mjs <runtime> <full-commit> <owner-directory/Runtime-Manifest.json>` 封存 v2。保留 Manifest 原始 SHA-256。Manifest 核對完整 `node_modules`、`dist`、scripts、Skill／Kit、Dart VM 相依樹及 package lock。SQLite 以乾淨 Node 子程序實際開啟記憶體資料庫，記錄 JS resolver、Native addon、ABI 與 SQLite 版本。
4. Owner 驗證並固定 Node、launcher、Manifest 和 verifier 的 SHA-256。啟用監督程序由 Owner 管理，使用受保護的唯讀 Runtime，將寫入權限與 Worker 身分分離，並使用無 `NODE_OPTIONS`、`NODE_PATH` 或額外 Node 啟動參數的乾淨環境。驗證後才由 Launcher 匯入應用程式。Host OS 函式庫與已核准的外部工具維持 Native 路徑及版本資格。
5. 將已核對的 Manifest 放入該 Staging instance 的 `native/Runtime-Manifest.json`。獨立驗收時嘗試異動／遺漏 SQLite addon、修改 JS、置入未封存依賴及替換 Manifest，確認啟用拒絕。

## NTFS 權限與程序

- `private-staging` 使用受保護的 DACL。授權執行帳號為 Owner SID。SYSTEM 與 Administrators 屬主機信任邊界。根目錄驗證為受保護且無繼承 ACE，物件僅能包含核准主體的權限。用同一個檔案控制代碼驗證安全描述元與內容，拒絕 reparse point、junction、hard link、ACL 異常及已開啟 vault 的根目錄替換。
- `%LOCALAPPDATA%/CodePilotStaging/<instance>/native-scratch` 由同一授權帳號寫入。另立受保護 DACL，與 `Credentials` 和唯讀 Runtime 分開。保留短子路徑，供固定 Kit v1.2 的 Windows 原生檔案操作。
- Credentials 僅授權既有 Staging 主體使用。啟用前透過既有 loopback Coordinator enrollment 建立專屬 Worker，並用 Worker credential 讀回身份及所需能力。保留遮罩後的收據。停止可由擁有子程序的監督者關閉 stdin，等待程序結束與 loopback port 消失。隔離異常終止及重開用同一份資料庫驗證。

## Owner 簽署交接

1. Owner 管理 Ed25519 私鑰與外部信任檔。信任檔提供 `candidateCommit`、`publicKeyPem`、`publicKeySha256`、`runtimeManifestSha256` 和 `runtimeVerifierSha256`。獨立保存信任檔及 Launcher 原始 SHA-256，從 Owner 控制的啟動器提供。Worker 憑證只用於 Coordinator。
2. Signed body 使用既有 P4.1.5 契約。Owner 核對專屬 Plus 帳號、Native receipt、已驗證的 Runtime、單一台北營業日及期限、24,000／72,000 Raw 預算與額外費用 0。使用 `scripts/p415-owner-sign-activation.mjs` 在 Owner 目錄產出簽名審查檔。
3. PM 與獨立驗收完成後才安裝正式 Grant。文件與離線驗證不代表授權已簽署。關閉時撤回 Grant，停止專屬工作並保留 Checkpoint。UNKNOWN 保留既有不重派語意。完整啟用流程參照 [P415_STAGING_ACTIVATION.md](P415_STAGING_ACTIVATION.md)。
