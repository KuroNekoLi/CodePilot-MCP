import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {platforms,maxAgeMs,validRun,validJob,sameInputs,planVerification,gate,runtimeContract} from "./runtime-verification-plan.mjs";
const repository="KuroNekoLi/CodePilot-MCP",ref="b".repeat(40),source="a".repeat(40),now=Date.parse("2026-12-11T12:00:00Z");
const at=new Date(now-1000).toISOString();
const run={id:123,run_attempt:1,event:"push",head_branch:"main",status:"completed",conclusion:"success",path:".github/workflows/coordinator-cicd.yml",head_repository:{full_name:repository},repository:{full_name:repository},head_sha:source,updated_at:at};
const steps=["Verify native runtime build, launcher and automatic-update contract","Verify Agent Intelligence and Code Intelligence","Verify Git operations in isolated synthetic repositories","Verify governance, authentication and secret review"].map(name=>({name,status:"completed",conclusion:"success"}));
const job=(platform,overrides={})=>({id:456,run_id:run.id,head_sha:source,name:"verify-runtime ("+platform+")",status:"completed",conclusion:"success",completed_at:at,steps,...overrides});
const fp={fingerprint:"c".repeat(64),policy:"d".repeat(64),legacy:false};
const options={ref,event:"push",repository,now,getFingerprint:()=>fp,isAncestor:()=>true,query:endpoint=>endpoint.includes("/jobs?")?{jobs:platforms.map(p=>job(p))}:{workflow_runs:[run]}};
const modes=x=>x.platforms.map(e=>e.mode);
const check=(e,m)=>gate(e,{ref,now,planResult:"success",matrixResult:m});
test("verified main jobs reuse both platform receipts",()=>{const e=planVerification(options);assert.deepEqual(modes(e),["reused","reused"]);assert.equal(check(e,"skipped").gate,"PASS");});
test("cancelled macOS runs fresh without invalidating Windows evidence",()=>{const e=planVerification({...options,query:endpoint=>endpoint.includes("/jobs?")?{jobs:[job(platforms[0],{conclusion:"cancelled"}),job(platforms[1])]}:{workflow_runs:[run]}});assert.deepEqual(modes(e),["fresh","reused"]);assert.equal(check(e,"success").gate,"PASS");assert.throws(()=>check(e,"cancelled"));});
test("manual and weekly full verification never reuse",()=>{for(const event of ["schedule","workflow_dispatch"])assert.deepEqual(modes(planVerification({...options,event})),["fresh","fresh"]);});
test("API outage or unknown fingerprint fails closed to full matrix",()=>{for(const overrides of [{query:()=>{throw Error("offline")}},{getFingerprint:()=>{throw Error("unknown")}}])assert.deepEqual(modes(planVerification({...options,...overrides})),["fresh","fresh"]);});
test("untrusted, stale, failed and non-ancestor runs rejected",()=>{for(const invalid of [{event:"pull_request"},{head_branch:"feature"},{conclusion:"cancelled"},{repository:{full_name:"other/repo"}},{updated_at:new Date(now-maxAgeMs-1).toISOString()}])assert.equal(validRun({...run,...invalid},repository,now),false);assert.deepEqual(modes(planVerification({...options,isAncestor:()=>false})),["fresh","fresh"]);});
test("job must match commit, run, real execution steps and age",()=>{for(const invalid of [{head_sha:ref},{run_id:999},{conclusion:"skipped"},{steps:[]},{completed_at:new Date(now-maxAgeMs-1).toISOString()}])assert.equal(validJob(job(platforms[0],invalid),run,platforms[0],now),false);});
test("changes in fingerprint or policy invalidate evidence",()=>{assert.equal(sameInputs(fp,{...fp,fingerprint:"e".repeat(64)},run),false);assert.equal(sameInputs(fp,{...fp,policy:"e".repeat(64)},run),false);assert.equal(sameInputs(fp,{...fp,legacy:true,policy:"e".repeat(64)},run),false);});
test("only designated trusted legacy bootstrap may cross policy installation",()=>{assert.equal(sameInputs(fp,{...fp,legacy:true,policy:"e".repeat(64)},{id:48774207163,head_sha:"1320cbef07570e159f87a971015e5c1ab5b128fa",run_attempt:1}),true);});
test("gate rejects missing, duplicated, stale, cancelled or failed evidence",()=>{const e=planVerification(options);assert.throws(()=>check({...e,platforms:[e.platforms[0],e.platforms[0]]},"skipped"));assert.throws(()=>check({...e,platforms:[{...e.platforms[0],completedAt:new Date(now-maxAgeMs-1).toISOString()},e.platforms[1]]},"skipped"));assert.throws(()=>gate(e,{ref,now,planResult:"failure",matrixResult:"skipped"}));assert.throws(()=>check(planVerification({...options,event:"schedule"}),"skipped"));assert.throws(()=>check(planVerification({...options,event:"schedule"}),"failure"));});
test("runtime contract keeps exact steps and normalizes only known matrix wiring",()=>{const base="name: CI\non: push\npermissions:\n  contents: read\ndefaults:\n  run:\n    shell: bash\njobs:\n  verify-runtime:\n    strategy:\n      matrix:\n        os: [macos-latest, windows-2022]\n    runs-on: ${{ matrix.os }}\n    steps:\n      - run: npm ci\n  publish:\n    runs-on: ubuntu-24.04\n";const dynamic=base.replace("  verify-runtime:\n","  verify-runtime:\n    needs: plan-runtime\n    if: needs.plan-runtime.outputs.required_count != '0'\n").replace("os: [macos-latest, windows-2022]","os: ${{ fromJSON(needs.plan-runtime.outputs.matrix) }}");assert.equal(runtimeContract(base),runtimeContract(dynamic));assert.notEqual(runtimeContract(base),runtimeContract(base.replace("npm ci","npm install")));});

test("production jobs explicitly handle a skipped native matrix without bypassing verification",()=>{
  const source=readFileSync(new URL("../../../.github/workflows/coordinator-cicd.yml",import.meta.url),"utf8");
  for(const [job,dependencies] of [["publish",["verify","runtime-verification-gate"]],["deploy",["verify","publish"]],["approve-runtime",["verify","runtime-verification-gate","publish","deploy"]]]){
    const block=source.split(new RegExp("^  "+job+":\\n","m"))[1];
    assert.ok(block,"missing "+job);
    const condition=block.match(/^    if: (.+)$/m)?.[1]??"";
    assert.ok(condition.includes("!cancelled()"),job+" must override implicit success()");
    for(const dependency of dependencies)assert.ok(condition.includes("needs."+dependency+".result == 'success'"),job+" missing explicit "+dependency+" gate");
    assert.ok(condition.includes("refs/heads/main"),job+" missing branch restriction");
  }
  assert.match(source,/needs\.deploy\.outputs\.verified == 'true'/);
});
