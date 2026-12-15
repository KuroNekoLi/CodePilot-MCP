import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { LocalOwnerVerifier } from "../../trust/owner.js";
import { approveProjectRegistration, requestProjectRegistration } from "../../workspace/registry.js";
import { parseGitHubOrigin, resolveRepositoryIdentity } from "./repository-identity.js";
import { createGitHubVerifier, type RepositoryVerifier } from "./github-provider.js";
import { OwnerEnrollmentAuthority } from "./owner-enrollment.js";
import { readApprovedWorkspace } from "./workspace-binding.js";

const locator=parseGitHubOrigin("git@github.com:owner/repo.git");
const owner=new LocalOwnerVerifier(async()=>true);
const target={device_id:"mac",project_id:"p_mac",access:"write" as const};
function fixture(){
  let now=1000,account="42",repoOwner="51",approval="a1",canWrite=true,available=true;
  const verify:RepositoryVerifier=async(tenant,loc)=>{
    if(!available)throw Error("MEMORY_PROVIDER_ACCESS_DENIED");
    return {repository:resolveRepositoryIdentity(tenant,loc,{id:"123",full_name:"owner/repo",can_read:true}),account_id:account,repository_owner_id:repoOwner};
  };
  const authority=new OwnerEnrollmentAuthority({tenant_id:"tenant_a",verify,now:()=>now,
    workspace:async(device_id,project_id)=>({identity:{device_id,project_id,approval_id:approval,locator},can_write:canWrite})});
  return {authority,advance:()=>{now+=300001;},account:()=>{account="43";},transfer:()=>{repoOwner="52";},
    changeApproval:()=>{approval="a2";},denyWrite:()=>{canWrite=false;},disconnect:()=>{available=false;}};
}
test("provider uses fixed authenticated endpoints, no redirects, and stable numeric IDs",async()=>{
  const paths:string[]=[];
  const verify=createGitHubVerifier({credential:async()=>["fixture","auth"].join("-"),transport:async(input,init)=>{
    paths.push(String(input));assert.equal(init?.redirect,"error");assert.equal(init?.method,"GET");
    return Response.json(paths.length===1?{id:42}:{id:123,full_name:"Owner/Repo",owner:{id:51},permissions:{pull:true}});
  }});
  const v=await verify("tenant_a",locator);
  assert.deepEqual(paths,["https://api.github.com/user","https://api.github.com/repos/owner/repo"]);
  assert.equal(v.account_id,"42");assert.equal(v.repository_owner_id,"51");assert.equal(v.repository.repository_id,"123");
});
test("provider access denied, redirects and malformed metadata fail closed",async()=>{
  for(const status of [401,403,404,302,500]){
    const verify=createGitHubVerifier({credential:async()=>"fixture",transport:async()=>new Response("error",{status})});
    await assert.rejects(verify("tenant_a",locator),/MEMORY_PROVIDER_/);
  }
  const verify=createGitHubVerifier({credential:async()=>"fixture",transport:async(input)=>Response.json(String(input).endsWith("/user")?{id:42}:{id:123,full_name:"owner/repo",owner:{id:51},permissions:{pull:false}})});
  await assert.rejects(verify("tenant_a",locator),/ACCESS_DENIED/);
  const oversize=createGitHubVerifier({credential:async()=>"fixture",transport:async()=>new Response("x".repeat(140000))});
  await assert.rejects(oversize("tenant_a",locator),/INVALID_RESPONSE/);
});
test("owner proof single use, preview binding, cross-device same repository",async()=>{
  const {authority}=fixture();
  const preview=await authority.preview(target);
  const proof=await owner.verify();
  const mac=await authority.activate(preview.preview_id,proof);
  await assert.rejects(authority.activate(preview.preview_id,await owner.verify()),/PREVIEW_UNAVAILABLE/);
  const winTarget={device_id:"win",project_id:"p_win",access:"read" as const};
  const w=await authority.preview(winTarget);
  await assert.rejects(authority.activate(w.preview_id,proof),/TRUST_LOCAL_OWNER_REQUIRED/);
  const wp=await authority.preview(winTarget);
  const win=await authority.activate(wp.preview_id,await owner.verify());
  assert.equal(mac.binding.repository.repository_key,win.binding.repository.repository_key);
  await assert.rejects(authority.authorize(mac.enrollment_id,winTarget),/ACCESS_DENIED/);
  await assert.rejects(authority.authorize(win.enrollment_id,{...winTarget,access:"write"}),/ACCESS_DENIED/);
  assert.equal((await authority.authorize(mac.enrollment_id,target)).enrollment_id,mac.enrollment_id);
});
test("expired preview, changed account, owner transfer and local approval invalidate enrollment",async()=>{
  for(const mutate of ["advance","account","transfer","changeApproval","denyWrite","disconnect"] as const){
    const f=fixture();const preview=await f.authority.preview(target);f[mutate]();
    await assert.rejects(f.authority.activate(preview.preview_id,await owner.verify()));
  }
});
test("authorization rechecks provider and local workspace, revocation invalidates grant",async()=>{
  for(const mutate of ["account","transfer","changeApproval","denyWrite","disconnect"] as const){
    const f=fixture();const p=await f.authority.preview(target);
    const g=await f.authority.activate(p.preview_id,await owner.verify());
    f[mutate]();await assert.rejects(f.authority.authorize(g.enrollment_id,target));
  }
  const {authority}=fixture();const p=await authority.preview(target);
  const g=await authority.activate(p.preview_id,await owner.verify());
  authority.revoke(g.enrollment_id,await owner.verify());
  await assert.rejects(authority.authorize(g.enrollment_id,target),/ACCESS_DENIED/);
});
test("replacement invalidates old enrollment and denied owner proof cannot activate",async()=>{
  const {authority}=fixture();const a=await authority.preview(target);
  const first=await authority.activate(a.preview_id,await owner.verify());
  const b=await authority.preview({...target,access:"read"});
  const second=await authority.activate(b.preview_id,await owner.verify());
  await assert.rejects(authority.authorize(first.enrollment_id,target),/ACCESS_DENIED/);
  await assert.rejects(authority.authorize(second.enrollment_id,target),/ACCESS_DENIED/);
  const c=await authority.preview(target);
  await assert.rejects(authority.activate(c.preview_id,{kind:"native_local_owner"}),/TRUST_LOCAL_OWNER_REQUIRED/);
});
test("revocation during asynchronous authorization cannot return an old grant",async()=>{
  let hold=false,release:()=>void=()=>{},entered:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const authority=new OwnerEnrollmentAuthority({tenant_id:"tenant_a",
    workspace:async(device_id,project_id)=>({identity:{device_id,project_id,approval_id:"a1",locator},can_write:true}),
    verify:async(tenant,loc)=>{if(hold){entered();await gate;}return {repository:resolveRepositoryIdentity(tenant,loc,{id:"123",full_name:"owner/repo",can_read:true}),account_id:"42",repository_owner_id:"51"};}});
  const p=await authority.preview(target),g=await authority.activate(p.preview_id,await owner.verify());
  hold=true;const pending=authority.authorize(g.enrollment_id,target);await started;
  authority.revoke(g.enrollment_id,await owner.verify());release();
  await assert.rejects(pending,/ACCESS_DENIED/);
});
test("real temporary Git workspace resolves approved origin; duplicate remote fails closed",async()=>{
  const scratch=await mkdtemp(join(tmpdir(),"memory-v3-enroll-")),prior=process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR=join(scratch,"state");
  try{
    const repo=join(scratch,"repo");await mkdir(repo);
    const git=(...args:string[])=>execFileSync("git",["-C",repo,...args],{stdio:"ignore"});
    git("init");git("remote","add","origin","https://github.com/owner/repo.git");
    const req=await requestProjectRegistration(repo),project=await approveProjectRegistration(req.request_id,"read_only");
    const w=await readApprovedWorkspace("mac",project.project_id);
    assert.deepEqual(w.identity.locator,locator);assert.equal(w.can_write,false);
    git("config","--add","remote.origin.url","https://github.com/other/repo.git");
    await assert.rejects(readApprovedWorkspace("mac",project.project_id),/ORIGIN_UNVERIFIED/);
  }finally{
    if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;
    await rm(scratch,{recursive:true,force:true});
  }
});
