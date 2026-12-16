# P4.2 ADR · Scheduled Publication 的生效點

**決定：採用私有候選準備作為離線候選；嚴格遠端發布待 PM 裁決。** 基線 `d0f7c5cc5cdb77c54264286529e00e8320371921`。現行 Manual Publisher 繼續使用原入口。P4.1.7 F-01 OPEN / DEFERRED。

## 哪一次交易算出版

若同一權威在時刻 t 第一次允許正式讀者依穩定教材 ID 取得內容，Pointer 與唯一 Physical Debit 必須在 t 一起成立。Grant revision、Cancel、Permit、Lease、Fence、Manual Priority、容量及版本要能與此操作排序。t 必須在 Taipei 當日、due 之後或等於 due，嚴格早於 run deadline、lease 與 permit expiry。只有稍後的獨立 I04 認列能產生 Catalog Credit。

Firestore 交易的讀寫可序列化到 commit time。此性質支援以同庫交易保護已讀的全部授權狀態，或用完整 read set 的版本條件進行原子 CAS。只有取得該權威提交收據才可向 Owner 確認撤權。若 Coordinator 同時維護一份可獨立生效的 Grant 或手動需求，遠端副本會漏掉排序。Storage 上傳不屬於這筆交易，必須先完成私有不可變準備。[交易隔離](https://firebase.google.com/docs/firestore/transaction-data-contention) · [Commit](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents/commit)

直接寫可見資料的方案缺少一個前置條件。服務在 D 之前收到請求，仍可能在 D 或之後才提交；文件所列寫入條件只有存在性及版本。Rules request.time 取收件時間，server timestamp transform 也沒有提供「實際提交時早於 D，否則整筆中止」的判斷。commitTime 由成功回應提供，ACK 遺失時該回應亦可能不存在。提早送出、RPC 超時與補刪都不能填補這項契約。[Precondition](https://firebase.google.com/docs/firestore/reference/rest/v1/Precondition) · [Rules Request](https://firebase.google.com/docs/reference/rules/rules.firestore.Request) · [ServerValue](https://firebase.google.com/docs/firestore/reference/rest/v1/Write)

## 私有候選與有效發布視圖

最小替代設計只增加同一 Firestore database 內的私有記錄及一個共同讀取判斷。待授權的實作會在同一筆交易讀 Owner 授權狀態、執行者／Fence、已消耗 Permit、run、Manual demand、Carry、唯一教材索引及當日最多五格。檢查 target version 為零；交易以 create-only 寫不可變 attempt，並條件更新 target 與 slot 參照。穩定 publicationId 與 material target 各自防重；更換 lease 不得改變 ID。Retry 只能針對明確未送出的操作。已消耗且不明的 Permit 僅允許唯讀核對。

有效 Pointer 與 Debit 都必須定義為「同一個 attempt 在同一 predicate 下有效」；直接統計 slot、文件個數或未驗證的 Inbox 都會錯算。單次交易可提交的非時間條件固化在 attempt；讀者不得用之後的 Grant 去重判原本有效的發行。時間取目標端不可修改的建立元資料。晚到的 attempt 自始無效果，後續交易可重用其 slot／target，只有查清舊 attempt 並完成 Carry 裁決才釋放保留；UNKNOWN 保有 possible effect，不得用單次 404 證明未提交。必須另驗同一 material 的跨日與跨 publicationId 唯一性。不可把未決候選變成永久占用的版本或第六格容量。

Document.createTime 是服務端文件建立時間、建立時 updateTime 與之相同；Commit.commitTime 是交易提交時間。兩者配合交易隔離，使視圖方案值得保留。Emulator 在本次不可變新增中讀回相同的值。對凍結的真實牆鐘契約，仍缺少已核可的端到端證明，尤其在 ACK 遺失時能用持久元資料重建所需的生效時刻，及讀者、容量、版本是否全部強制使用同一判斷。Rules 的 Resource 公開介面沒有文件 createTime 可供原客戶端一律套用。不可把應用欄位或新的「提升為可見」寫入當成原交易的時間。[Document](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents) · [Rules Resource](https://firebase.google.com/docs/reference/rules/rules.firestore.Resource)

## PM 選項

| 選項 | 產品、讀者與容量影響 | 資源與退出條件 |
|---|---|---|
| **建議：保留嚴格條件，先驗證同庫視圖** | 私有 bytes 可提前準備。晚到者從未可讀、無 Debit；已正式生效的 Debit 留在生效日。所有先前能直接讀取、簽名或修復的路徑，都必須先驗同一視圖。Catalog 可以稍後投影，Credit 仍要獨立讀回。 | 保持一個資料庫、一個私有 bucket。先完成時間語意審訂、空／滿／過日容量模型、目標索引與讀者封閉性證明；再另批隔離 Staging。 |
| 保持私有準備、延後遠端發布 | 無對外教材與 Debit，對當日「已完成」貢獻零。Manual 服務持續。 | 僅離線成本。適用於無法證明第一案時。 |
| 另訂以服務收到請求為準的契約 | 可能在截止或跨日才首次可讀；需重訂發行日、扣額及撤權排序。原讀者仍要受同一發布決定約束。 | 減少時間視圖成本，但需 PM 明文變更產品語意，並重做邊界驗收。本候選未實作。 |

獨立 I04 須驗 manifest、state、Inbox、K 個分區、內容與三個物件，保存 generation／current revision 與 reader fence。認列交易再驗 proof 未超過 30 秒且 revision 仍一致；過 cutoff 依凍結規則 LATE，無法證實則 UNKNOWN。收據重播不重讀 Catalog。新模組只實作私人保管與讀回；啟用遠端決定、正式讀者及認列均有獨立 Gate。
