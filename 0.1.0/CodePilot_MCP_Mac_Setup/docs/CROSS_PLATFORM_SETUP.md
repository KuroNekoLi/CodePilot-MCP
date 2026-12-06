# Windows / macOS 共用啟動與設定

要讓 Windows coding agent 代為安裝與連線，可使用 [Windows Agent Setup Prompt](WINDOWS_AGENT_SETUP_PROMPT.md)。 若要使用中央 BBC 工作進度，請另見 [Windows BBC 同步接入指引](WINDOWS_BBC_SYNC_GUIDE.md)。macOS 自動重連服務見 [BBC Coordinator Tunnel](BBC_COORDINATOR_TUNNEL.md)。

同一份 CodePilot 原始碼可在 Windows 與 macOS 上執行。`scripts/codepilot.mjs` 會依目前作業系統選擇設定路徑、金鑰儲存方式與本機啟動命令。Gateway 必須執行於能存取目標專案檔案的電腦。

## 必要工具

| 工具 | 安裝／用途 |
| --- | --- |
| Node.js 22+ 與 npm | 從 https://nodejs.org 安裝對應作業系統版本。啟動器會檢查版本，使用 `npm ci` 安裝鎖定的套件並執行建置。 |
| OpenAI tunnel-client | 從 https://github.com/openai/tunnel-client/releases 取得對應 Windows/macOS 與 CPU 架構版本，加入 PATH。也可放在專案的 `tools/tunnel-client/`；Windows 檔名為 `tunnel-client.exe`。 |
| Git | 專案版本資訊、diff 與提交功能需要 Git。 |

`node_modules` 含本機原生套件，請在每台電腦重新安裝。啟動器會記錄 lockfile、作業系統、CPU 與 Node ABI，變更時重新安裝套件。若原生套件無對應預建版本，npm 可能要求 Windows C++ Build Tools／macOS Xcode Command Line Tools。

## 第一次使用

在專案資料夾執行（兩種系統相同）：

```text
node scripts/codepilot.mjs setup
node scripts/codepilot.mjs doctor
node scripts/codepilot.mjs key
node scripts/codepilot.mjs connect
```

`setup` 詢問自己的 Tunnel ID，將非機密設定存入目前使用者的設定資料夾。`key` 在本機隱藏提示輸入並保存執行金鑰。`connect` 取得金鑰、安裝套件／建置成功後，才重新連接 runtime。第一次在互動式 Terminal 執行 `connect`，若尚無金鑰，也會顯示本機保存提示。

Windows 可雙擊專案根目錄的 `Connect-CodePilot.cmd`；macOS 可執行 `bash Connect-CodePilot.command`。若要在 Finder 雙擊 `.command`，先執行一次 `chmod +x Connect-CodePilot.command`。兩者都呼叫同一個 Node 啟動器，沒有 Codex 專屬 PowerShell 或使用者絕對路徑依賴。

macOS 的第一次 `setup` 可從既有 `connect-macos.sh` 讀取原部署 Tunnel ID 作為提示預設值，並沿用原本 `codepilot-macos` alias 與既有 Keychain 項目。Windows 提示輸入自己的 Windows Tunnel ID。多台電腦同時使用時，請給每台電腦獨立 Tunnel ID，並在 ChatGPT 建立對應的連線。

## 設定與金鑰的位置

| 項目 | Windows | macOS |
| --- | --- | --- |
| 非機密設定 | `%APPDATA%/CodePilotMCP/config.json` | `~/Library/Application Support/CodePilotMCP/config.json` |
| Runtime 金鑰 | `%LOCALAPPDATA%/CodePilotMCP/secrets/<tunnel_id>.xml`，使用目前 Windows 帳戶的 DPAPI 加密 | Keychain service：`CodePilot-MCP-Runtime-<tunnel_id>`，目前使用者帳戶 |
| Postman 金鑰 | 同一 secrets 資料夾的 `postman.xml`，DPAPI 加密 | Keychain service：`CodePilot-MCP-Postman` |
| CodePilot 資料預設 | `%USERPROFILE%/.codepilot-mcp` | `~/.codepilot-mcp` |
| Runtime alias／profile 預設 | `codepilot-windows` | `codepilot-macos` |

保留既有 `.codepilot-mcp` 資料位置可繼續使用原本的專案核准與記憶。若要指定其他位置，在 `config.json` 設定絕對路徑 `dataDir`；`CODEPILOT_DATA_DIR` 環境變數優先。`npm start` 與 `npm run cli -- ...` 都讀取同一份設定，避免 CLI 與服務使用不同資料庫。

DPAPI 檔案只適用於建立它的 Windows 帳戶／電腦；換電腦後重新輸入金鑰。金鑰不放入原始碼、JSON 設定、命令列參數或版本庫。Keychain 鎖定時可能要求本機解鎖。金鑰在連線時暫存於程序記憶體及必要的子程序環境；JavaScript 無法保證記憶體立即清零。MCP 子程序不會繼承 Tunnel Runtime 金鑰。

`node scripts/codepilot.mjs key` 可更換 Runtime 金鑰；`node scripts/codepilot.mjs key postman` 可保存／更換 Postman 金鑰。若已由安全的程序環境提供 `CONTROL_PLANE_API_KEY` 或 `POSTMAN_API_KEY`，則優先使用該環境值。

## 日常操作

```text
npm run connect
npm run update
npm run tunnel:status
npm run tunnel:stop
npm run platform:doctor
npm run cli -- project approve <request_id>
```

`connect` 與 `update` 共用建置與重新連線流程。金鑰讀取或建置失敗時，會在停止舊 runtime 前結束。若 alias 回報綁定另一個 Tunnel ID，會要求在設定中改用獨立 alias。連線完成後檢查 `process_running`、`healthy`、`ready` 三項皆為 true，才回報 runtime 就緒。修改 MCP 工具清單或 App 資源後，ChatGPT 仍可能需要重新整理工具。

## 路徑與相依工具設定

啟動器以自身檔案位置找到專案，會處理安裝路徑中的空白。安裝路徑含雙引號、反引號或 `$` 時會明確拒絕，請改用一般路徑。`tunnel-client` 尋找順序：`CODEPILOT_TUNNEL_CLIENT` → `config.json` 的 `tunnelClient` → 專案 `tools/tunnel-client/` → 舊 Windows 工作區的相對 `work/tunnel-client/` → PATH。

`config.json` 可保留這類非機密設定，Windows 路徑可使用 `/`：

```json
{
  "version": 1,
  "tunnelId": "<自己的 Tunnel ID>",
  "alias": "codepilot-windows",
  "profile": "codepilot-windows",
  "dataDir": "C:/Users/<使用者>/.codepilot-mcp",
  "tunnelClient": "C:/Tools/tunnel-client/tunnel-client.exe",
  "legacyMacAdapters": true,
  "env": {
    "CODEPILOT_GRAPH_COMMAND": "C:/Tools/codebase-memory-mcp.exe",
    "CODEPILOT_GRAPH_ARGS_JSON": "[\"--ui=false\"]",
    "CODEPILOT_JETBRAINS_URL": "http://127.0.0.1:64342/stream"
  }
}
```

`env` 只接受既有 CodePilot adapter／runner 的非機密設定；程序環境值優先。命令與 JSON 參數需符合實際安裝版本。JetBrains URL 僅接受 loopback 端點。

| 選用工具 | 設定 |
| --- | --- |
| Serena | 安裝自己的 Serena 與語言伺服器，設定 `CODEPILOT_SERENA_COMMAND`、`CODEPILOT_SERENA_ARGS_JSON`。 |
| Code Graph | 安裝對應 OS 的 codebase-memory-mcp，設定 `CODEPILOT_GRAPH_COMMAND`、`CODEPILOT_GRAPH_ARGS_JSON`。 |
| JetBrains | 在 IDE 開啟 MCP Server 與目標專案，填入實際的 `CODEPILOT_JETBRAINS_URL`。 |
| Postman MCP | 安裝官方本機 MCP 套件，設定 `CODEPILOT_POSTMAN_COMMAND`、`CODEPILOT_POSTMAN_ARGS_JSON`，以 `key postman` 保存 API key。Windows 可將 command 設為 `node.exe` 絕對路徑，參數填入套件實際的 JS 入口。 |
| Docker／Podman | 測試執行另需 `CODEPILOT_SANDBOX_IMAGE` 的 SHA-256 固定映像與相應工具鏈；沒有映像時 runner 仍不會就緒。 |

Mac 原有 `start-macos.sh` 的工具探索與 Postman Keychain wrapper 仍會使用；`legacyMacAdapters: false` 可改為只用共用設定。Windows 直接以相同建置輸出啟動 MCP。工具設定成功不代表上游可用，請再透過 `workspace_health` 與對應的 status 工具確認。

## 驗證範圍

`npm run test:launcher` 使用虛擬 Tunnel 與假金鑰驗證 OS 路徑、設定限制、建置失敗不停止 runtime、重新連線順序、機密參數隔離與未就緒狀態。這些測試不連到真正的 Tunnel。Windows PowerShell 與 Bash 腳本可做語法檢查；真實 DPAPI／Keychain 儲存與兩種系統的 Tunnel 重新連線，需在各自電腦上實際驗證。
