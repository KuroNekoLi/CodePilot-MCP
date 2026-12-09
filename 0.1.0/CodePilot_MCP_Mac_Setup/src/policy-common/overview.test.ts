import assert from "node:assert/strict";
import test from "node:test";
import { initialPolicy, type PolicyState } from "../security-policy/schema.js";
import { initialProjectPolicy, type ProjectPolicyState } from "../project-policy/schema.js";
import { buildPolicyOverview } from "./overview.js";
import { resolvePreference } from "./resolve.js";

test("shared preference resolver covers global inheritance and explicit override",()=>{
  for(const global of [false,true]){
    assert.deepEqual(resolvePreference(global,undefined),{enabled:global,source:"global"});
    assert.deepEqual(resolvePreference(global,"enabled"),{enabled:true,source:"project"});
    assert.deepEqual(resolvePreference(global,"disabled"),{enabled:false,source:"project"});
  }
});

test("owner overview resolves actual registered rows from one read per policy",()=>{
  const s:PolicyState={...initialPolicy(),revision:3,projects:{"p_a":"enabled","p_orphan":"enabled"}};
  const d:ProjectPolicyState={...initialProjectPolicy(),revision:8,global:{lint:true,test:false,hookReview:false},projects:{"p_a":{lint:"disabled",test:"enabled"}}};
  let securityReads=0,developmentReads=0;
  const rows=Array.from({length:100},(_,i)=>({project_id:i===0?"p_a":"p_"+i,name:"Project "+i,access_mode:"read_write" as const,canonical_root:"not-for-display"}));
  const result=buildPolicyOverview(rows,{status:()=>{securityReads++;return s;}},{status:()=>{developmentReads++;return d;}});
  assert.equal(securityReads,1);assert.equal(developmentReads,1);
  assert.equal(result.security_revision,3);assert.equal(result.development_revision,8);
  assert.equal(result.projects.length,100);
  assert.equal(result.projects[0]!.optionalRepositoryAudit.enabled,true);
  assert.equal(result.projects[0]!.development.checks.lint.enabled,false);
  assert.equal(result.projects[0]!.development.checks.test.enabled,true);
  assert.equal(result.projects[1]!.optionalRepositoryAudit.enabled,false);
  assert.equal(result.projects[1]!.development.checks.lint.source,"global");
  assert.equal(result.projects.some(p=>p.project_id==="p_orphan"),false);
  assert.equal(JSON.stringify(result).includes("not-for-display"),false);
});

test("duplicate registry identity rejected and storage errors propagated",()=>{
  const p={project_id:"p_a",name:"A",access_mode:"read_only" as const};
  const s={status:initialPolicy},d={status:initialProjectPolicy};
  assert.throws(()=>buildPolicyOverview([p,p],s,d),/PROJECT_POLICY_DUPLICATE_PROJECT/);
  assert.throws(()=>buildPolicyOverview([p],{status:()=>{throw Error("SECURITY_POLICY_STATE_INVALID");}},d),/SECURITY_POLICY_STATE_INVALID/);
});
