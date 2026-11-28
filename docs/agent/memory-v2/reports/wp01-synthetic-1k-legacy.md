# Memory V2 合成資料 Benchmark

- Run memory-v2-2026-11-28T00-05-03-510Z，Git SHA 022e8203602faf9d8435a910e88b7b9db56b98ab，模式 legacy
- Node v26.5.0，SQLite 3.53.4，darwin/arm64，Apple M3 Pro
- 資料集 synthetic-1k，seed 73425，1000 筆，33 題
- 資料集 SHA-256 be7a4e05400998b7b8f112c79179c70e2d53d54d1b4211867749088b6eff00a2

| Group | Queries | Answerable | Recall@5 | MRR | nDCG@5 | Exact Top1 | Returned precision | No-answer FP |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| english | 5 | 5 | 0.6 | 0.6 | 0.6 | — | 0.75 | — |
| mixed | 4 | 4 | 0.25 | 0.25 | 0.25 | — | 1 | — |
| chinese | 8 | 8 | 0.25 | 0.25 | 0.25 | — | 1 | — |
| symbol | 8 | 8 | 0.75 | 0.75 | 0.75 | 0.8571428571428571 | 1 | — |
| no_answer | 8 | 0 | — | — | — | — | — | 0 |
| diagnostic | 23 | 15 | 0.4666666666666667 | 0.4666666666666667 | 0.4666666666666667 | 0.75 | 0.875 | 0 |
| held_out | 10 | 10 | 0.5 | 0.5 | 0.5 | 1 | 1 | — |
| overall | 33 | 25 | 0.48 | 0.48 | 0.48 | 0.8571428571428571 | 0.9230769230769231 | 0 |

| Query | Split | Relevant IDs | Retrieved IDs | Hit |
|---|---|---|---|---|
| q-en-keyword | diagnostic | m-auth-matrix | m-auth-matrix, m-auth-change | true |
| q-en-natural | diagnostic | m-auth-matrix | none | false |
| q-change-impact | diagnostic | m-auth-change | m-auth-change | true |
| q-mixed | diagnostic | m-auth-matrix | none | false |
| q-user-bpm | diagnostic | m-user-bpm | m-user-bpm | true |
| q-cn-process | diagnostic | m-user-bpm | none | false |
| q-exact-symbol | diagnostic | m-claim-next | m-claim-next | true |
| q-exact-kb | diagnostic | m-kb40 | m-kb40 | true |
| q-cn-matrix | diagnostic | m-cn-matrix | m-cn-matrix | true |
| q-cn-two-char | diagnostic | m-cn-matrix | none | false |
| q-route | diagnostic | m-route | m-route | true |
| q-no-answer | diagnostic | none | none | false |
| q-policy-impact | diagnostic | m-auth-change, m-auth-matrix | none | false |
| q-partial-symbol | diagnostic | m-claim-next | none | false |
| q-fullwidth-kb | diagnostic | m-kb40 | none | false |
| q-alias-simplified | diagnostic | m-user-bpm | none | false |
| q-long-no-answer | diagnostic | none | none | false |
| q-cross-project | diagnostic | none | none | false |
| q-candidate | diagnostic | none | none | false |
| q-rejected | diagnostic | none | none | false |
| q-superseded | diagnostic | none | none | false |
| q-stale | diagnostic | none | none | false |
| q-wrong-branch | diagnostic | none | none | false |
| q-warehouse-alias | held_out | m-warehouse | none | false |
| q-warehouse-negative | held_out | m-warehouse | m-warehouse | true |
| q-warehouse-symbol | held_out | m-warehouse | m-warehouse | true |
| q-courier-english | held_out | m-courier | none | false |
| q-courier-zh | held_out | m-courier | none | false |
| q-courier-mixed | held_out | m-courier | none | false |
| q-invoice-en | held_out | m-invoice | m-invoice | true |
| q-invoice-zh | held_out | m-invoice | none | false |
| q-invoice-uri | held_out | m-invoice | m-invoice | true |
| q-invoice-symbol | held_out | m-invoice | m-invoice | true |

- Warm P50/P95 0.12362500000000409/0.19029199999999946 ms（66 次）。冷開啟 1.5230420000000038 ms，冷查詢 P95 5.7846250000000055 ms。
- 建立 schema、資料及索引 48.62120900000001 ms，SQLite 798720 bytes，RSS 82048 KiB。
- 可見性違規 0。V2 索引一致性 不適用。
- 這次只量測 SQLite 檢索核心。發行尚需經獨立相關性標註及核准的資料集驗收。
