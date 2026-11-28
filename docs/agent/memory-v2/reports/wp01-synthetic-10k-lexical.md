# Memory V2 合成資料 Benchmark

- Run memory-v2-2026-11-28T00-05-06-447Z，Git SHA 022e8203602faf9d8435a910e88b7b9db56b98ab，模式 lexical
- Node v26.5.0，SQLite 3.53.4，darwin/arm64，Apple M3 Pro
- 資料集 synthetic-10k，seed 73425，10000 筆，33 題
- 資料集 SHA-256 3039cb74771e21d86b4353060f25ac8e60b1790e7e043d306dc26b606f79d6f2

| Group | Queries | Answerable | Recall@5 | MRR | nDCG@5 | Exact Top1 | Returned precision | No-answer FP |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| english | 5 | 5 | 1 | 0.9 | 0.9261859507142916 | — | 0.45454545454545453 | — |
| mixed | 4 | 4 | 1 | 0.875 | 0.9077324383928644 | — | 0.625 | — |
| chinese | 8 | 8 | 1 | 1 | 1 | — | 0.8 | — |
| symbol | 8 | 8 | 1 | 1 | 1 | 1 | 1 | — |
| no_answer | 8 | 0 | — | — | — | — | — | 0 |
| diagnostic | 23 | 15 | 1 | 0.9333333333333333 | 0.9507906338095277 | 1 | 0.5925925925925926 | 0 |
| held_out | 10 | 10 | 1 | 1 | 1 | 1 | 1 | — |
| overall | 33 | 25 | 1 | 0.96 | 0.9704743802857166 | 1 | 0.7027027027027027 | 0 |

| Query | Split | Relevant IDs | Retrieved IDs | Hit |
|---|---|---|---|---|
| q-en-keyword | diagnostic | m-auth-matrix | m-auth-matrix, m-auth-change, m-cn-matrix | true |
| q-en-natural | diagnostic | m-auth-matrix | m-cn-matrix, m-auth-matrix, m-auth-change | true |
| q-change-impact | diagnostic | m-auth-change | m-auth-change, m-cn-matrix, m-auth-matrix | true |
| q-mixed | diagnostic | m-auth-matrix | m-cn-matrix, m-auth-matrix, m-auth-change | true |
| q-user-bpm | diagnostic | m-user-bpm | m-user-bpm | true |
| q-cn-process | diagnostic | m-user-bpm | m-user-bpm | true |
| q-exact-symbol | diagnostic | m-claim-next | m-claim-next | true |
| q-exact-kb | diagnostic | m-kb40 | m-kb40 | true |
| q-cn-matrix | diagnostic | m-cn-matrix | m-cn-matrix, m-auth-matrix, m-auth-change | true |
| q-cn-two-char | diagnostic | m-cn-matrix | m-cn-matrix | true |
| q-route | diagnostic | m-route | m-route | true |
| q-no-answer | diagnostic | none | none | false |
| q-policy-impact | diagnostic | m-auth-change, m-auth-matrix | m-auth-change, m-auth-matrix, m-cn-matrix | true |
| q-partial-symbol | diagnostic | m-claim-next | m-claim-next | true |
| q-fullwidth-kb | diagnostic | m-kb40 | m-kb40 | true |
| q-alias-simplified | diagnostic | m-user-bpm | m-user-bpm | true |
| q-long-no-answer | diagnostic | none | none | false |
| q-cross-project | diagnostic | none | none | false |
| q-candidate | diagnostic | none | none | false |
| q-rejected | diagnostic | none | none | false |
| q-superseded | diagnostic | none | none | false |
| q-stale | diagnostic | none | none | false |
| q-wrong-branch | diagnostic | none | none | false |
| q-warehouse-alias | held_out | m-warehouse | m-warehouse | true |
| q-warehouse-negative | held_out | m-warehouse | m-warehouse | true |
| q-warehouse-symbol | held_out | m-warehouse | m-warehouse | true |
| q-courier-english | held_out | m-courier | m-courier | true |
| q-courier-zh | held_out | m-courier | m-courier | true |
| q-courier-mixed | held_out | m-courier | m-courier | true |
| q-invoice-en | held_out | m-invoice | m-invoice | true |
| q-invoice-zh | held_out | m-invoice | m-invoice | true |
| q-invoice-uri | held_out | m-invoice | m-invoice | true |
| q-invoice-symbol | held_out | m-invoice | m-invoice | true |

- Warm P50/P95 1.2775000000001455/6.700207999999975 ms（66 次）。冷開啟 1.346125000000029 ms，冷查詢 P95 15.17595899999992 ms。
- 建立 schema、資料及索引 895.6008750000001 ms，SQLite 9302016 bytes，RSS 131840 KiB。
- 可見性違規 0。V2 索引一致性 true。
- 這次只量測 SQLite 檢索核心。發行尚需經獨立相關性標註及核准的資料集驗收。
