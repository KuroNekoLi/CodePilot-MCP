import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { issueOwnerChallenge, acceptOwnerApproval, prepareOwnerAuthentication, ownerApprovalBytes, type DelegationPolicy } from "./delegated-owner.js";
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

// Synthetic authenticator used ONLY for isolated cryptographic tests.
// Real Owner credentials must be independently enrolled, never created here.
function delegateFixture(f:ReturnType<typeof fixture>){
  const pair=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const jwk=pair.publicKey.export({format:"jwk"});
  // Fixed COSE EC2 / ES256 public key fixture encoding.
  const cose=Buffer.concat([Buffer.from("a5010203262001215820","hex"),Buffer.from(jwk.x!,"base64url"),
    Buffer.from("225820","hex"),Buffer.from(jwk.y!,"base64url")]);
  const policy:DelegationPolicy={audience:"fixture-vps",image_digest:"sha256:"+"a".repeat(64),account_id:"42",tenant_id:"tenant",
    origin:"https://owner.example.test",rp_id:"owner.example.test",owner_user_handle:Buffer.from("fixture-owner").toString("base64url"),
    owner_credential:{id:Buffer.from("fixture-credential").toString("base64url"),publicKey:cose,counter:1},scope:[
      {repository:"owner/repo",repository_id:"123",device_id:"mac",access:"write",reviewer:true},
      {repository:"owner/repo",repository_id:"123",device_id:"win",access:"write",reviewer:true}
    ]};
  f.input.devices[1]!.access="write";f.input.devices[1]!.reviewer=true;
  return {policy,pair};
}
function fixtureAssertion(policy:DelegationPolicy,pair:ReturnType<typeof delegateFixture>["pair"],
  challenge:string,patch:{origin?:string;rp?:string;flags?:number;counter?:number;challenge?:string;crossOrigin?:boolean;handle?:string}={}){
  const client=Buffer.from(JSON.stringify({type:"webauthn.get",challenge:patch.challenge??challenge,
    origin:patch.origin??policy.origin,crossOrigin:patch.crossOrigin??false}));
  const auth=Buffer.alloc(37);createHash("sha256").update(patch.rp??policy.rp_id).digest().copy(auth);
  auth[32]=patch.flags??5;auth.writeUInt32BE(patch.counter??2,33);
  const sig=sign("sha256",Buffer.concat([auth,createHash("sha256").update(client).digest()]),pair.privateKey);
  return {id:policy.owner_credential.id,rawId:policy.owner_credential.id,type:"public-key" as const,
    clientExtensionResults:{},response:{clientDataJSON:client.toString("base64url"),
      authenticatorData:auth.toString("base64url"),signature:sig.toString("base64url"),userHandle:patch.handle??policy.owner_user_handle}};
}
test("delegated Owner WebAuthn: exact reviewed challenge initializes equal reviewer grants once",{skip:!opensslAvailable},async()=>{
  const f=fixture();try{
    const {policy,pair}=delegateFixture(f);
    const challenge=await issueOwnerChallenge(f.home,f.input,policy,f.verify,f.now);
    assert.equal(existsSync(join(f.home,"state")),false);
    assert.equal(challenge.grants.length,2);assert.ok(challenge.grants.every(g=>g.access==="write"&&g.reviewer));
    const reviewed=await prepareOwnerAuthentication(f.home,policy,f.now);
    assert.equal(reviewed.options.userVerification,"required");
    assert.equal(reviewed.options.rpId,policy.rp_id);
    assert.equal(reviewed.options.allowCredentials?.[0]?.id,policy.owner_credential.id);
    assert.equal(reviewed.options.challenge,createHash("sha256").update(ownerApprovalBytes(challenge)).digest("base64url"));
    const approval={challenge_sha256:reviewed.challenge_sha256,assertion:fixtureAssertion(policy,pair,reviewed.options.challenge)};
    const receipt=await acceptOwnerApproval(f.home,f.input,policy,f.verify,approval,f.now);
    assert.equal(receipt.status,"INITIALIZED");assert.equal(receipt.grants,2);assert.equal(receipt.service_started,false);
    const consumed=JSON.parse(readFileSync(join(f.home,"delegated-owner","consumed-"+challenge.nonce+".json"),"utf8"));
    assert.equal(consumed.new_counter,2);
    const store=new CentralMemoryStore(join(f.home,"state","memory.sqlite3"),()=>f.now);
    try{
      const config=JSON.parse(readFileSync(join(f.home,"state","server.json"),"utf8"));
      for(const binding of config.bindings){
        assert.equal(store.changes(binding.principal,binding.repository_key).high_water,0);
        assert.equal(store.candidates(binding.principal,binding.repository_key).items.length,0);
      }
    }finally{store.close();}
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,f.verify,approval,f.now),/DELEGATED_OWNER_REPLAY/);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});
test("delegated Owner WebAuthn: reject wrong origin, RP, missing UP/UV, cross-origin, counter and forged assertion",{skip:!opensslAvailable},async()=>{
  const f=fixture();try{
    const {policy,pair}=delegateFixture(f);
    const challenge=await issueOwnerChallenge(f.home,f.input,policy,f.verify,f.now);
    const reviewed=await prepareOwnerAuthentication(f.home,policy,f.now);
    const approval={challenge_sha256:reviewed.challenge_sha256,assertion:fixtureAssertion(policy,pair,reviewed.options.challenge)};
    for(const patch of [{origin:"https://other.example.test"},{rp:"other.example.test"},{flags:1},{flags:4},
      {counter:1},{crossOrigin:true},{challenge:"b".repeat(43)},{handle:"other"}]){
      const assertion=fixtureAssertion(policy,pair,reviewed.options.challenge,patch);
      await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,f.verify,{...approval,assertion},f.now),/ASSERTION_DENIED/);
    }
    const other=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,f.verify,{...approval,assertion:fixtureAssertion(policy,other,reviewed.options.challenge)},f.now),/ASSERTION_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,{...policy,audience:"other-vps"},f.verify,approval,f.now),/AUDIENCE_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,{...policy,image_digest:"sha256:"+"b".repeat(64)},f.verify,approval,f.now),/AUDIENCE_DENIED/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,f.verify,approval,challenge.expires_at),/EXPIRED/);
    const changed=structuredClone(f.input);changed.port=18444;
    await assert.rejects(acceptOwnerApproval(f.home,changed,policy,f.verify,approval,f.now),/PLAN_CHANGED/);
    const expanded=structuredClone(f.input);expanded.devices[1]!.repository="other/repo";
    await assert.rejects(acceptOwnerApproval(f.home,expanded,policy,f.verify,approval,f.now),/SCOPE_DENIED|BOOTSTRAP_INVALID/);
    await assert.rejects(acceptOwnerApproval(f.home,f.input,policy,async full_name=>({account_id:"42",repository_id:"123",full_name,admin:false}),approval,f.now),/BOOTSTRAP_INVALID/);
    assert.equal(existsSync(join(f.home,"state")),false);
    assert.equal(existsSync(join(f.home,"delegated-owner","consumed-"+challenge.nonce+".json")),false);
    const tampered={...challenge,grants:challenge.grants.map((g,i)=>i===1?{...g,reviewer:false}:g)};
    assert.notDeepEqual(ownerApprovalBytes(tampered),ownerApprovalBytes(challenge));
    await assert.rejects(issueOwnerChallenge(f.home,f.input,policy,f.verify,f.now),/EEXIST/);
  }finally{rmSync(f.home,{recursive:true,force:true});}
});
