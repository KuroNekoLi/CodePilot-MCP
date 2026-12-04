# NIA Interactive Technical Textbook · Local Edition 1.0

## 開啟與閱讀
在 Finder 雙擊 `Open-NIA-Book.command`（需 Node.js）；閱讀器只監聽 127.0.0.1:8765 並在預設瀏覽器開啟。終端按 Ctrl+C 關閉。若 8765 被佔用，執行 `node serve.mjs "$PWD" 8766 --open`。也可開啟 index.html 閱讀純本機靜態版；建議 localhost 版以共用 localStorage。四章原型入口 prototype.html。

## 出版資訊
- Full: full-e1feb43c917907380e; prototype: prototype-8da59c42bec206ff19
- 36 章 / 295 知識點；25 正文、19 scoped VERIFIED、6 static researched、11 pending（26–36）。不是 36 章研究已完成。
- 23 原始 Explorer、4 額外統一教學模擬、12 原創選擇題、17 選編術語、130 Mermaid、331 nodes / 383 edges（295 membership +88 curated prerequisites）。
- 原文 Markdown 36 份 SHA 一致；原圖文字保留；Sequence Diagram 四個 ASCII 分號只在出版顯示層轉為全形。
- 個人閱讀、筆記、測驗結果存 localStorage，不修改原研究進度；可匯出 JSON。尚未提供同步、匯入/帳號、多裝置或 EPUB/PDF、service worker/PWA。
- 原始 Explorer 在 opaque sandbox iframe 中，HTTP response CSP 限制；未執行 Android lab。所有本地 evidence 僅供本人閱讀，可能含原始工作資訊，不可直接上傳公開。
- 版本不可變，更新指標 latest.json。重複相同輸入同 release ID；不同輸入生成新 snapshot，不是 per-file 增量。
- 原始 KB /Users/linli/WebstormProjects/NIA-Learning 只讀；固定 SHA 2982e63cb691ad49cd009aab43dc206fee6699c2。
- 實際 978 輸出檔 hash、900 input hashes、0 unresolved file references；Chrome 36/36 pages, 130/130 Mermaid, four prototype interactions and original NIA24 sandbox Undo. QA reports in qa/release-final/ and qa/mcp-contract.log. 不宣稱每個既有 Explorer 的每種操作均重跑；未全面 ATF/WCAG 或人工校閱全部內文。
- Skill source /Users/linli/WebstormProjects/CodePilot-MCP/0.1.0/CodePilot_MCP_Mac_Setup/skills/interactive-textbook，MCP discovery interactive_textbook_workflow；isolated fresh stdio test PASS, shared Gateway not restarted or deployed (concurrent BBC changes). 

## 更新
```sh
cd "/Users/linli/WebstormProjects/CodePilot-MCP/0.1.0/CodePilot_MCP_Mac_Setup/skills/interactive-textbook"
node build.mjs --source "/Users/linli/WebstormProjects/NIA-Learning" --output "/Users/linli/WebstormProjects/NIA-Interactive-Textbook"
```
若缺依賴：`npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/codepilot-textbook-npm-cache`。要拒絕未完成研究的版本，加 --require-complete；目前會正確拒絕11章缺正文，保留舊指標。驗收：node verify.mjs "/Users/linli/WebstormProjects/NIA-Interactive-Textbook/releases/full-e1feb43c917907380e"。原始研究自行更新，出版器不改動其內容。

## 上游研究
見 CodePilot skill UPSTREAM_RESEARCH.md、UPSTREAM_INVENTORY.json。未移植 CC BY-NC-SA 4.0 上游實作。未公開出版。 

## 實作驗收
TypeScript noEmit PASS；獨立 tsc output + fresh stdio 工具清單及 tool call PASS；原有 Learning Content/BBC tool 同時存在。保留並未提交其他任務的更動。不直接寫入記憶 DB；正式持久化審核與共享 Gateway 重新部署尚未進行。
