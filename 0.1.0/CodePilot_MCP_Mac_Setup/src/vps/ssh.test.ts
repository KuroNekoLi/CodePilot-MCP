import assert from "node:assert/strict";
import test from "node:test";
import { sshExecutable, buildVpsProbeArgs, buildVpsIdentityCandidates, shouldRetryVpsIdentity, connectVps } from "./ssh.js";
import { parseCoordinatorStatus } from "./status.js";
import { resolveVpsConnectTargetAndOwnerIdentity } from "./tools.js";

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
  assert.throws(()=>parseCoordinatorStatus(JSON.stringify({...status,health:"healthy"})),/VPS_SSH_STATUS_INVALID/);
  assert.throws(()=>parseCoordinatorStatus(JSON.stringify({...status,deployment_lock:"unlocked"})),/VPS_SSH_STATUS_INVALID/);
});

test("managed identity is tried before ambient OpenSSH identities unless one is explicitly selected",()=>{
  const managed="C:\\Users\\Test User\\.ssh\\codepilot-vps\\managed";
  const explicit="C:\\Users\\Test User\\.ssh\\vps-key";
  assert.deepEqual(buildVpsIdentityCandidates(undefined,managed,true),[managed,undefined]);
  assert.deepEqual(buildVpsIdentityCandidates(undefined,managed,false),[undefined]);
  assert.deepEqual(buildVpsIdentityCandidates(explicit,managed,true),[explicit]);
});

test("identity fallback is limited to authentication failures and never overrides host-key failures",()=>{
  assert.equal(shouldRetryVpsIdentity("Permission denied (publickey)."),true);
  assert.equal(shouldRetryVpsIdentity("Connection timed out"),false);
  assert.equal(shouldRetryVpsIdentity("Host key verification failed"),false);
  assert.equal(shouldRetryVpsIdentity("REMOTE HOST IDENTIFICATION HAS CHANGED! Permission denied"),false);
});

test("an aborted VPS connection does not start a probe",{skip: !["win32","darwin"].includes(process.platform)},async()=>{
  const controller=new AbortController();
  controller.abort(new Error("test-cancelled"));
  await assert.rejects(connectVps({host:"vps.example.test"},controller.signal),/test-cancelled/);
});


test("CI image identity is optional for older status helpers and validated when present",()=>{
  const image_digest="sha256:"+"a".repeat(64),image_build_fingerprint="b".repeat(64);
  const result=parseCoordinatorStatus(JSON.stringify({...status,image_digest,image_build_fingerprint}));
  assert.equal(result.image_digest,image_digest);
  assert.equal(result.image_build_fingerprint,image_build_fingerprint);
  assert.throws(()=>parseCoordinatorStatus(JSON.stringify({...status,image_digest:"latest"})),/VPS_SSH_STATUS_INVALID/);
});

test("native probe preserves Windows identity and host argument boundaries",()=>{
  const identity="C:\\Users\\Test User\\.ssh\\vps-key";
  assert.deepEqual(buildVpsProbeArgs({host:"vps.example.test",user:"ubuntu",port:22},identity),[
    "-T","-o","ConnectTimeout=8","-o","ClearAllForwardings=yes","-o","PermitLocalCommand=no",
    "-l","ubuntu","-p","22","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes",
    "-o","UpdateHostKeys=no","-o","ControlPath=none","-i",identity,"-o","IdentitiesOnly=yes",
    "--","vps.example.test","true",
  ]);
});
test("probe without explicit identity retains strict host verification",()=>{
  const args=buildVpsProbeArgs({host:"vps.example.test"});
  assert.deepEqual(args.slice(-3),["--","vps.example.test","true"]);
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("BatchMode=yes"));
  assert.ok(args.includes("ControlPath=none"));
  assert.ok(!args.includes("-i"));
});

test("owner identity is placed after managed identity and deduplicated, unless explicit identity is set",()=>{
  const managed="C:\\Users\\Test User\\.ssh\\codepilot-vps\\managed";
  const owner="C:\\Users\\Test User\\.ssh\\owner-key";
  const explicit="C:\\Users\\Test User\\.ssh\\explicit-key";
  assert.deepEqual(buildVpsIdentityCandidates(explicit,managed,true,owner),[explicit]);
  assert.deepEqual(buildVpsIdentityCandidates(undefined,managed,false,owner),[owner,undefined]);
  assert.deepEqual(buildVpsIdentityCandidates(undefined,managed,true,owner),[managed,owner,undefined]);
  assert.deepEqual(buildVpsIdentityCandidates(undefined,managed,true,managed),[managed,undefined]);
});

test("resolveVpsConnectTargetAndOwnerIdentity reuses persisted Owner SSH only for matching targets",()=>{
  const authority={ssh_target:"ubuntu@192.0.2.10",ssh_identity:"C:\\Users\\Test User\\.ssh\\owner-key"};
  let calls=0;
  const resolver=()=>{calls+=1;return authority;};

  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"192.0.2.10",user:"ubuntu"},undefined,resolver),
    {target:{host:"192.0.2.10",user:"ubuntu"},ownerIdentity:authority.ssh_identity},
  );
  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"VPS.Example.Test",port:22},undefined,()=>({ssh_target:"ubuntu@vps.example.test",ssh_identity:authority.ssh_identity})),
    {target:{host:"VPS.Example.Test",port:22,user:"ubuntu"},ownerIdentity:authority.ssh_identity},
  );

  const callsBeforeExplicit=calls;
  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"192.0.2.10",user:"ubuntu"},"C:\\Users\\Test User\\.ssh\\explicit-key",resolver),
    {target:{host:"192.0.2.10",user:"ubuntu"}},
  );
  assert.equal(calls,callsBeforeExplicit);

  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"198.51.100.99",user:"ubuntu"},undefined,resolver),
    {target:{host:"198.51.100.99",user:"ubuntu"}},
  );
  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"192.0.2.10",user:"other"},undefined,resolver),
    {target:{host:"192.0.2.10",user:"other"}},
  );
  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"192.0.2.10",user:"ubuntu",port:2222},undefined,resolver),
    {target:{host:"192.0.2.10",user:"ubuntu",port:2222}},
  );
  assert.deepEqual(
    resolveVpsConnectTargetAndOwnerIdentity({host:"192.0.2.10",user:"ubuntu"},undefined,()=>{throw new Error("OWNER_SSH_CONFIG_REQUIRED");}),
    {target:{host:"192.0.2.10",user:"ubuntu"}},
  );
});
