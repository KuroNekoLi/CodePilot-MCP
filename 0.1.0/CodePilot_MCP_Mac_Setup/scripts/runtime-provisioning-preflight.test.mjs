import {test} from "node:test";
import assert from "node:assert/strict";
import {assess} from "./runtime-provisioning-preflight.mjs";
const revision="a".repeat(40);
const base={revision,remote:revision,verified:true,recoveryClear:true,updater:"Ready",bootstrap:"Different",muse:"Absent",museFiles:"Absent",listener:"Present"};
test("existing runtime yields ordered read-only assessment",()=>{
 const p=assess(base);assert.equal(p.state,"REVIEW_PLAN");assert.equal(p.write_authorized,false);
 assert.deepEqual(p.actions,["BOOTSTRAP_MIGRATION","MUSE_GRACEFUL_HANDOFF_REQUIRED","MUSE_SUPERVISOR_INSTALL"]);
});
test("mismatch, dirty release, recovery and ambiguous observations block",()=>{
 for(const v of [{remote:"b".repeat(40)},{verified:false},{recoveryClear:false},{updater:"Running"},{bootstrap:"Unknown"},{muse:"Unknown"},{museFiles:"Partial"},{listener:"Unknown"}]){
  assert.equal(assess({...base,...v}).state,"BLOCKED");
 }
});
test("existing supervisor is verified rather than reinstalled",()=>{
 const p=assess({...base,bootstrap:"Current",muse:"Running",museFiles:"Present"});
 assert.deepEqual(p.actions,["MUSE_SUPERVISOR_VERIFY"]);assert.equal(p.write_authorized,false);
});
test("unknown data cannot grant execution and output is bounded",()=>{
 const p=assess({revision:"unverified",remote:"unverified",write_authorized:true,arbitrary:"untrusted-value"});
 assert.equal(p.state,"BLOCKED");assert.equal(p.write_authorized,false);assert.equal(p.revision,null);
 assert.equal(JSON.stringify(p).includes("untrusted-value"),false);
});
