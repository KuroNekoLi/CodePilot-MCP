import assert from "node:assert/strict";
import test from "node:test";
import { sshExecutable } from "./ssh.js";
import { parseCoordinatorStatus } from "./status.js";

test("native OpenSSH executable is selected by platform",()=>{
  assert.equal(sshExecutable("darwin"),"/usr/bin/ssh");
  assert.equal(sshExecutable("win32",{SystemRoot:"D:\\Windows"}),"D:\\Windows\\System32\\OpenSSH\\ssh.exe");
  assert.throws(()=>sshExecutable("linux"),/VPS_SSH_PLATFORM_UNSUPPORTED/);
});

const status={image_revision:"a".repeat(40),deployment_lock:"held",deployment_target_revision:"b".repeat(40),maintenance:{enabled:true,generation:"g",running_count:2,drained:false},health:"ok",readiness:"ready"};
test("status parser returns only whitelisted fields",()=>{
  assert.deepEqual(parseCoordinatorStatus(JSON.stringify({...status,unrelated:"not returned"})),status);
  assert.throws(()=>parseCoordinatorStatus(JSON.stringify({...status,image_revision:"invalid"})),/VPS_SSH_STATUS_INVALID/);
  assert.throws(()=>parseCoordinatorStatus("not JSON"),/VPS_SSH_STATUS_INVALID/);
});
test("missing remote permissions remain unknown, not a healthy deployment",()=>{
  assert.deepEqual(parseCoordinatorStatus(JSON.stringify({image_revision:null,deployment_lock:"unknown",deployment_target_revision:null,maintenance:null,health:"unavailable",readiness:"unavailable"})).maintenance,null);
});


test("CI image identity is optional for older status helpers and validated when present",()=>{
  const image_digest="sha256:"+"a".repeat(64),image_build_fingerprint="b".repeat(64);
  const result=parseCoordinatorStatus(JSON.stringify({...status,image_digest,image_build_fingerprint}));
  assert.equal(result.image_digest,image_digest);
  assert.equal(result.image_build_fingerprint,image_build_fingerprint);
  assert.throws(()=>parseCoordinatorStatus(JSON.stringify({...status,image_digest:"latest"})),/VPS_SSH_STATUS_INVALID/);
});
