# MCP 初始化異常診斷里程碑

日期：2026-11-27

## 已確認的證據

- 呼叫端記錄到 13 次 `CONFLICT: MCP server is not initialized`；這些失敗沒有進入 `mcp_adapter_call`。
- 獨立監測期間，Tunnel、Node、Codex 與 MCP 子程序 PID 維持不變。
- Tunnel 記錄能看到部分時間點附近的 RPC 轉送／通知確認，但未記錄 MCP `initialize`、`notifications/initialized` 或 JSON-RPC 回應碼。
- stdio 傳輸沒有 MCP `session_id`。必須用本機 `connection_id` 與 `connection_generation` 對應程序內的單一傳輸世代，不能把 RPC ID 跨連線重複直接當成錯誤。

## 架構決策

- 在 `McpServer.connect()` 前包裝 stdio Transport，在 Protocol 邊界記錄收送方向、RPC ID、method、初始化狀態前後值和錯誤碼。
- 日誌不保存 MCP 參數、工具輸出、錯誤文字、截圖或憑證。
- 診斷日誌每日寫入 `~/Library/Logs/CodePilotDiagnostics/mcp-protocol-YYYY-MM-DD.jsonl`；寫檔失敗不得阻止 MCP 啟動或回覆。
- 未初始化請求維持 fail-closed，不自動重播 Terminal 或 Computer Use 操作。

## 修改檔案

- `src/mcp-protocol-diagnostics.ts`：Transport 觀測、初始化狀態機與安全 JSONL writer。
- `src/mcp-protocol-diagnostics.test.ts`：狀態機、隱私欄位、錯誤碼與真實 MCP initialize/tool-call 測試。
- `src/index.ts`：在 stdio MCP Server 連線處套用觀測 Transport。
- `package.json`：把 Protocol 診斷測試納入 `npm test`。

## 驗收

- `npm test`：52 項通過，0 項失敗。
- Protocol 整合測試確認標準 initialize → initialized → tools/call 流程可正常運作。

## 尚未解決

- 目前尚未捕捉到實際異常下 Server 收到的原始 method／RPC ID／初始化狀態，因此根因可能在 Tunnel dispatch、呼叫端 session routing 或 Server Protocol lifecycle，尚不能定案。
- 本次只更新來源 checkout；尚未部署到正在使用的 Mac MCP runtime，也沒有完成真實 ChatGPT 到 Mac 的故障重現驗收。
- 部署此診斷版並捕捉下一次異常後，再依記錄確認並修復真正出錯的連線層。
