import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGitHubOrigin, resolveRepositoryIdentity, bindWorkspace, assertBindingCurrent } from "./repository-identity.js";
const locator=parseGitHubOrigin("https://github.com/Owner/Repo.git");
const provider={id:"12345",full_name:"Owner/Repo",can_read:true};
const resolve=(tenant="tenant-a", id="12345")=>resolveRepositoryIdentity(tenant,locator,{...provider,id});
test("HTTPS, SSH and case variations resolve the same repository",()=>{
  for(const remote of ["https://github.com/OWNER/Repo","git@github.com:owner/repo.git","ssh://git@github.com/Owner/Repo.git"]){
    const parsed=parseGitHubOrigin(remote);
    assert.deepEqual(parsed,locator);
    assert.equal(resolveRepositoryIdentity("tenant-a",parsed,provider).repository_key,resolve().repository_key);
  }
});
test("provider ID survives rename but different repositories and tenants stay isolated",()=>{
  const renamed=resolveRepositoryIdentity("tenant-a",parseGitHubOrigin("https://github.com/Other/Renamed"),{...provider,full_name:"Other/Renamed"});
  assert.equal(renamed.repository_key,resolve().repository_key);
  assert.notEqual(resolve("tenant-a","12346").repository_key,resolve().repository_key);
  assert.notEqual(resolve("tenant-b").repository_key,resolve().repository_key);
});
test("unsupported and ambiguous origins fail closed without echoing input",()=>{
  for(const remote of ["file:///tmp/repo","https://example.com/owner/repo","https://github.com.evil.invalid/owner/repo","https://user@github.com/owner/repo","https://github.com/owner/repo?x=1","https://github.com/owner/repo/extra","git@github.com:../repo","https://github.com/owner/repo%2fother"]){
    assert.throws(()=>parseGitHubOrigin(remote),/^Error: UNSUPPORTED_REPOSITORY_LOCATOR$/);
  }
});
test("unverified provider result, no read access and unsafe IDs fail closed",()=>{
  assert.throws(()=>resolveRepositoryIdentity("tenant-a",locator,{...provider,full_name:"Other/Repo"}),/UNVERIFIED/);
  assert.throws(()=>resolveRepositoryIdentity("tenant-a",locator,{...provider,can_read:false}),/UNVERIFIED/);
  for(const id of ["0","01","abc",Number.MAX_SAFE_INTEGER+1])assert.throws(()=>resolveRepositoryIdentity("tenant-a",locator,{...provider,id}),/INVALID_PROVIDER_REPOSITORY_ID/);
});
test("device workspace grants remain independent despite shared identity",()=>{
  const mac={device_id:"mac",project_id:"p_mac",approval_id:"a_mac",locator};
  const win={device_id:"win",project_id:"p_win",approval_id:"a_win",locator};
  const a=bindWorkspace(mac,resolve()),b=bindWorkspace(win,resolve());
  assert.equal(a.repository.repository_key,b.repository.repository_key);
  assert.doesNotThrow(()=>assertBindingCurrent(a,mac,resolve()));
  assert.throws(()=>assertBindingCurrent(a,win,resolve()),/BINDING_CHANGED/);
  assert.throws(()=>bindWorkspace({...mac,locator:parseGitHubOrigin("https://github.com/other/repo")},resolve()),/BINDING_LOCATOR_MISMATCH/);
  assert.throws(()=>assertBindingCurrent(a,{...mac,approval_id:"a_new"},resolve()),/BINDING_CHANGED/);
  assert.throws(()=>assertBindingCurrent(a,mac,resolve("tenant-b")),/BINDING_CHANGED/);
  assert.throws(()=>assertBindingCurrent(a,{...mac,locator:parseGitHubOrigin("https://github.com/other/repo")},resolve()),/BINDING_CHANGED/);
});
