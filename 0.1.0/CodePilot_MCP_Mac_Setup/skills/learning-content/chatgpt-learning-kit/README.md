# ChatGPT Learning Content Generation Kit v1.2
English Learning Player · WP-32.8.1

## 一般 ChatGPT 對話如何使用
在支援程式執行與檔案輸出的 ChatGPT 對話中上傳本 ZIP 及一份或多份已校訂的雙語 SRT。貼上 PROMPT.md 的提示詞（或要求讀取本檔與 SKILL.md 並照規範生成）。不需要上傳音訊、Flutter 專案、Firebase 或 API key。

先確認執行環境實際提供 Python 3.9+ 及 Node.js 18+（不需 pip/npm install）。本套件將 App 的純 Dart 原始碼編譯成 JavaScript；Python 只管理檔案、流程及審查 Hash，不重寫 parser/validator。**若執行環境沒有 Node.js 或不能執行附件，不得宣稱完成可匯入教材，也不要手算或猜測 Hash、座標。** 可在 Mac 本機以相同 ZIP 執行，或請 ChatGPT 只輸出候選 JSON，再用本套件組裝。普通對話不保證提供程式執行環境；本 ZIP 的 SKILL.md 是可讀的工作規範，並非自動安裝全帳號 Skill。

## CLI（解壓至 kit，工作、輸出、原始來源目錄分開）
```bash
python3 kit/learning_kit.py check
python3 kit/learning_kit.py preflight --srt ./sources/article.srt
# 或批次預檢：python3 kit/learning_kit.py preflight --root ./sources
python3 kit/learning_kit.py prepare --work ./work --srt ./sources/article.srt
# 多份：重複 --srt；最多 100 份。分開中英軌：單筆加 --chinese ./sources/article.zh.srt。
# 讀取 work/<jobId>/<chunkId>.request.json 和 candidate-contract.json，
# 生成同 job/chunk 的 .response.json；不產生 itemId、start/end、時間、Hash。
python3 kit/learning_kit.py assemble --work ./work
# 查看 readyForReview 報告、review-<sha256>.learning.json，逐項實質審查後：
python3 kit/learning_kit.py publish --work ./work --out ./deliverables --approve JOB_ID=SHA256 --dry-run
python3 kit/learning_kit.py publish --work ./work --out ./deliverables --approve JOB_ID=SHA256
python3 kit/learning_kit.py validate --srt ./sources/article.srt --document ./deliverables/article.learning.json
```

assemble 遇到缺少候選為 waitingCandidates，非完成；針對缺失／錯誤 chunk 補齊重跑。同 plan 相同候選得到相同 draft/digest；修訂內容產生新 digest，不刪除舊 draft。每個 chunk core 5000 UTF-16 units、含 context 至 6000，最多 256 chunks；5000/6000 為軟性分批目標；超過 core 預算的完整句子單獨成批，不截斷、不附加超預算 context。僅超過 v1 Schema（20,000 Unicode 字元或 2,000 source spans）才拒絕。8 MiB/source，2 MiB/candidate/成品，8 MiB aggregate candidates，1000 items/5000 occurrences。計算 UTF-16 而非 Unicode scalar offsets。分開中英 SRT 必須明確提供，不猜測；雙語合併 SRT 不另帶中文軌。以原始 bytes 作 provenance；BOM/換行變化也需新 plan。

publish 只輸出另選資料夾中的同名 .learning.json，使用核准之確切 SHA-256，重跑同內容不覆寫；不同內容存在則拒絕，改選新輸出資料夾。硬連結原子建立需檔案系統支援（例如一般 APFS、ext4）；不支援則報錯，不退回破壞性寫入。沒有執行正式 App DB、Firebase 或網路行為。不同檔案 basename 忽略大小寫衝突、相同來源內容且 profile 相同的 job 重複均拒絕，分批處理即可。工作目錄含原文與檔案路徑，勿共享或提交 Git。核准僅表示操作者審查，不是獨立人工認證。上傳資料需有權限。

## 匯入
把 deliverables 下的 article.learning.json 放到 article.m4a / article.srt 同資料夾，再透過既有 Folder Import 或 App 匯入。請勿改字幕內容或將教材配給另一份 SRT；App 會再次校驗來源。若 SRT 已校訂後變更，重新生成；不靠手改 JSON 修補定位。App Schema v1 不變；舊 v1/v1.1 教材由新版 App 的 legacy reconstruction 驗證。**新版重建改變句界或 uncertain 欄位時，必須使用包含 v1.2 parser/validator 的 App 版本，舊已部署 App 不保證可匯入。** v1.1 ZIP 保留供既有工作目錄續跑；v1.2 請建立新工作目錄。

## 文件
- SKILL.md：ChatGPT 工作流程與品質規範
- PROMPT.md：貼到一般對話即可啟動
- learning-v1.schema.json / candidate-contract.json：由同一 App validator 派生
- engine.compiled.js / engine.cjs / learning_kit.py：本機 offline deterministic 工具
- examples/batch_samples.json：合成新聞、講座與辯論的候選示例；非真實私人教材。
- BUILD-MANIFEST.json：版本、來源檔 SHA-256、分發檔 SHA-256。

## v1.2 P0 來源品質與相容性
- preflight 為唯讀操作。ready 表無已辨識異常，不代表音訊已校對；reviewRequired 表需校閱；blocked 表無可用英文、嚴重句界不確定或超出 Schema。格式錯誤附 parserWarnings 或原因。--root 遞迴掃描最多 5000 份 SRT，略過 symlink，不寫回來源。
- 英文第一行純數字/標點的雙語 cue 保留原字，不需要拼寫改造。孤立中性 cue 不可生成英文教材。數字位於一般英文句子仍可保留。
- 超長未斷句的跨 cue 文字在 800 UTF-16 單位附近利用下一個 cue 邊界作 fallback；不插標點、不截斷、不猜詞級時間。相鄰片段標記為不確定。若此類不確定句佔句數或字元數至少四分之一，prepare 拒絕並要求字幕修復。完整但過長的單 cue 仍受原 Schema 硬限制。
- request.json 的 quality 包含 origin、issues、eligibleKinds；同 cue 有方括號不確定/中文轉譯標記的句子及跨該 cue 的重建句均禁止定位；不確定句界只允許可靠單字/片語。未標記的英文來源為 unknown（SRT 無法證明原音語言），必須人工或 AI 校閱，不能宣稱全部原音已核實。quality 是生成請求附加欄位，不變更最終 Learning JSON Schema v1。
- v2 生成識別與工作 jobId 綁定新版政策；v2 assemble 及 canonical validator 拒絕 ineligibleSourceOccurrence。歷史 v1 sidecar 仍用原 canonical 重建精確比對，並保留同樣 Item ID 算法及 SHA-256/UTF-16 契約。
- P0 不新增 AI 自動修字幕、語音強制對齊或語意品質保證；P1 Semantic Lint、平行批次管理仍待開發。
