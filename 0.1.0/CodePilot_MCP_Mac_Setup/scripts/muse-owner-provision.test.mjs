import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { identity, flags, enroll, readPrivate, verifyGateway } from "./muse-worker-enrollment-provider.mjs";

const synthetic = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");
const shell = fileURLToPath(new URL("./muse-owner-provision.sh", import.meta.url));
const source = readFileSync(shell, "utf8");
async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port + "/";
}
async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
async function fixture(t, mutate = x => x) {
  const admin = synthetic(), issued = synthetic();
  let count = 0;
  const server = createServer(async (req, res) => {
    if (req.url !== "/api/v1/admin/workers" || req.method !== "POST") {
      res.writeHead(404).end(); return;
    }
    if (req.headers["x-coordinator-admin-token"] !== admin) {
      res.writeHead(401).end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (JSON.stringify(body) !== JSON.stringify(identity) ||
        req.headers["idempotency-key"] !== identity.worker_id) {
      res.writeHead(409).end(); return;
    }
    res.writeHead(201, {"content-type":"application/json"});
    res.end(JSON.stringify(mutate({worker_id:identity.worker_id, token:issued,
      capabilities:identity.capabilities, created:count++ === 0})));
  });
  const base = await listen(server);
  t.after(() => close(server));
  return {base, admin, issued, count:() => count};
}
test("normal enrollment uses exact Linux identity and minimal capabilities", async t => {
  const f = await fixture(t);
  const result = await enroll(f);
  assert.equal(result.worker_id, identity.worker_id);
  assert.equal(result.created, true);
  assert.equal(result.token === f.issued, true);
  assert.deepEqual(result.capabilities, ["bbc.pipeline"]);
  assert.equal(identity.platform, "linux");
});
test("unauthorized or missing Owner grant is rejected", async t => {
  const f = await fixture(t);
  await assert.rejects(enroll({...f,admin:synthetic()}), /REJECTED/);
  await assert.rejects(enroll({...f,admin:""}), /AUTH_REQUIRED/);
  assert.equal(f.count(), 0);
});
test("identity, runtime, platform and capabilities cannot be selected by a caller", async t => {
  const f = await fixture(t);
  for (const changes of [{worker_id:"production"},{runtime_id:"other"},
    {platform:"win32"},{capabilities:["*"]},{extra:true}]) {
    await assert.rejects(enroll({...f,requested:{...identity,...changes}}), /IDENTITY_MISMATCH/);
  }
  assert.equal(f.count(), 0);
});
test("repeat provisioning uses the same idempotency key and preserves credential", async t => {
  const f = await fixture(t);
  const first = await enroll(f), second = await enroll(f);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.token === second.token, true);
});
test("unavailable Coordinator fails closed", async () => {
  const server = createServer();
  const base = await listen(server);
  await close(server);
  await assert.rejects(enroll({base,admin:synthetic()}));
});
test("invalid Coordinator responses are rejected", async t => {
  for (const patch of [{worker_id:"other"},{token:"invalid"},{capabilities:["bbc.pipeline","other"]},{created:null}]) {
    const f = await fixture(t, body => ({...body,...patch}));
    await assert.rejects(enroll(f), /RESPONSE_INVALID/);
  }
});
test("non-loopback, credentials in URLs, and Production-shaped targets are rejected before network access", async () => {
  for (const base of ["https://production.example/","http://migration-workflow-coordinator:8090/",
    "http://127.0.0.1:8090/production","http://127.0.0.1:8090/?x=1",
    "http://user@127.0.0.1:8090/"]) {
    await assert.rejects(enroll({base,admin:synthetic()}), /LOOPBACK_REQUIRED/);
  }
});
test("owner files must be private, not symlinks, and contain valid values", {skip:process.platform === "win32"}, t => {
  const root = mkdtempSync(join(tmpdir(),"muse-owner-test-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const file = join(root,"fixture"), value = synthetic();
  writeFileSync(file,value,{mode:0o600});
  assert.equal(readPrivate(file) === value,true);
  chmodSync(file,0o644);
  assert.throws(() => readPrivate(file), /PRIVATE_FILE_INVALID/);
  chmodSync(file,0o600);
  const link = join(root,"link");
  symlinkSync(file,link);
  assert.throws(() => readPrivate(link));
  writeFileSync(file,"invalid");
  assert.throws(() => readPrivate(file), /PRIVATE_VALUE_INVALID/);
});
test("all six feature flags are forced off and no Production resources are configured", () => {
  assert.equal(flags.length,6);
  for (const flag of flags) assert.ok(source.includes(flag));
  assert.ok(source.includes('flag_args+=(-e "$flag=0")'));
  assert.ok(source.includes('--network "$NET"'));
  assert.ok(source.includes('network create --internal'));
  assert.ok(source.includes('readonly ROOT=/opt/migration/apps/muse-staging'));
  assert.ok(source.includes('readonly NET=muse-staging-phase421'));
  assert.ok(source.includes('-p "127.0.0.1:$PORT:8091"'));
  assert.ok(!source.includes("COORDINATOR_FIREBASE_"));
  assert.ok(!source.includes("docker compose down"));
});
test("Muse port is 18093 and reserved Coordinator ports are not used", () => {
  const provider = readFileSync(new URL("./muse-worker-enrollment-provider.mjs", import.meta.url), "utf8");
  assert.ok(source.includes("readonly PORT=18093"));
  assert.ok(provider.includes("http://127.0.0.1:18093/"));
  for (const port of [18090, 18091, 18092]) {
    assert.ok(!source.includes(String(port)));
    assert.ok(!provider.includes(String(port)));
  }
  assert.ok(source.includes("--memory 512m"));
  assert.ok(source.includes("--memory 192m"));
});
test("Linux memory preflight distinguishes build swap headroom from runtime RAM",
  {skip:process.platform !== "linux"}, t => {
    const root = mkdtempSync(join(tmpdir(),"muse-memory-"));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const fixture = join(root,"meminfo");
    const run = (phase, available, swapFree, swapTotal=2047) => {
      writeFileSync(fixture,
        "MemTotal: "+3814*1024+" kB\nMemAvailable: "+available*1024+
        " kB\nSwapTotal: "+swapTotal*1024+" kB\nSwapFree: "+swapFree*1024+" kB\n");
      return spawnSync("bash",["-c",'source "$1"; memory_preflight "$2" "$3"',
        "test",shell,phase,fixture],{encoding:"utf8"});
    };
    // Reported VPS: pass if actual free swap meets build threshold.
    assert.equal(run("initial",998,2047).status,0);
    assert.equal(run("build",998,2047).status,0);
    assert.equal(run("build",998,1562).status,0);
    assert.match(run("build",998,1561).stderr,/MEMORY_COMBINED_INSUFFICIENT_build/);
    assert.match(run("build",767,2047).stderr,/MEMORY_PHYSICAL_INSUFFICIENT_build/);
    assert.equal(run("build",2560,0,0).status,0);
    assert.notEqual(run("build",998,0).status,0);
    assert.equal(run("runtime",998,0).status,0);
    assert.equal(run("runtime",960,0).status,0);
    assert.match(run("runtime",959,2047).stderr,/MEMORY_PHYSICAL_INSUFFICIENT_runtime/);
    assert.equal(run("gateway",448,0).status,0);
    assert.notEqual(run("gateway",447,2047).status,0);
    assert.match(run("build",998,2048).stderr,/MEMORY_INFO_INVALID/);
    writeFileSync(fixture,"MemAvailable: 1021952 kB\n");
    assert.notEqual(spawnSync("bash",["-c",'source "$1"; memory_preflight build "$2"',
      "test",shell,fixture]).status,0);
    assert.match(source,/memory_preflight build\s+docker_local build/);
    assert.match(source,/stage=coordinator[\s\S]*?memory_preflight runtime[\s\S]*?docker_local run/);
    assert.match(source,/stage=gateway[\s\S]*?memory_preflight gateway[\s\S]*?docker_local create/);
});
test("Linux shell validates syntax, rejects foreign network and stops only started staging containers",
  {skip:process.platform !== "linux"}, () => {
    const run = code => spawnSync("bash",["-c",'source "$1"; '+code,"test",shell],{encoding:"utf8"});
    assert.equal(spawnSync("bash",["-n",shell]).status,0);
    const foreign = run('docker_local(){ if [[ $* == *Internal* ]]; then echo "true $MARKER"; else echo production-coordinator; fi; }; check_network');
    assert.notEqual(foreign.status,0);
    const wrong = run('docker_local(){ echo "false $MARKER"; }; check_network');
    assert.notEqual(wrong.status,0);
    const safe = run('docker_local(){ if [[ $* == *Internal* ]]; then echo "true $MARKER"; else printf "%s\\n" "$COORD" "$GATEWAY"; fi; }; check_network');
    assert.equal(safe.status,0);
    const failure = run('docker_local(){ printf "%s\\n" "$*" >&3; }; exec 3>&1; started_gateway=1; started_coord=0; trap cleanup EXIT; exit 19');
    assert.equal(failure.status,19);
    assert.equal(failure.stdout.trim(),"rm -f muse-staging-gateway");
    assert.ok(failure.stderr.includes("MUSE_PROVISION_STOPPED"));
});
test("Linux archive verification binds exact Git revision and SHA-256",
  {skip:process.platform !== "linux"}, t => {
    const root = mkdtempSync(join(tmpdir(),"muse-owner-archive-"));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    const git = (...args) => {
      const r = spawnSync("git",["-C",root,...args],{encoding:"utf8"});
      assert.equal(r.status,0,r.stderr); return r.stdout.trim();
    };
    git("init","-q"); writeFileSync(join(root,"fixture"),"synthetic");
    git("add","fixture"); git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    const revision = git("rev-parse","HEAD"), archive=join(root,"release.tar");
    git("archive","--format=tar","-o",archive,revision);
    const hash = digest(readFileSync(archive));
    const verify = (sha,rev) => spawnSync("bash",["-c",'source "$1"; verify_archive "$2" "$3" "$4"',"test",shell,archive,sha,rev]);
    assert.equal(verify(hash,revision).status,0);
    assert.notEqual(verify("0".repeat(64),revision).status,0);
    assert.notEqual(verify(hash,"0".repeat(40)).status,0);
});
test("actual Coordinator Admin API and actual read-only Gateway MCP acceptance",
  {skip:!existsSync(new URL("../dist/coordinator/server.js",import.meta.url))}, async t => {
    const {createCoordinatorServer} = await import("../dist/coordinator/server.js");
    const {createMuseGateway} = await import("../dist/muse/gateway.js");
    const root = mkdtempSync(join(tmpdir(),"muse-owner-integration-"));
    const admin = synthetic(), key = synthetic();
    const coordinator = createCoordinatorServer({databasePath:join(root,"coordinator.sqlite3"),
      artifactDirectory:join(root,"artifacts"),adminToken:admin});
    const base = await listen(coordinator);
    let gateway;
    t.after(async () => {
      if (gateway) await close(gateway);
      await close(coordinator);
      rmSync(root,{recursive:true,force:true});
    });
    const first = await enroll({base,admin}), second = await enroll({base,admin});
    assert.equal(first.created,true);
    assert.equal(second.created,false);
    assert.equal(first.token === second.token,true);
    await assert.rejects(enroll({base,admin:synthetic()}),/REJECTED/);
    gateway = createMuseGateway({coordinatorBase:base,workerId:identity.worker_id,
      workerCredential:first.token,clientKeySha256:digest(key),allowedHost:"muse.kuronekoli.uk",
      skillRoot:fileURLToPath(new URL("../",import.meta.url))});
    const gatewayBase = await listen(gateway);
    const result = await verifyGateway({base:gatewayBase,key});
    assert.equal(result.lease_writes_enabled,false);
    assert.deepEqual(result.tools,["yt_skill_manifest","yt_task_list","yt_worker_status"]);
    await assert.rejects(verifyGateway({base:gatewayBase,key:synthetic()}), /INITIALIZE_FAILED/);
});
test("Gateway with any additional tool or invalid status is not accepted", async t => {
  const key = synthetic();
  const server = createServer(async (req,res) => {
    if (!req.headers.authorization) {res.writeHead(401).end();return;}
    const chunks=[]; for await (const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    if (body.method === "notifications/initialized") {res.writeHead(202).end();return;}
    const result = body.method === "initialize" ? {protocolVersion:"2025-11-25",capabilities:{tools:{}}} :
      {tools:["yt_skill_manifest","yt_task_list","yt_worker_status","yt_task_claim"].map(name=>({name}))};
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({jsonrpc:"2.0",id:body.id,result}));
  });
  const base=await listen(server);t.after(()=>close(server));
  await assert.rejects(verifyGateway({base,key}),/UNEXPECTED_TOOL_SURFACE/);
});
