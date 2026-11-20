-- GBP MC 第三題：BFF、BAR User BPM、EJ 與 Host 的交易關聯。
-- 使用既有 SQLcl 連線執行。僅查 BARGADEV20，輸出聚合而不回傳個別交易 ID。
--
-- 原始碼查找順序
-- 1. bancsone-core 5.1.4 的 BpmControllerHelper：BFF 可用 HTTP RequestId
--    當初始 businessKey。BFF CommunicationAuditInterceptor 用引擎的
--    processInstanceId 與服務 ID 關聯下游呼叫。
-- 2. bancsone-bpm 5.1.4 的 DefaultBarBpmRqTransform：sendBack 路徑把
--    transactionDetailModel.chnlTransactionId 填入送往 BAR 的 businessKey。
-- 3. BAR process_bar_016 先 SaveTransactionDetails 再 WFMSRV0021。
--    process_bar_020 的 UpdateEjDetailsSaveBpm 用 businessKey 組 EJ 更新請求。
-- 4. EJ HBC_TXN_DTL 用 CHNL_TRANSACTION_ID 識別交易，另存交易狀態和
--    HOST_TRANSACTION_ID、HOST_TRANSACTION_REF_NO。BFF 的 Host 回應映射
--    隨服務而異，例如 CreateMuTwctResponseTransformer 從 OU/MU 組成 Host ID。
--
-- Oracle 查詢順序
-- 1. 檢查鍵格式及完整鍵能否對到 EJ。
-- 2. 對已確認的數字冒號鍵，取前綴對 EJ，另用流程 ID 對 Task。
-- 3. 分開核對 EJ 的兩個 Host 欄位。Host 業務結果需另查下游回應或 Host。
--
-- 2026-11-20 DEV：執行中 1,316 筆、歷史 1,612 筆皆為數字冒號鍵，均
-- 可用前綴對到 EJ，且有 Task 和至少一個 Host 欄位。完整鍵匹配 0 筆。
-- 64 筆執行中及 71 筆歷史鍵的後綴與流程定義 key 不同。66 筆 EJ 同時
-- 填了兩個 Host 欄位且值不同。跨版本或環境須重新確認鍵形狀及落帳狀態。

WITH processes AS (
    SELECT 'runtime' AS origin, TO_CHAR(business_key_) AS business_key
    FROM BARGADEV20.boa_act_ru_execution
    WHERE id_ = proc_inst_id_
    UNION ALL
    SELECT 'history', TO_CHAR(business_key_)
    FROM BARGADEV20.boa_act_hi_procinst
),
classified AS (
    SELECT origin, business_key,
           CASE
               WHEN business_key IS NULL THEN 'missing'
               WHEN REGEXP_LIKE(business_key, '^[0-9]+$') THEN 'numeric'
               WHEN REGEXP_LIKE(business_key, '^[0-9]+:') THEN 'numeric_colon_prefix'
               ELSE 'other'
           END AS key_shape
    FROM processes
)
SELECT p.origin, p.key_shape, COUNT(*) AS instances,
       COUNT(ej.chnl_transaction_id) AS full_key_matches
FROM classified p
LEFT JOIN BARGADEV20.hbc_txn_dtl ej
    ON p.business_key = TO_CHAR(ej.chnl_transaction_id)
GROUP BY p.origin, p.key_shape
ORDER BY p.origin, p.key_shape;

WITH processes AS (
    SELECT 'runtime' AS origin, id_ AS process_id, proc_def_id_,
           TO_CHAR(business_key_) AS business_key
    FROM BARGADEV20.boa_act_ru_execution
    WHERE id_ = proc_inst_id_
    UNION ALL
    SELECT 'history', proc_inst_id_, proc_def_id_, TO_CHAR(business_key_)
    FROM BARGADEV20.boa_act_hi_procinst
),
tasks AS (
    SELECT 'runtime' AS origin, proc_inst_id_, COUNT(*) AS task_count
    FROM BARGADEV20.boa_act_ru_task
    GROUP BY proc_inst_id_
    UNION ALL
    SELECT 'history', proc_inst_id_, COUNT(*)
    FROM BARGADEV20.boa_act_hi_taskinst
    GROUP BY proc_inst_id_
)
SELECT p.origin, COUNT(*) AS process_ej_pairs,
       COUNT(CASE WHEN d.id_ IS NULL THEN 1 END) AS missing_definition,
       COUNT(CASE WHEN SUBSTR(p.business_key, INSTR(p.business_key, ':') + 1)
                            <> TO_CHAR(d.key_) THEN 1 END) AS different_suffix,
       COUNT(CASE WHEN t.task_count > 0 THEN 1 END) AS with_task,
       COUNT(CASE WHEN t.task_count > 0 AND (
           ej.host_transaction_id IS NOT NULL OR ej.host_transaction_ref_no IS NOT NULL
       ) THEN 1 END) AS with_task_and_host_field
FROM processes p
JOIN BARGADEV20.hbc_txn_dtl ej
    ON SUBSTR(p.business_key, 1, INSTR(p.business_key, ':') - 1)
       = TO_CHAR(ej.chnl_transaction_id)
LEFT JOIN BARGADEV20.boa_act_re_procdef d ON d.id_ = p.proc_def_id_
LEFT JOIN tasks t ON t.origin = p.origin AND t.proc_inst_id_ = p.process_id
WHERE REGEXP_LIKE(p.business_key, '^[0-9]+:')
GROUP BY p.origin
ORDER BY p.origin;

SELECT COUNT(*) AS ej_rows_with_different_host_id_and_ref
FROM BARGADEV20.hbc_txn_dtl
WHERE host_transaction_id IS NOT NULL
  AND host_transaction_ref_no IS NOT NULL
  AND host_transaction_id <> host_transaction_ref_no;
