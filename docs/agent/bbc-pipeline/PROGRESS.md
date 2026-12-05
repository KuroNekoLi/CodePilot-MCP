# BBC News Pipeline — 開發進度

更新時間：2026-12-05 Asia/Taipei

| WP | 狀態 | 驗收證據 |
|---|---|---|
| WP00 Existing Capability Audit & Architecture | 部分完成 | `WP00_AUDIT.md`、`ARCHITECTURE_AND_ACCEPTANCE.md`；核對 ELP v1.2 Kit 與 Firebase current model；Memory/code intelligence 因 project 未核准被拒，研究持久化未完成 |
| WP01 BBC Pipeline Orchestrator | 部分完成 | `bbc_news_pipeline` 工具預設 `run`，執行 metadata discovery、匯入/恢復工作並回傳 Skill 操作契約；11 stages 尚無自動 Stage runner |
| WP02 Persistent Job Repository & State Machine | 部分完成 | `src/workflows/bbc-pipeline.ts`; 7 isolated state tests pass for Video ID idempotence, atomic/concurrent lease, heartbeat/recovery, hash format, Firebase/final evidence guards and downstream invalidation; live Gateway persistence not verified |
| WP03 Discovery, Download & Classification | 部分完成 | `discoverBbcChannel` handles metadata/queue; BBC DOWNLOAD contract delegates explicit Video IDs to existing `youtube-download` Skill in isolated per-job staging and no longer requires a separate rights URL; no BBC media E2E download or semantic classification run |
| WP04 ASR & Bilingual Subtitle Review | 未開始 | `yt-dlp 2026.10.26`, `ffmpeg 9.0.2`, `whisper-cli 1.9.5` installed; Python `whisper` module unavailable; no model or full-audio run verified |
| WP05 Learning Content Generation Integration | 部分稽核 | ELP bundled ChatGPT Kit v1.2 reviewed; no pipeline adapter, no SRT/material authored or exported this run |
| WP06 Firebase Incremental Synchronization | 單筆實際驗收通過 | CodePilot direct Firebase REST adapter 使用固定 ELP project/bucket、單一 Owner UID、增量 Storage upload/skip、Firestore conditional write、Library folder/title changes、物件與索引 readback。`Arggk37QUgQ` 透過新建 CodePilot MCP stdio worker 真實上傳 media/SRT/learning JSON；Storage 三檔 SHA-256、media/material/subtitle/learning/category 索引均讀回一致，任務狀態 `COMPLETED / VERIFIED`。上傳路徑的 Node Readable 與 Cloud Storage JSON API host 已修正。尚未驗證多筆批次同步、差異覆寫及錯誤注入恢復 |
| WP07 Concurrency, Checkpoint & Recovery | 部分完成 | atomic SQLite claim, worker lease, heartbeat and expired-lease recovery implemented; atomic file publication and multi-process stress remain |
| WP08 Quality Gates, Benchmark & E2E Testing | 部分完成 | 本次修正後 `npm run test:bbc-pipeline`: build + 12 tests PASS。真實 Firebase E2E 使用一筆已存在且已驗收的本機 BBC 三件套；CodePilot 驗證 media decoded、40 cues、ELP Kit v1 valid/20 items，3 個 Storage 物件及 8 項 Firestore/Library/category readback 一致。未跑完整新影片 pipeline、故障注入矩陣或 benchmark |
| WP09 Skill Discovery, Documentation & Deployment | 部分完成 | `bbc_news_pipeline` 經 CodePilot MCP stdio 發現並執行；`bash scripts/update-macos.sh` 完成部署，Tunnel status 回 `healthy=true`, `ready=true`。尚未在新的 ChatGPT 對話驗證自然語言 Skill Discovery |
| WP10 Fresh Conversation Acceptance Test | 未開始 | — |
| WP11 Workflow Coordinator V1 | staging MVP 實作完成；部署/跨裝置驗收未完成 | `WPCOORD_V1_PHASE1_AUDIT.md`, `WPCOORD_V1_IMPLEMENTATION.md`; standalone SQLite Coordinator API, worker auth/revocation, atomic claims, server-time lease/fencing/retry, workflow gates, content-addressed artifacts, receipts/publication saga, CSV export, read-only dashboard/GC preview, VPS audit and staging Compose/Caddy proposal; coordinator tests 11 PASS, BBC regression suite 12 PASS. No VPS deploy, legacy migration, staging Firebase handoff, Windows host, or restore drill. |

## 本批已知限制

- GitNexus index 落後 checkout 8 commits；不得據其空結果判斷功能不存在。
- yt-dlp/Whisper/ffmpeg 僅證明本機 executable 存在，未證明授權、網路、模型可載入或媒體輸出品質。
- ELP QA manifest 的字幕/教材驗收與 Firebase 未同步狀態是歷史產物，不代表目前雲端狀態。
- CodePilot Memory Gateway 對該專案回 `PROJECT_NOT_APPROVED`，不能讀取或持久化研究紀錄。
- 2026-12-05 project registration under Full Trust enabled the CodePilot-MCP and ELP project IDs and a fresh CodePilot Memory query returned no records. The new Coordinator research findings still require the normal claim-sized proposal and review/readback workflow.
- WP11 code is isolated in `/Users/linli/WebstormProjects/CodePilot-MCP-WPCoord-V1` branch `codex/workflow-coordinator-v1`; unrelated governance edits in the original checkout were preserved. The VPS audit was read-only except the SSH helper installed a dedicated public key after existing authentication failed; no VPS service/config/data was changed.
- Central mode routes discovery/queue/leases/checkpoints/artifacts/receipts/publication protocol and `action=sync` via HTTPS and fails closed when unavailable. Firebase publication uses the existing file adapter on the active worker and records coordinator publication/readback state. It still requires local ELP library artifacts plus that worker’s ADC/IAM; no staging Firebase or cross-device production publication was run.
- 本輪未執行新 YouTube 下載；使用本機正式英文學習目錄內既有的已驗收 `Arggk37QUgQ` 三件套。沒有改動本機媒體、SRT 或教材檔案。
- Firebase 實際上傳一筆 `Arggk37QUgQ`；`media c08c1afe…3c3a171`、`subtitle 295fbe9a…4cc972`、`learning_content f0ace4de…e528e5a1` 的遠端 bytes SHA-256 與本機一致，Firestore asset/material、英文/中文 subtitle track、learning、category/library changes 共 11 項讀回一致。單一 Owner UID 設定於 `~/.codepilot-mcp/firebase-owner.json`（mode 0600），來源為 ELP Functions `.env.english-learning-player-auth` 的 `ELP_READONLY_OWNER_UID`，未由 Firebase Auth API 查證。
- 首次同步發現 multipart body 的 Node stream 型別用錯，修正為 `Readable.from(...)` 後仍因 JSON API upload host 錯誤回 HTTP 404；改用官方 Cloud Storage JSON API upload host 後，正式 CodePilot MCP stdio worker 完成上傳及讀回。自動 final checkpoint 缺少合併後 quality gate，已補上，並將該任務完成狀態驗證為 `COMPLETED / VERIFIED`。
- CodePilot 的完整新影片下載/ASR/semantic review handoff/atomic publication pipeline、多筆 Firebase 批次、覆寫與故障恢復、full E2E/benchmark、新對話自然語言驗收、Memory persistence 仍未完成。
