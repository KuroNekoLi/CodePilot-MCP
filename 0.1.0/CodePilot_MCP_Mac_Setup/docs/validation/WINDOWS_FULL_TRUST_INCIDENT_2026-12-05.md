# Windows Full Trust 啟用故障紀錄

日期為 2026-12-05（台灣時間）。這次的目標是讓 Windows 使用者在本機核准一次全域 Full Trust。核准後，Git 和原生 Terminal 應沿用同一份授權，新對話不再要求 CodePilot 專案核准。這台 Windows 帳號是本機系統管理員，沒有設定帳號密碼。

## 原本的方法為什麼不行

| 階段 | 觀察到的結果 | 判斷 |
| --- | --- | --- |
| ChatGPT 外掛開頁 | `trust_manage(local_ui)` 曾逾時 | 外掛 RPC 和本機頁面是不同路徑。用同一份 Gateway 設定從本機 launcher 開頁，才能繼續排查瀏覽器與驗證程式。 |
| 本機頁面載入 | 頂部停在「正在載入…」，頁面下方已回 `TRUST_LOCAL_SESSION_REQUIRED` | 頁面工作階段檢查失敗。Windows 開頁改用 loopback URL 的短效查詢參數，頁面讀取後清除網址，重開後可讀取狀態。現有證據無法判定原 fragment 在哪一段遺失，重新整理也可能因網址已清除憑證而得到相同錯誤。 |
| 瀏覽器連接埠 | 一次重開頁分到 `5061`，Chrome 顯示 `ERR_UNSAFE_PORT` | Chrome 在發出 API 請求前就封鎖了該連接埠。把 UI 限制在 loopback 高號動態埠後，頁面可載入與預覽。 |
| Windows 本機驗證 | 出現籠統的 `TRUST_OWNER_AUTH_DENIED`，也曾一直停在「處理中…」 | Windows PowerShell 5.1 實際編譯含繁中提示的 C# helper 時出現編碼錯誤。後續 Hello 版本又把 `IAsyncOperation` 與 `IAsyncInfo` 誤寫在同一個 COM 介面，沒有正確讀取驗證狀態和結果。 |
| 修正 Windows Hello 後 | Windows 回傳 `UserConsentVerificationResult.DeviceNotPresent`（值 `1`） | 這次驗證沒有可用的 Hello 驗證裝置。CodePilot 的宿主視窗已出現，不能據此推斷 Windows 系統驗證提示已顯示。 |
| Windows 帳號密碼備援 | 原生密碼視窗送出空白後，頁面回 `TRUST_OWNER_AUTH_DENIED_WINDOWS_PASSWORD_REQUIRED` | 使用者沒有帳號密碼，密碼備援不適用。授權維持 Restricted，沒有建立 grant。 |

Windows 介面參考：[桌面版 UserConsentVerifier](https://learn.microsoft.com/en-us/windows/win32/api/userconsentverifierinterop/nf-userconsentverifierinterop-iuserconsentverifierinterop-requestverificationforwindowasync) · [Windows 驗證結果](https://learn.microsoft.com/en-us/uwp/api/windows.security.credentials.ui.userconsentverificationresult) · [原生憑證提示](https://learn.microsoft.com/en-us/windows/win32/secbp/asking-the-user-for-credentials)。

## 排查為什麼拖延

1. 我把開頁、範圍預覽、Windows 驗證和授權寫入當成同一個問題。多次看到瀏覽器或 CodePilot 視窗就請使用者重試，沒有先指出該次請求停在哪個階段。
2. 我一開始只看頁面頂端的「正在載入…」，沒有立刻檢查頁面下方的錯誤和 `/api/state`。因此把已回應的工作階段拒絕誤判為伺服器一直等待。
3. 我花時間改父視窗與 STA 訊息迴圈，卻沒有先核對 WinRT 的兩個介面，也把程序有沒有主視窗錯當成驗證介面有沒有顯示。成功編譯只證明語法通過，沒有驗證 COM 呼叫或 Windows 回傳值。
4. 我沒有在採用密碼備援前確認此帳號沒有密碼。當 Hello 已有明確不可用回覆時，應先確認本機帳號的登入方式與 UAC 原則，再決定是否還要重試。

## 最後如何定位與修正

先透過本機頁面的實際狀態與錯誤，分開處理工作階段與 Chrome 封鎖連接埠。能預覽全域範圍後，改用產品實際啟動的 Windows PowerShell 5.1 重現編譯錯誤，修正編碼，再以獨立介面讀取 Hello 的狀態及結果。此時 Windows 終於回傳具體的 `DeviceNotPresent`。密碼備援的錯誤與使用者告知帳號無密碼，進一步排除了這條路。

接著查本機系統管理員群組與 UAC 原則，確認可由目前 Windows 帳號在安全桌面按「是」。新版授權頁因此提供 **使用 Windows UAC 啟用**。它只提升 Windows 內建的 `ping.exe`，以固定參數對本機 loopback 發出短暫測試封包。CodePilot 查驗該程序屬於同一 Windows 帳號、同一互動工作階段，且確實取得提升權杖，再由既有信任管理器寫入全域授權。Gateway 和後續 Terminal 仍沿用原有的 Windows 執行權限。取消、逾時或核准期間授權版本變更都不會寫入新 grant。

實作位置為 `native/local-owner-uac-windows.ps1`、`src/trust/owner.ts`、`src/trust/local-ui.ts` 和 `src/trust/manager.ts`。 [Microsoft：UAC 安全桌面與同意原則](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/user-account-control/settings-and-configuration?tabs=reg)

## 實際驗收

- Windows PowerShell 5.1 編譯並通過 UAC helper 的前置檢查。Gateway 建置完成，重新連線後回報 `ready=true`。
- 使用者親自核准一次 Windows UAC。頁面顯示「Full Trust 已啟用並持久儲存」。外掛 Gateway 和本機 CLI 皆讀到 `mode=full`、`active=true`、`scope.global=true`、`scope.terminal=native_commands`，授權版本由 `0` 變為 `1`。
- 另啟動一個本機 MCP 程序，讀到同一份全域授權。在 `git_manage(status)` 只傳絕對 `repository_path`、省略 `project_id`，實際讀取成功。這項驗收是唯讀 Git 操作，沒有改動該 repository。
- ChatGPT 外掛的 Git 工具目錄仍顯示舊版必填 `project_id`。本次驗收證明 Gateway 已支援不依賴核准專案的 Git 操作，尚未證明外掛工具目錄已更新。

## 下次排查順序

1. 先查 Gateway 的 `trust_manage(status)`，再用同一 launcher 的 `cli trust status` 核對是否讀到同一份 grant。
2. 開頁失敗先看瀏覽器網路錯誤與 `/api/state`；可預覽但啟用失敗時，記錄本機 helper 的具體退出結果。
3. 涉及 Windows 原生驗證時，先確認實際 PowerShell 版本、ABI、目前帳號可用的驗證方式與 UAC 原則。看見宿主視窗或「處理中」只表示已提出請求。
4. 使用者確認後，以 Gateway 實際讀回 `mode=full` 和 `scope.global=true` 為準。需要查跨對話持久性時，用新程序讀回授權並執行一個唯讀工具操作。
