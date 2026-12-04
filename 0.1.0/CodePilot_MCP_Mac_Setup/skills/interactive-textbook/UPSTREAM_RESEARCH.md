# ibook-skills 調研與獨立設計

固定觀察版本：f2093782a2da476640209b458f8620a0b051d76f，2026-12-02 由 GitHub commits/main、完整 tree 與18份 active SKILL.md 核對；另有17份 archived skill definitions。上游文件的標題仍稱12步、實際列出13個工作階段，以下為自行歸納，不直接移植實作。

來源：https://github.com/dmccreary/ibook-skills/tree/f2093782a2da476640209b458f8620a0b051d76f
https://dmccreary.github.io/ibook-skills/skill-descriptions/
README 宣告 CC BY-NC-SA 4.0、指向 docs/license.md；tree 無根 LICENSE。僅研究概念及介面，沒有執行上游腳本、複製其模板、程式或工作流文字；不宣稱取得商業使用授權。

| 工作群 | 觀察到的入口 | 本地設計 |
|---|---|---|
| 課程設計 | course-description-analyzer、learning-graph-generator、book-chapter-generator | 直接使用既有 curriculum/progress，topic ID、編輯標註前置 DAG、結構檢驗 |
| 教材內容 | chapter-content-generator、glossary-generator、faq-generator、quiz-generator、reference-generator | 完整原始研究正文、獨立學習導讀、來源/解答、術語及自測；未研究章不生成虛假正文 |
| 互動 | microsim-generator、microsim-utils、add-xapi-events-to-microsim | 原 Explorer 以 sandbox 隔離、統一互動元件、原始碼/圖表/測試證據；不啟用外部 xAPI |
| 基礎架構 | book-installer、book-media-generator、docx-to-web-publisher | 本地靜態出版、離線資源、JSON schema、版本及測試；不自動產影音、DOCX |
| 發布 | book-publisher、arxiv-paper-generator、linkedin-article、linkedin-post | canonical metrics、immutable local release；不對外部署、宣傳或提交論文 |

上游 graph 強調先備依賴、DAG、分類與驗證，MicroSim 有獨立頁面、腳本、metadata、iframe 和 QA；quiz 對照概念/教學目標；publisher 統一 metrics。這些抽象設計被轉換成本地 evidence-aware 工作流。上游主要使用 MkDocs Material；本次採獨立 Node 靜態出版器，保留 Markdown 及原 HTML，而非依賴大型網站框架。理由：避免原有文檔/資產改寫、可離線、容易審查檔案與路徑、在 Mac 磁碟空間有限且其他工作進行時降低額外依賴。Markdown-it、highlight.js、Mermaid 與 Ajv 精確鎖版。現有 NIA 內容為唯一研究事實來源，編輯導讀與 prerequisite 邊另標明，沒有宣稱新的 Android 實驗已執行。

## Source-to-publication stages
1. Scope, outcomes and curriculum input → existing formal 36-unit syllabus.
2. Concept enumeration and taxonomy → 295 exact curriculum topics, six batches.
3. Prerequisite graph → chapter edges curated as editorial suggestions; topic membership from curriculum; validate references, uniqueness and cycles.
4. Chapter structure → 12 source-research sections where available, distinct pending plans.
5. Reading and interaction → complete original Markdown plus guided four-chapter study overlay; original HTML reused under sandbox.
6. Assessment and support → four authored quizzes with section provenance, original knowledge assessment retained for other chapters, glossary, links.
7. Quality gates → AJV schema, source SHA and Git baseline, link integrity, output manifest, isolated Chrome tests, local immutable release with stable pointer.
8. Maintenance → identical build snapshot reuse; changed snapshot creates another immutable release. Research status and personal learning data remain separate.
The upstream 18 active skill files were read and catalogued by exact name/path/hash in UPSTREAM_INVENTORY.json. This is an architectural study, not a claim to have audited or run every upstream utility.
