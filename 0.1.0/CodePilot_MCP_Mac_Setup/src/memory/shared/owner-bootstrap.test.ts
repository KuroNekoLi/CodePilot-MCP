import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { issueOwnerChallenge, acceptOwnerApproval, verifyOwnerChallengeForApproval, ownerApprovalBytes, type DelegationPolicy } from "./delegated-owner.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { planOwnerBootstrap, initializeOwnerBootstrap, type BootstrapInput, type VerifyOwner } from "./owner-bootstrap.js";
import { CentralMemoryStore } from "./central-store.js";
let opensslAvailable=true;try{execFileSync("openssl",["version"],{stdio:"ignore"});}catch{opensslAvailable=false;}
function fixture(){
  const home=realpathSync(mkdtempSync(join(tmpdir(),"memory-owner-"))),tls=join(home,"tls");
  mkdirSync(tls,{mode:0o700});
  const ssl=(...args:string[])=>execFileSync("openssl",args,{cwd:tls,stdio:"ignore",timeout:15000});
  try{
    ssl("req","-x509","-newkey","rsa:2048","-nodes","-keyout","ca.key","-out","ca.pem","-days","2","-subj","/CN=Fixture CA");
    for(const name of ["server","device-mac","device-win"]){
      ssl("req","-newkey","rsa:2048","-nodes","-keyout",name+".key","-out",name+".csr","-subj","/CN="+name);
      writeFileSync(join(tls,name+".ext"),name==="server"?"subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n":"extendedKeyUsage=clientAuth\n");
      ssl("x509","-req","-in",name+".csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out",name+".pem","-days","1","-extfile",name+".ext");
      chmodSync(join(tls,name+".pem"),0o600);chmodSync(join(tls,name+".key"),0o600);
    }
    chmodSync(join(tls,"ca.pem"),0o600);
    const now=Date.now()+2000;
    const input:BootstrapInput={tenant_id:"tenant",account_id:"42",port:18443,devices:[
      {device_id:"mac",enrollment_id:"mac_enroll",generation:1,certificate_file:"device-mac.pem",repository:"owner/repo",repository_id:"123",access:"write",reviewer:true,expires_at:now+3600000},
      {device_id:"win",enrollment_id:"win_enroll",generation:1,certificate_file:"device-win.pem",repository:"owner/repo",repository_id:"123",access:"read",reviewer:false,expires_at:now+3600000}
    ]};
    const verify:VerifyOwner=async full_name=>({account_id:"42",repository_id:"123",full_name,admin:true});
    return {home,now,input,verify};
  }catch(e){rmSync(home,{recursive:true,force:true});throw e;}
}
test("owner plan is read-only; approved initialization creates durable grants and refuses overwrite",{skip:!opensslAvailable},async()=>{
 const f=fixture();try{
  const plan=await planOwnerBootstrap(f.home,f.input,f.verify,f.now);
  assert.equal(existsSync(join(f.home,"state")),false);
  assert.equal(plan.grants.length,2);assert.equal(plan.config.host,"127.0.0.1");
  await assert.rejects(initializeOwnerBootstrap(f.home,f.input,f.verify,"0".repeat(64),f.now),/PLAN_CHANGED/);
  assert.equal(existsSync(join(f.home,"state")),false);
  const receipt=await initializeOwnerBootstrap(f.home,f.input,f.verify,plan.plan_sha256,f.now);
  assert.equal(receipt.status,"INITIALIZED");assert.equal(receipt.service_started,false);
  const config=JSON.parse(readFileSync(join(f.home,"state","server.json"),"utf8"));
  assert.deepEqual(config,plan.config);
  const store=new CentralMemoryStore(config.database,()=>f.now);
  try{for(const g of plan.grants)assert.equal(store.changes(g,g.repository.repository_key).high_water,0);}
  finally{store.close();}
  await assert.rejects(initializeOwnerBootstrap(f.home,f.input,f.verify,plan.plan_sha256,f.now),/ALREADY_INITIALIZED/);
 }finally{rmSync(f.home,{recursive:true,force:true});}
});
test("owner plan rejects changed repository authority, shared device certificate, expiry, and unapproved scope",{skip:!opensslAvailable},async()=>{
 const f=fixture();try{
  for(const patch of [{admin:false},{account_id:"43"},{repository_id:"124"}]){
    await assert.rejects(planOwnerBootstrap(f.home,f.input,async full_name=>({account_id:"42",repository_id:"123",full_name,admin:true,...patch}),f.now),/BOOTSTRAP_INVALID/);
  }
  const duplicate=structuredClone(f.input);duplicate.devices[1]!.certificate_file="device-mac.pem";
  await assert.rejects(planOwnerBootstrap(f.home,duplicate,f.verify,f.now),/BOOTSTRAP_INVALID/);
  const expired=structuredClone(f.input);expired.devices[0]!.expires_at=f.now;
  await assert.rejects(planOwnerBootstrap(f.home,expired,f.verify,f.now),/BOOTSTRAP_INVALID/);
  const elevated=structuredClone(f.input);elevated.devices[1]!.reviewer=true;
  await assert.rejects(planOwnerBootstrap(f.home,elevated,f.verify,f.now),/BOOTSTRAP_INVALID/);
  const plan=await planOwnerBootstrap(f.home,f.input,f.verify,f.now);
  const changed=structuredClone(f.input);changed.port=18444;
  await assert.rejects(initializeOwnerBootstrap(f.home,changed,f.verify,plan.plan_sha256,f.now),/PLAN_CHANGED/);
  assert.equal(existsSync(join(f.home,"state")),false);
 }finally{rmSync(f.home,{recursive:true,force:true});}
});

// Disposable test-only key: never a production Owner signing implementation.
function delegateFixture(f:ReturnType<typeof fixture>){
  const pair=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const policy:DelegationPolicy={audience:"fixture-vps",image_digest:"sha256:"+"a".repeat(64),account_id:"42",tenant_id:"tenant",
    issuer_public_key:pair.publicKey,scope:[
      {repository:"owner/repo",repository_id:"123",device_id:"mac",access:"write",reviewer:true},
      {repository:"owner/repo",repository_id:"123",device_id:"win",access:"write",reviewer:true}
    ]};
  f.input.devices[1]!.access="write";f.input.devices[1]!.reviewer=true;
  return {policy,pair};
}
test("delegated owner: explicit signed scope initializes equal reviewer grants exactly once",{skip:!opensslAvailable},async()=>{
  const f=fixture();try{
    const {policy,pair}=delegateFixture(f);
    const challenge=await issueOwnerChallenge(f.home,f.input,policy,f.now);
    assert.equal(existsSync(join(f.home,"state")),false);
    assert.equal(challenge.grants.length,2);assert.ok(challenge.grants.every(g=>g.access==="write"&&g.reviewer));
    const reviewed=await verifyOwnerChallengeForApproval(challenge,f.verify,f.now);
    const approval={challenge_sha256:reviewed.challenge_sha256,signature:sign("sha256",reviewed.bytes,pair.privateKey).toString("base64")};
    const receipt=await acceptOwnerApproval(f.home,f.input,policy,approval,f.now);
    assert.equal(receipt.status,"INITIALIZED");assert.equal(receipt.grants,2);assert.equal(receipt.service_started,false);
    assert.ok(existsSync(join(f.home,"delegated-owner","consumed-"+challenge.nonce+".json")));
    const store=new CentralMemoryStore(join(f.home,"state","memory.sqlite3"),()=>f.now);
    try{
      const plan=challenge.grants[0]!;
      const config=JSON.parse(readFileSync(join(f.home,"state","server.json"),"utf8"));
      const repo=config.bindings[0].repository_key;
      for(const binding of config.bindings){
        const principal=binding.principal;
        assert.equal(store.changes(principal,repo).high_water,0);
        assert.equal(store.candidates(principal,repo).items.length,0);
      }
      assert.equal(plan.reviewer,true);
    }finally{store.close();}
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,approval,f.now),/DELEGATED_OWNER_REPLAY/);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});
test("delegated owner: reject foreign signer, wrong target, expired approval and modified plan",{skip:!opensslAvailable},async()=>{
  const f=fixture();try{
    const {policy,pair}=delegateFixture(f);
    const challenge=await issueOwnerChallenge(f.home,f.input,policy,f.now);
    const reviewed=await verifyOwnerChallengeForApproval(challenge,f.verify,f.now);
    const approval={challenge_sha256:reviewed.challenge_sha256,signature:sign("sha256",reviewed.bytes,pair.privateKey).toString("base64")};
    const foreign=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
    const forged={...approval,signature:sign("sha256",reviewed.bytes,foreign.privateKey).toString("base64")};
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,forged,f.now),/SIGNATURE_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,{...policy,audience:"other-vps"},approval,f.now),/AUDIENCE_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,{...policy,image_digest:"sha256:"+"b".repeat(64)},approval,f.now),/AUDIENCE_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,approval,challenge.expires_at),/EXPIRED/);
    const changed=structuredClone(f.input);changed.port=18444;
    await assert.rejects(acceptOwnerApproval(f.home,changed,policy,approval,f.now),/PLAN_CHANGED/);
    const expanded=structuredClone(f.input);expanded.devices[1]!.repository="other/repo";
    await assert.rejects(acceptOwnerApproval(f.home,expanded,policy,approval,f.now),/SCOPE_DENIED/);
    assert.equal(existsSync(join(f.home,"state")),false);
    assert.equal(existsSync(join(f.home,"delegated-owner","consumed-"+challenge.nonce+".json")),false);
    // Modifying the visible grants changes the canonical signed bytes.
    const tampered={...challenge,grants:challenge.grants.map((g,i)=>i===1?{...g,reviewer:false}:g)};
    assert.notDeepEqual(ownerApprovalBytes(tampered),reviewed.bytes);
    await assert.rejects(verifyOwnerChallengeForApproval(challenge,async full_name=>({account_id:"42",repository_id:"123",full_name,admin:false}),f.now),/PROVIDER_DENIED/);
    await assert.rejects(issueOwnerChallenge(f.home,f.input,policy,f.now),/EEXIST/);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});
