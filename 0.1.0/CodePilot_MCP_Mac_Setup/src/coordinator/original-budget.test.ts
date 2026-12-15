import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {initOriginalBudget,originalBudgetStatus,updateOriginalBudget,estimateCostCents,reserveCostCents,reserveOriginalBudget,settleOriginalBudget,reconcileOriginalBudget,budgetMonth} from "./original-budget.js";

const december=Date.parse("2026-12-31T15:59:59Z"),january=december+1000;
function fixture(db:Database.Database){
 db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE coordinator_jobs(job_id TEXT PRIMARY KEY,lease_until_ms INTEGER);
 CREATE TABLE coordinator_original_generation(job_id TEXT PRIMARY KEY,state TEXT,result_json TEXT,created_at_ms INTEGER);
 `);
 initOriginalBudget(db);
}
function grant(db:Database.Database,id:string,now:number){
 return db.transaction(()=>{
  db.prepare("INSERT INTO coordinator_jobs VALUES(?,NULL)").run(id);
  db.prepare("INSERT INTO coordinator_original_generation VALUES(?,'STARTED',NULL,?)").run(id,now);
  return reserveOriginalBudget(db,id,now);
 }).immediate();
}
const usage={promptTokens:100,audioTokens:150,textTokens:0,totalTokens:250};

test("TWD cents, conservative gross pricing and Taipei month boundary",()=>{
 assert.equal(reserveCostCents(36000),1092);
 assert.equal(estimateCostCents(usage,36000),11);
 assert.equal(estimateCostCents({...usage,totalTokens:300},36000),14);
 assert.equal(budgetMonth(december),"2026-12");
 assert.equal(budgetMonth(january),"2027-01");
});
test("atomic grants from separate connections share cap, survive restart and obey dynamic policy",()=>{
 const dir=mkdtempSync(join(tmpdir(),"original-budget-")),path=join(dir,"budget.sqlite");
 const a=new Database(path),b=new Database(path);
 try{
  fixture(a);initOriginalBudget(b);
  updateOriginalBudget(a,{expectedRevision:1,monthlyLimitCents:2000},december);
  grant(a,"one",december);
  assert.throws(()=>grant(b,"two",december),/ORIGINAL_BUDGET_EXHAUSTED/);
  assert.equal((b.prepare("SELECT COUNT(*) AS n FROM coordinator_original_generation").get() as {n:number}).n,1);
  assert.equal(originalBudgetStatus(b,december).reservedCents,1092);
  updateOriginalBudget(b,{expectedRevision:2,monthlyLimitCents:0},december);
  assert.equal(originalBudgetStatus(a,december).canGenerate,false);
  // Policy reduction must not prevent settling an already incurred provider charge.
  a.transaction(()=>settleOriginalBudget(a,"one",usage,december)).immediate();
  assert.equal(originalBudgetStatus(b,december).settledCents,11);
  assert.throws(()=>grant(b,"two",december),/ORIGINAL_BUDGET_EXHAUSTED/);
  updateOriginalBudget(a,{expectedRevision:3,monthlyLimitCents:10000},december);
  grant(b,"two",december);
  initOriginalBudget(b);
  assert.equal(originalBudgetStatus(b,december).reservedCents,1092);
  assert.equal(originalBudgetStatus(b,december).settledCents,11);
 }finally{a.close();b.close();rmSync(dir,{recursive:true,force:true});}
});
test("unresolved reservations carry across months; explicit reconciliation is audited and immutable",()=>{
 const db=new Database(":memory:");
 try{
  fixture(db);grant(db,"uncertain",december);
  const next=originalBudgetStatus(db,january);
  assert.equal(next.carriedReserveCents,1092);assert.equal(next.availableCents,8908);
  db.prepare("UPDATE coordinator_jobs SET lease_until_ms=? WHERE job_id=?").run(january+1000,"uncertain");
  assert.throws(()=>reconcileOriginalBudget(db,"uncertain",{confirmedCostCents:0,evidence:"Provider billing receipt verified"},january),/RECONCILE_CONFLICT/);
  reconcileOriginalBudget(db,"uncertain",{confirmedCostCents:15,evidence:"Provider billing receipt verified"},january+1001);
  assert.equal(originalBudgetStatus(db,january+1001).reservedCents,0);
  assert.equal(originalBudgetStatus(db,december).settledCents,15);
  assert.equal((db.prepare("SELECT state FROM coordinator_original_generation WHERE job_id='uncertain'").get() as {state:string}).state,"STARTED");
  assert.throws(()=>reconcileOriginalBudget(db,"uncertain",{confirmedCostCents:0,evidence:"Provider billing receipt verified"},january+1002),/RECONCILE_CONFLICT/);
  assert.throws(()=>settleOriginalBudget(db,"uncertain",usage,january+1002),/RECONCILED_CONFLICT/);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_original_budget_audit").get() as {n:number}).n,1);
 }finally{db.close();}
});
test("legacy generation ledger backfills once, charges completed usage, holds uncertain calls",()=>{
 const db=new Database(":memory:");
 try{
  fixture(db);
  for(const id of ["complete","unknown"])db.prepare("INSERT INTO coordinator_jobs VALUES(?,NULL)").run(id);
  const h="a".repeat(64);
  db.prepare("INSERT INTO coordinator_original_generation VALUES(?,'COMPLETED',?,?)").run("complete",JSON.stringify({requestSha256:h,rawSha256:h,mediaSha256:h,usage}),december);
  db.prepare("INSERT INTO coordinator_original_generation VALUES(?,'STARTED',NULL,?)").run("unknown",december);
  initOriginalBudget(db);initOriginalBudget(db);
  const status=originalBudgetStatus(db,december);assert.equal(status.settledCents,11);assert.equal(status.reservedCents,1092);assert.equal(status.unresolvedCount,1);
 }finally{db.close();}
});
