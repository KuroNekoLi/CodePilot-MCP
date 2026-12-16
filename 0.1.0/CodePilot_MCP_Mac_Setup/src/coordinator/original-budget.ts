import type Database from "better-sqlite3";
import {z} from "zod";
import {usageSchema,generationResultSchema,TTS_MODEL} from "./original-content-contract.js";

const amount=z.number().int().min(0).max(100_000_000);
export const budgetUpdateSchema=z.object({expectedRevision:z.number().int().positive(),monthlyLimitCents:amount,fxMilli:z.number().int().min(1000).max(1000000).optional()}).strict();
export const budgetReconcileSchema=z.object({confirmedCostCents:amount,evidence:z.string().trim().min(12).max(2000)}).strict();
type Usage=z.infer<typeof usageSchema>;
type Policy={revision:number;monthlyLimitCents:number;fxMilli:number};
const defaultPolicy:Policy={revision:1,monthlyLimitCents:10000,fxMilli:36000};
// Gross non-promotional rate: USD 1 / 18 per million input/output tokens.
// Provider documented max 8192 input / 16384 output. Ignore credits/cached discounts.
export function estimateCostCents(usage:{promptTokens:number;audioTokens:number;textTokens:number;totalTokens:number},fxMilli:number){
 const output=Math.max(usage.audioTokens+usage.textTokens,usage.totalTokens-usage.promptTokens);
 const n=(BigInt(usage.promptTokens)+18n*BigInt(output))*BigInt(fxMilli);
 const cents=(n+9999999n)/10000000n;
 if(cents>BigInt(Number.MAX_SAFE_INTEGER))throw Error("ORIGINAL_BUDGET_COST_INVALID");
 return Number(cents);
}
export const reserveCostCents=(fxMilli:number)=>estimateCostCents({promptTokens:8192,audioTokens:16384,textTokens:0,totalTokens:24576},fxMilli);
export function budgetMonth(now:number){return new Date(now+8*3600000).toISOString().slice(0,7);}
export function initOriginalBudget(db:Database.Database){
 db.exec(`
 CREATE TABLE IF NOT EXISTS coordinator_original_budget_policy(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,
  monthly_limit_cents INTEGER NOT NULL CHECK(monthly_limit_cents>=0),fx_milli INTEGER NOT NULL CHECK(fx_milli>0)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_original_budget_ledger(
  job_id TEXT PRIMARY KEY REFERENCES coordinator_original_generation(job_id), month TEXT NOT NULL,
  policy_revision INTEGER NOT NULL,fx_milli INTEGER NOT NULL,reserved_cents INTEGER NOT NULL,
  settled_cents INTEGER, settlement TEXT CHECK(settlement IN ('USAGE','ADMIN_RECONCILED')),
  capture_json TEXT,evidence TEXT,created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_original_text_grants(
  job_id TEXT PRIMARY KEY REFERENCES coordinator_jobs(job_id), month TEXT NOT NULL,
  allocated_cents INTEGER NOT NULL CHECK(allocated_cents>0), created_at_ms INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS coordinator_original_budget_audit(
  id INTEGER PRIMARY KEY,kind TEXT NOT NULL,detail_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL
 ) STRICT;`);
 db.transaction(()=>{
  db.prepare("INSERT OR IGNORE INTO coordinator_original_budget_policy VALUES(1,?,?,?)").run(defaultPolicy.revision,defaultPolicy.monthlyLimitCents,defaultPolicy.fxMilli);
  // Existing generations cannot vanish from the ledger on migration.
  const rows=db.prepare("SELECT g.job_id,g.state,g.result_json,g.created_at_ms FROM coordinator_original_generation g LEFT JOIN coordinator_original_budget_ledger b USING(job_id) WHERE b.job_id IS NULL").all() as Array<{job_id:string;state:string;result_json:string|null;created_at_ms:number}>;
  for(const row of rows){
   const cost=row.state==="COMPLETED"?estimateCostCents(generationResultSchema.parse(JSON.parse(row.result_json!)).usage,defaultPolicy.fxMilli):null;
   db.prepare("INSERT INTO coordinator_original_budget_ledger(job_id,month,policy_revision,fx_milli,reserved_cents,settled_cents,settlement,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?)").run(row.job_id,budgetMonth(row.created_at_ms),1,defaultPolicy.fxMilli,reserveCostCents(defaultPolicy.fxMilli),cost,cost===null?null:"USAGE",row.created_at_ms,row.created_at_ms);
  }
 }).immediate();
}
function policy(db:Database.Database):Policy{
 return db.prepare("SELECT revision,monthly_limit_cents AS monthlyLimitCents,fx_milli AS fxMilli FROM coordinator_original_budget_policy WHERE singleton=1").get() as Policy;
}
export function originalBudgetStatus(db:Database.Database,now=Date.now()){
 const p=policy(db),month=budgetMonth(now);
 const totals=db.prepare("SELECT COALESCE(SUM(CASE WHEN month=? THEN COALESCE(settled_cents,0) ELSE 0 END),0) AS settledCents,COALESCE(SUM(CASE WHEN settled_cents IS NULL THEN reserved_cents ELSE 0 END),0) AS reservedCents,COALESCE(SUM(CASE WHEN settled_cents IS NULL AND month<>? THEN reserved_cents ELSE 0 END),0) AS carriedReserveCents,COALESCE(SUM(CASE WHEN settled_cents IS NULL THEN 1 ELSE 0 END),0) AS unresolvedCount FROM coordinator_original_budget_ledger").get(month,month) as {settledCents:number;reservedCents:number;carriedReserveCents:number;unresolvedCount:number};
 const textAllocatedCents=(db.prepare("SELECT COALESCE(SUM(allocated_cents),0) AS n FROM coordinator_original_text_grants WHERE month=?").get(month) as {n:number}).n;
 const availableCents=Math.max(0,p.monthlyLimitCents-totals.settledCents-totals.reservedCents-textAllocatedCents),nextReservationCents=reserveCostCents(p.fxMilli);
 return {...p,currency:"TWD",timeZone:"Asia/Taipei",month,model:TTS_MODEL,rateUsdPerMillion:{input:1,output:18},...totals,textAllocatedCents,availableCents,nextReservationCents,canGenerate:p.monthlyLimitCents>0&&availableCents>=nextReservationCents};
}
export function updateOriginalBudget(db:Database.Database,input:unknown,now=Date.now()){
 const r=budgetUpdateSchema.parse(input);
 return db.transaction(()=>{
  const before=policy(db);if(before.revision!==r.expectedRevision)throw Error("ORIGINAL_BUDGET_REVISION_CONFLICT");
  db.prepare("UPDATE coordinator_original_budget_policy SET revision=revision+1,monthly_limit_cents=?,fx_milli=? WHERE singleton=1").run(r.monthlyLimitCents,r.fxMilli??before.fxMilli);
  db.prepare("INSERT INTO coordinator_original_budget_audit(kind,detail_json,created_at_ms) VALUES('POLICY_UPDATE',?,?)").run(JSON.stringify({before,after:policy(db)}),now);
  return originalBudgetStatus(db,now);
 }).immediate();
}
// Caller MUST be within the same immediate transaction as one-shot generation grant.
export function reserveOriginalBudget(db:Database.Database,jobId:string,now:number){
 const b=originalBudgetStatus(db,now);
 if(!b.canGenerate)throw Error("ORIGINAL_BUDGET_EXHAUSTED");
 db.prepare("INSERT INTO coordinator_original_budget_ledger(job_id,month,policy_revision,fx_milli,reserved_cents,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?)").run(jobId,b.month,b.revision,b.fxMilli,b.nextReservationCents,now,now);
 return {reservedCents:b.nextReservationCents,month:b.month,policyRevision:b.revision};
}
export function settleOriginalBudget(db:Database.Database,jobId:string,usage:Usage,now:number){
 const row=db.prepare("SELECT fx_milli,settled_cents,settlement FROM coordinator_original_budget_ledger WHERE job_id=?").get(jobId) as {fx_milli:number;settled_cents:number|null;settlement:string|null}|undefined;
 if(!row)throw Error("ORIGINAL_BUDGET_RESERVATION_REQUIRED");
 const cost=estimateCostCents(usage,row.fx_milli);
 if(row.settlement==="ADMIN_RECONCILED")throw Error("ORIGINAL_BUDGET_RECONCILED_CONFLICT");
 if(row.settled_cents!==null&&row.settled_cents!==cost)throw Error("ORIGINAL_BUDGET_SETTLEMENT_CONFLICT");
 db.prepare("UPDATE coordinator_original_budget_ledger SET settled_cents=?,settlement='USAGE',updated_at_ms=? WHERE job_id=? AND settled_cents IS NULL").run(cost,now,jobId);
 return cost;
}
export function reconcileOriginalBudget(db:Database.Database,jobId:string,input:unknown,now=Date.now()){
 const r=budgetReconcileSchema.parse(input);
 return db.transaction(()=>{
  const row=db.prepare("SELECT g.state,j.lease_until_ms,b.settled_cents FROM coordinator_original_generation g JOIN coordinator_jobs j USING(job_id) JOIN coordinator_original_budget_ledger b USING(job_id) WHERE g.job_id=?").get(jobId) as {state:string;lease_until_ms:number|null;settled_cents:number|null}|undefined;
  if(!row)throw Error("ORIGINAL_BUDGET_RESERVATION_NOT_FOUND");
  if(row.state!=="STARTED"||row.settled_cents!==null||Number(row.lease_until_ms??0)>now)throw Error("ORIGINAL_BUDGET_RECONCILE_CONFLICT");
  db.prepare("UPDATE coordinator_original_budget_ledger SET settled_cents=?,settlement='ADMIN_RECONCILED',evidence=?,updated_at_ms=? WHERE job_id=?").run(r.confirmedCostCents,r.evidence,now,jobId);
  db.prepare("INSERT INTO coordinator_original_budget_audit(kind,detail_json,created_at_ms) VALUES('RECONCILE',?,?)").run(JSON.stringify({jobId,...r}),now);
  // No regrant: the existing STARTED generation row remains immutable.
  return originalBudgetStatus(db,now);
 }).immediate();
}
export function originalBudgetEntries(db:Database.Database){
 return db.prepare("SELECT b.job_id,b.month,b.reserved_cents,b.settled_cents,b.settlement,b.evidence,b.created_at_ms,b.updated_at_ms,g.state AS generation_state FROM coordinator_original_budget_ledger b JOIN coordinator_original_generation g USING(job_id) ORDER BY b.created_at_ms DESC LIMIT 200").all();
}

// Conservative configured allocation, not a provider billing receipt. Never auto-regrant.
export function reserveOriginalTextBudget(db:Database.Database,jobId:string,cents:number,now:number){
 if(!Number.isSafeInteger(cents)||cents<=0||cents>100000000)throw Error("ORIGINAL_TEXT_BUDGET_NOT_CONFIGURED");
 if(db.prepare("SELECT 1 FROM coordinator_original_text_grants WHERE job_id=?").get(jobId))
   throw Error("ORIGINAL_TEXT_RECONCILE_REQUIRED");
 const b=originalBudgetStatus(db,now);
 if(b.availableCents<cents+b.nextReservationCents)throw Error("ORIGINAL_BUDGET_EXHAUSTED");
 db.prepare("INSERT INTO coordinator_original_text_grants VALUES(?,?,?,?)").run(jobId,b.month,cents,now);
 return {granted:true,allocatedCents:cents,month:b.month};
}
