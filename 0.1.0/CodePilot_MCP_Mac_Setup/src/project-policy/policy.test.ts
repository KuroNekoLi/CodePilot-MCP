import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ProjectPolicyManager } from "./manager.js";
import { ProjectPolicyRepository } from "./repository.js";
import { SecurityPolicyManager } from "../security-policy/manager.js";
import { SecurityPolicyRepository } from "../security-policy/repository.js";

async function fixture(run:(manager:ProjectPolicyManager,open:()=>Database.Database)=>void|Promise<void>){
 const dir=mkdtempSync(join(tmpdir(),"codepilot-development-policy-"));
 const open=()=>new Database(join(dir,"test.sqlite3"));
 try{await run(new ProjectPolicyManager(new ProjectPolicyRepository(open)),open);}
 finally{rmSync(dir,{recursive:true,force:true});}
}
test("supplemental development checks default off and persist across instances",()=>fixture((m,open)=>{
 assert.deepEqual(m.plannedAdditionalChecks("project-a"),[]);
 m.update(0,{scope:"project",projectId:"project-a",check:"test",mode:"enabled"});
 const fresh=new ProjectPolicyManager(new ProjectPolicyRepository(open));
 assert.deepEqual(fresh.plannedAdditionalChecks("project-a"),["test"]);
 assert.deepEqual(fresh.plannedAdditionalChecks("project-b"),[]);
}));
test("independent check overrides inherit global values and remove empty project entries",()=>fixture(m=>{
 m.update(0,{scope:"global",check:"lint",enabled:true});
 m.update(1,{scope:"project",projectId:"project-a",check:"lint",mode:"disabled"});
 m.update(2,{scope:"project",projectId:"project-a",check:"test",mode:"enabled"});
 assert.deepEqual(m.plannedAdditionalChecks("project-a"),["test"]);
 assert.deepEqual(m.plannedAdditionalChecks("project-b"),["lint"]);
 m.update(3,{scope:"project",projectId:"project-a",check:"lint",mode:"inherit"});
 m.update(4,{scope:"project",projectId:"project-a",check:"test",mode:"inherit"});
 assert.deepEqual(m.plannedAdditionalChecks("project-a"),["lint"]);
 assert.deepEqual(m.status().projects,{});
}));
test("revision conflicts and no-op updates preserve the audit",()=>fixture(m=>{
 m.update(0,{scope:"global",check:"test",enabled:true});
 assert.throws(()=>m.update(0,{scope:"global",check:"test",enabled:false}),/PROJECT_POLICY_REVISION_CONFLICT/);
 assert.equal(m.update(1,{scope:"global",check:"test",enabled:true}).revision,1);
 assert.equal(m.audit().length,1);
}));
test("policy validation rejects malformed check names and corrupt stored state",()=>fixture((m,open)=>{
 assert.throws(()=>m.update(0,{scope:"project",projectId:"../x",check:"lint",mode:"enabled"}));
 m.update(0,{scope:"global",check:"test",enabled:true});
 const db=open();try{db.prepare("UPDATE development_project_policy SET data_json=?").run("{}");}finally{db.close();}
 assert.throws(()=>m.status(),/PROJECT_POLICY_STATE_INVALID/);
}));
test("development and security policies have independent revisions",()=>fixture((m,open)=>{
 const s=new SecurityPolicyManager(new SecurityPolicyRepository(open));
 s.update(0,{scope:"global",enabled:true});
 m.update(0,{scope:"global",check:"lint",enabled:true});
 m.update(1,{scope:"global",check:"test",enabled:true});
 assert.equal(s.status().revision,1);
 assert.equal(s.optionalAuditFor("project-a").enabled,true);
 assert.equal(m.status().revision,2);
}));
test("supplemental preferences cannot change commit subject validation",()=>fixture(m=>{
 assert.throws(()=>m.validateCommitMessage("invalid subject"),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
 m.update(0,{scope:"global",check:"test",enabled:true});
 assert.throws(()=>m.validateCommitMessage("invalid subject"),/GIT_COMMIT_MESSAGE_POLICY_INVALID/);
 m.validateCommitMessage("test: 驗證專案政策");
}));
test("governance summary uses existing reader and propagates errors without exposing policy details",()=>fixture(async(_m,open)=>{
 const m=new ProjectPolicyManager(new ProjectPolicyRepository(open),async(project,root)=>{
   assert.equal(project,"project-a");assert.equal(root,"canonical-fixture");return null;
 });
 assert.deepEqual(await m.governanceSummary("project-a","canonical-fixture"),{projectId:"project-a",architectureGovernance:"not-configured",commitSubjectPolicy:"conventional-zh-TW"});
 const bad=new ProjectPolicyManager(new ProjectPolicyRepository(open),async()=>{throw Error("GIT_GOVERNANCE_POLICY_INVALID");});
 await assert.rejects(()=>bad.governanceSummary("project-a","canonical-fixture"),/GIT_GOVERNANCE_POLICY_INVALID/);
}));
