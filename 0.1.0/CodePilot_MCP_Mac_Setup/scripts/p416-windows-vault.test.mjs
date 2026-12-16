import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initializePrivatePublicationStaging,openPrivatePublicationStaging } from "../dist/publisher/private-publication-staging.js";

const python=process.env.CODEPILOT_TEST_PYTHON;
const onlyWindows={skip:process.platform!=="win32"};
const payload=Buffer.from("Immutable Windows staging fixture");
const key=createHash("sha256").update(payload).digest("hex");
function withVault(body){
  const parent=mkdtempSync(join(tmpdir(),"cp416-ntfs-"));
  try{
    const root=join(parent,"vault");
    initializePrivatePublicationStaging(root,python);
    return body(parent,root,openPrivatePublicationStaging(root,1024,python));
  }finally{rmSync(parent,{recursive:true,force:true});}
}
function icacls(...args){
  const result=spawnSync(join(process.env.SystemRoot,"System32","icacls.exe"),args,{encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0,result.stderr||result.stdout);
}

test("NTFS creates a protected vault and verifies immutable readback and reopen",onlyWindows,()=>withVault((parent,root,vault)=>{
  vault.stage(key,payload);
  vault.stage(key,payload);
  assert.deepEqual(vault.read(key),payload);
  assert.deepEqual(openPrivatePublicationStaging(root,1024,python).read(key),payload);
  const file=join(root,key+".stage");
  writeFileSync(file,Buffer.alloc(payload.length));
  assert.throws(()=>vault.read(key),/EVIDENCE_INVALID/);
  assert.throws(()=>vault.stage(key,payload),/EVIDENCE_INVALID/);
}));
for(const permission of ["R","W"]){
  test("NTFS rejects an unauthorized "+permission+" grant at root and object",onlyWindows,()=>withVault((parent,root,vault)=>{
    vault.stage(key,payload);
    const file=join(root,key+".stage");
    icacls(file,"/grant","*S-1-1-0:("+permission+")");
    assert.throws(()=>vault.read(key),/ACL_INVALID/);
    assert.throws(()=>vault.stage(key,payload),/ACL_INVALID/);
    icacls(file,"/remove:g","*S-1-1-0");
    icacls(root,"/grant","*S-1-1-0:(OI)(CI)("+permission+")");
    assert.throws(()=>openPrivatePublicationStaging(root,1024,python),/ACL_INVALID/);
    assert.throws(()=>vault.read(key),/ACL_INVALID/);
  }));
}

test("NTFS rejects unprotected or inherited roots instead of silently provisioning them",onlyWindows,()=>withVault((parent)=>{
  const inherited=join(parent,"inherited");
  icacls(parent,"/grant","*S-1-1-0:(OI)(CI)(R)");
  mkdirSync(inherited);
  assert.throws(()=>initializePrivatePublicationStaging(inherited,python),/ACL_INVALID/);
}));

test("NTFS rejects junctions, ancestor reparse points and file hard links",onlyWindows,()=>withVault((parent,root,vault)=>{
  vault.stage(key,payload);
  const alias=join(parent,"reparse");
  symlinkSync(parent,alias,"junction");
  assert.throws(()=>openPrivatePublicationStaging(alias,1024,python),/PATH_INVALID/);
  assert.throws(()=>openPrivatePublicationStaging(join(alias,"vault"),1024,python),/PATH_INVALID/);
  linkSync(join(root,key+".stage"),join(parent,"other-link"));
  assert.throws(()=>vault.read(key),/PATH_INVALID/);
}));

test("NTFS detects a substituted root on an open handle identity",onlyWindows,()=>withVault((parent,root,vault)=>{
  vault.stage(key,payload);
  renameSync(root,join(parent,"replaced"));
  initializePrivatePublicationStaging(root,python);
  assert.throws(()=>vault.stage(key,payload),/PATH_INVALID/);
  assert.throws(()=>vault.read(key),/PATH_INVALID/);
  const replacement=openPrivatePublicationStaging(root,1024,python);
  assert.throws(()=>replacement.read(key),/EVIDENCE_INVALID/);
}));

test("Windows vault rejects an unverified Python helper executable",onlyWindows,()=>withVault((parent,root)=>{
  assert.throws(()=>openPrivatePublicationStaging(root,1024),/ACL_UNVERIFIED/);
  assert.throws(()=>openPrivatePublicationStaging(root,1024,"python3"),/ACL_UNVERIFIED/);
}));
