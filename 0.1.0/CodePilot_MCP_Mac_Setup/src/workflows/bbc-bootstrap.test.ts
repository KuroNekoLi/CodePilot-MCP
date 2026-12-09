import {test} from "node:test";
import assert from "node:assert/strict";
import {enrollIfNeeded,verifyEnrollment,discoverNativeProject,nativeContract} from "./bbc-bootstrap.js";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const base="http://127.0.0.1:18092";
const fakeCredential="synthetic-test-credential-not-a-real-secret";
const id="test-worker";
const reply={worker_id:id,credential:fakeCredential};
const noCall=()=>assert.fail("unexpected side effect");
test("valid existing Worker is reused, without issuance or secret write",async()=>{
 const r=await enrollIfNeeded({base,id,existing:fakeCredential,provider:"unused",issue:noCall,save:noCall,verify:async()=>true,assertTrust:noCall});
 assert.deepEqual(r,reply);
});
test("missing delegated authorization and invalid existing credentials stop",async()=>{
 assert.deepEqual(await enrollIfNeeded({base,issue:noCall,verify:async()=>false,save:noCall,assertTrust:noCall}),{reason:"ADMIN_ENROLLMENT_PROVIDER_REQUIRED"});
 assert.deepEqual(await enrollIfNeeded({base,id,existing:fakeCredential,provider:"unused",issue:noCall,verify:async()=>false,save:noCall,assertTrust:noCall}),{reason:"EXISTING_CREDENTIAL_REQUIRES_ADMIN_REVIEW"});
});
test("formal enrollment verifies identity and scope before storing, rechecks trust",async()=>{
 const events:string[]=[];
 const r=await enrollIfNeeded({base,id,provider:"approved",issue:(p,input)=>{assert.equal(p,"approved");assert.equal(input.worker_id,id);events.push("issue");return reply;},verify:async(b,i,c,strict)=>{assert.equal(b,base);assert.equal(i,id);assert.equal(c,fakeCredential);assert.equal(strict,true);events.push("verify");return true;},save:v=>{assert.equal(v,fakeCredential);events.push("save");return true;},assertTrust:()=>events.push("trust")});
 assert.deepEqual(r,reply);
 assert.deepEqual(events,["trust","issue","verify","trust","save"]);
});
test("rejected or different Worker, denied verification, and revoked local trust cannot save",async()=>{
 const options={base,id,provider:"approved",issue:()=>reply,verify:async()=>true,save:noCall,assertTrust:()=>{}};
 assert.deepEqual(await enrollIfNeeded({...options,issue:()=>undefined}),{reason:"ADMIN_ENROLLMENT_NOT_GRANTED"});
 assert.deepEqual(await enrollIfNeeded({...options,issue:()=>({...reply,worker_id:"wrong"})}),{reason:"ADMIN_ENROLLMENT_NOT_GRANTED"});
 assert.deepEqual(await enrollIfNeeded({...options,verify:async()=>false}),{reason:"ADMIN_ENROLLMENT_NOT_VERIFIED"});
 let calls=0;
 await assert.rejects(enrollIfNeeded({...options,assertTrust:()=>{if(++calls===2)throw Error("TRUST_REVOKED");}}),/TRUST_REVOKED/);
 assert.deepEqual(await enrollIfNeeded({...options,save:()=>false}),{reason:"OS_SECRET_STORE_UNAVAILABLE_OR_ALREADY_CONFIGURED"});
});
test("verification uses real Worker endpoint, rejects extra grants for new enrollment",async()=>{
 const fetchMock=(capabilities:string[],status=200):typeof fetch=>async(url,init)=>{
   assert.equal(init?.redirect,"error");
   if(String(url).endsWith("/readyz"))return new Response(JSON.stringify({status:"ready",schema_version:4,maintenance_protocol:2}));
   assert.equal(String(url),base+"/api/v1/workers/"+id);
   assert.equal((init?.headers as Record<string,string>).authorization,"Bearer "+fakeCredential);
   return new Response(JSON.stringify({worker_id:id,capabilities}),{status});
 };
 assert.equal(await verifyEnrollment(base,id,fakeCredential,fetchMock(["bbc.pipeline"]),true),true);
 assert.equal(await verifyEnrollment(base,id,fakeCredential,fetchMock(["bbc.pipeline","other.workflow"]),true),false);
 assert.equal(await verifyEnrollment(base,id,fakeCredential,fetchMock(["other.workflow"])),false);
 assert.equal(await verifyEnrollment(base,id,fakeCredential,fetchMock(["bbc.pipeline"],401)),false);
 assert.equal(await verifyEnrollment("http://example.com",id,fakeCredential,async()=>assert.fail("unsafe request")),false);
});
test("native project detection requires real entrypoint and contract, not just a successful process",()=>{
 const home=mkdtempSync(join(tmpdir(),"bbc-bootstrap-"));
 try{
   const root=join(home,"AndroidStudioProjects","english_learning_player");
   mkdirSync(join(root,"tool","chatgpt_learning_kit"),{recursive:true});
   mkdirSync(join(root,".dart_tool"));
   writeFileSync(join(root,"pubspec.yaml"),"name: english_learning_player\n");
   assert.equal(discoverNativeProject({},home),undefined);
   writeFileSync(join(root,"tool","chatgpt_learning_kit","engine_vm.dart"),"// synthetic fixture");
   writeFileSync(join(root,".dart_tool","package_config.json"),"{}");
   assert.ok(discoverNativeProject({},home));
   const env={BBC_ELP_PROJECT_ROOT:root};
   const execute=(body:unknown)=>((_cmd:string,_args:string[],_env:NodeJS.ProcessEnv,_input?:string,_timeout?:number)=>({status:0,stdout:JSON.stringify(body)})) as unknown as NonNullable<Parameters<typeof nativeContract>[1]>;
   assert.equal(nativeContract(env,execute({ok:true})),false);
   assert.equal(nativeContract(env,execute({ok:true,result:{kitVersion:"chatgpt-learning-kit-v1",distributionVersion:"1.2",schema:{},candidateContract:{}}})),true);
 }finally{rmSync(home,{recursive:true,force:true});}
});
