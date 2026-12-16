# Phase 2A — Scheduler Core / Pure Policy

固定 base：`0284144ddd60929b16e04ccda86e3eebff729533`。依 PM 接受的 Phase 1C 及 P2A 授權實作 P2A-0/P2A-1；完整 G0 仍 BLOCKED，P2B 未授權，Production NO-GO。這些模組未登錄於任何 Runtime、Coordinator server、timer 或工具入口。

## 模組與責任

|檔案|行為|
|---|---|
|`0.1.0/CodePilot_MCP_Mac_Setup/src/coordinator/schedule-policy.ts`|具型別的 exact runtime/schema admission、Taipei 日界、唯一 occurrence key、CAS、canonical SHA-256 command digest、三路 lane 決策、來源白名單選取、default-off flags、manual resource gate、quota、完整 receipt matching、scoped Carry Barrier 與 physical debit proposal|
|`0.1.0/CodePilot_MCP_Mac_Setup/src/coordinator/schedule-reducer.ts`|immutable scope projection；Schedule create/edit/control、Run occurrence/合法轉移/closing/結案、publication reservation、dispatch eligibility、effect observation、timely/late receipt 與 command replay；拒絕時回傳原 state identity|
|`0.1.0/CodePilot_MCP_Mac_Setup/test/scheduler-core.test.mjs`|正式105 vectors的資料轉接與額外跨步驟不變量測試；執行實際轉譯後的 TypeScript 候選模組，不執行 Python oracle|
|`0.1.0/CodePilot_MCP_Mac_Setup/test/scheduler-types.test.ts`|compile-only 負向型別案例：scheduled membership 必填、無 Catalog2 fallback、無任意 shell command、context 不可省略 flags|
|`0.1.0/CodePilot_MCP_Mac_Setup/test/fixtures/scheduler-phase-01c-vectors.json`|正式 vectors-v2 原始 bytes；SHA256=`04a0fa9d76f21f5c3d78e73db3b33d2fb85c0b5cf4fff7eaf99e663ca58564a7`|

模組只依賴標準 `node:crypto` 的同步 SHA-256 與另一個純模組。沒有 Date.now、隨機數、環境變數、timer、FS、SQLite、網路、provider、服務啟動、第二 queue 或 lease。時間、ID、權限與證據 facts 全由呼叫者提供；輸入及回傳資料皆為可序列化值。非法 helper 設定可能拋 `PolicyInputError`；reducer 捕捉後 fail closed，拒絕不改 projection。

## 對未來 owning authority 的契約

`PolicyContext` 的 authorized/runtimeAdmitted/ownerValid/resources/materialLookup 等是**上游已驗證 facts**，不是此模組產生的身分或證明。純 policy 不能從 boolean 證明真 IAM、品質、Catalog 或容量。P2B/P3 adapter 必須從同一 Coordinator transaction 與受權 evidence 取得 facts、重驗 versions/lease/fence、原子提交 reducer 結果，不能直接採信客戶端自報。

`ELIGIBLE_FOR_CENTRAL_DISPATCH` 只是資料決策；沒有簽發真 permit，也沒有網路副作用。未來 Publisher 每次可能外寫仍須由原 publication authority 核發短效一次性 permit，並驗 target conditional write、bounded in-flight、pause/cancel/deadline；這些動態能力未驗收。

projection 按一個 AutomaticScope=(environment, workflow, project/database/bucket/ownerUID) 管理。只有同 scope 的 SCHEDULED effect 影響 carry/cap；manual/foreign scope 不扣此 cap。daily physical cap 固定5，target_count可1..5，沒有 credit-only 模式。昨日 UNKNOWN/DISPATCHED/未證明日期 effect 在同 scope 持續阻擋新自動效果；可信 effective day 查明後先 debit 該日、再允許下一個 admission。已 debit 的 publication 不再扣一次；矛盾或無 proof 的資料不能 last-write-wins 清 barrier。

Reducer 為中央 ledger 的純投影，不新建 job、租約或 publication ID；reservation 接受既有 authority 提供的 stable ID。各 generic/exact/recovery lane helper 均不接管 manual；resource facts 不明、manual demand 或水位不安全即退讓。空新 DB 仍必須有受權 material lookup facts，不能因不遷移歷史而忽略外部已存在教材。

同一 schedule/day occurrence key 不含 revision；run snapshot 不隨 edit 改變。scope counter/effect 不因新 schedule ID、flags off/on、cancel 或 run 結案重設。command receipt 以 principal+scope+requestId 綁 canonical payload hash，同 key 異 body conflict；重播仍先驗目前授權。closing 後 numerator 凍結，late 只追加；日期歸屬用中央 context.nowMs，不採 Publisher 自報較早接受時間。Clock rollback/未核實 clock、corrupt projection 都拒絕。

停派與 reconciliation 分開：pause/cancel/deadline/flags/revocation 阻止新 effects；受權 canReconcile 仍可 close/finalize、處理同 publication 的 late evidence。RESERVED 未送出的項目在 closing 標 ABANDONED；DISPATCHED/UNKNOWN 證據保留。NO_EFFECT 只能由權威 proof 釋放容量，不能改 key 對同 video mint 新 publication；實際同 ID bounded retry orchestration 留給 P3 原 Publisher authority，本階段只回 re-evaluation 決策。

## Phase 2A.2 純核心契約

- **中央時間觀測。** 呼叫者提供同一中央時鐘權威的上一筆 `PolicyContext.clock` 與已核實的 `nowMs`。每個結果都回 `Reduction.clock`。可信觀測即使遇到業務拒絕或同請求重播，也會推進 `observedThroughMs`。兩者仍回傳原業務 state identity。`lastNowMs` 只記最後一次已套用的業務命令。缺失、倒退、超界或未核實的時鐘回 CLOCK_REVIEW。已在截止的可信觀測之後，不可用較早時間取得新的派送資格。
- **重啟與交易邊界。** 未來由同一 Coordinator authority 序列化各次時鐘觀測，持久保存高水位，並於釋出拒絕／replay／成功回應前套用。重啟時必須先載入權威 checkpoint 再處理新命令。空根明示初始化才可設定初始高水位，恢復時缺失則 safe stop。業務最後寫入時間不能重建高水位。這一版僅證明純輸入／輸出契約，checkpoint 耐久性與跨程序排序留給後續驗收。
- **Run 快照。** occurrence 建立時凍結政策及其 canonical digest。讀取時比對快照與該 digest、同 revision 的目前政策，以及跨 revision 不可變的頻道白名單。舊 Run 保留自己原本的 start / target。未來同版恢復由 Coordinator 的權威 occurrence 資料供應凍結 digest，維護完整性。
- **效果時間。** 外寫決策保留中央派送瞬間。第一次確認效果存在時，記錄當次已核實的觀察時間。後補的生效瞬間須介於兩者之間，日期由核實的瞬間換算。矛盾證據保留既有效果、debit 與 barrier。準時／遲到 receipt 仍依中央接受時間及 Run 結案狀態分類。
- **還原衝突。** 先保留已核實的跨日效果。若正確 debit 日沒有容量，`settlementPending` 維持 barrier 與 evidence，且暫不接受 receipt。使用新 request ID 提交同一效果證據時，Coordinator 可提供個別 `provenUnsentHolds`。只對實際 debit 日仍為 RESERVED 且有權威未派送證明的 hold，釋放補足容量所需的最少筆數。釋放證據、唯一 debit 與解除 barrier 同一次輸出。證明不足不釋放 hold。會繞開此證明的 close／cancel 安全停下，現有 pause 與 deadline 閘仍生效。既有 request replay 只回原結果。真正的交易與持久化留給 P2B。

## Phase 2A.3 權威綁定與扣帳完整性

- **Occurrence 政策權威。** `PolicyContext.occurrencePolicyBindings` 由同一 scope 的 Coordinator 權威從獨立的 occurrence 記錄取得。每筆綁定固定 schedule、營業日、Run ID、原始 schedule revision 與 canonical policy digest。建立 Run 時，權威可在決策前依目前核准的 schedule revision 提供擬建立綁定。Reducer 核對輸入與結果中的每個 Run，缺失、衝突或不符皆拒絕。既有綁定在 edit、重播與重載後沿用，還原時依原 occurrence 記錄取得，禁止從待驗的 Run 快照回填。權威記錄的原子寫入、不可變及還原讀回留給 P2B。
- **Receipt 扣帳門檻。** 已確認效果日期且結清的同 scope SCHEDULED 效果，必須有同 publication 的唯一 debit，日期及 evidence digest 均須吻合。缺 debit 回 `PHYSICAL_DEBIT_REQUIRED`，矛盾或重複 debit 由投影驗證拒絕。認列與 receipt replay 均不得代為補帳。拒絕保留原業務投影及效果證據。既有 `settlementPending` barrier 與未派送 proof 規則沿用。缺 debit 時，以新 request ID 透過既有 `OBSERVE_EFFECT` 提交相同權威證據，成功寫入唯一 debit 後再處理 receipt。

## 正式105向量的轉接

向量是小型語意 fixtures，具有 `aa1`、`h1`、`D+1` 等合成標籤。test adapter 把它們轉成完整 typed runtime pins、SHA-256、明示 target、canonical video ID、Taipei business date，以及明確標示為 synthetic 的 resource/material-lookup facts；只做資料表示轉換與結果 enum 對照，不重寫 policy 判斷。原105 input/expected未修改；Python oracle未 import、未呼叫。

`schema expected=11` 只為合成測試資料，未選定或修改產品 DB user_version。guard probes、compile-only 型別負向與runtime tests分開計數；serial reducer測試不證明 SQLite CAS、並發唯一 lease 或 transaction durability。

## 受限離線驗證與交接

本機證據包：`C:/Users/user05/Documents/Codex/2026-12-11/CodePilot-Autonomous-Agent-V1/phase-02a-scheduler-core-0284144`。其 `tooling/run-offline.py` 只接受 typecheck/compile/tests 三種固定計畫。依 fixed lockfile 的 SHA-512 從已存在本機 cache 擷取 TypeScript5.9.3、@types/node22.19.0、undici-types6.21.0；不執行 npm ci、package lifecycle 或產品 build。

Windows Job 套用後才釋放 child gate；CPU10%、memory512MiB、active-process1、45秒timeout、每stream2MiB上限；重建空 HOME/env，Node FS permission只給必要 staging inputs/compiled output。沒有繼承 provider/SSH/Firebase/部署憑證。network/child-process/watch由守門拒絕並留 procedural probe。這是本輪純邏輯測試的受限範圍，沒有獨立 OS principal、底層 egress/IAM attestation，也不是 Engineering Sandbox qualification。

測試命令、每次首敗/重跑、完整argv/stdout/stderr/exit/hash、候選hash與patch在該包 `evidence/`。不得用 repository 的 `npm test`、`test:all` 或既有 release node_modules 代替。後續在 qualified runner 把純模組整合到原 Coordinator，仍需另授權 P2B，重跑 canonical baseline、真 DB/兩程序/Native/IAM/Publisher gates。沒有任何本輪 PASS 會解除 G0 或正式發布限制。
