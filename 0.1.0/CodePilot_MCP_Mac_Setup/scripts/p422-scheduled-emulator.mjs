import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { FirebaseOwnerClient } from "../dist/workflows/bbc-firebase-sync.js";
import { openScheduledPublication } from "../dist/publisher/scheduled-publication.js";
import { CATALOG_PROTOCOL_3_DIGEST } from "../dist/publisher/catalog-contract.js";
import { commandDigest, taipeiBusinessDate, dayWindow } from "../dist/coordinator/schedule-policy.js";
import view from "./scheduled-publication-view.cjs";

const [port,elp]=process.argv.slice(2);
assert.ok(Number(port)>=1024&&Number(port)<=65535);
const origin="http://127.0.0.1:"+port;
const require=createRequire(import.meta.url),reader=require(join(elp,"firebase-functions/scheduled-publication-reader.cjs"));
const today=taipeiBusinessDate(Date.now()), start=view.dayStart(today), dayBefore=taipeiBusinessDate(start-1);
const pass=(test,details={})=>console.log(JSON.stringify({test,...details}));
let serial=0;
function fixture(){
 const owner="p422-"+randomUUID(), project="demo-codepilot-p42",bucket=project+"-private";
 const target={project,bucket,uid:owner,firestoreBase:origin};
 const totals={get:0,commits:0,attemptedDocumentWrites:0};
 let beforeAttempt,loseResponse=false;
 const client=new FirebaseOwnerClient(target,"owner",async(input,init)=>{
  assert.equal(input.origin,origin);
  const committing=init.method==="POST";
  let createsDecision=false;
  if(committing){
   const request=JSON.parse(init.body);
   totals.commits++;totals.attemptedDocumentWrites+=request.writes.length;
   createsDecision=request.writes.some(w=>w.update?.name.includes("/scheduledPublicationDecisions/"));
   if(createsDecision&&beforeAttempt){const change=beforeAttempt;beforeAttempt=undefined;await change();}
  }else totals.get++;
  const response=await fetch(input,{...init,redirect:"error",signal:AbortSignal.timeout(8000)});
  if(createsDecision&&loseResponse){assert.ok(response.ok);loseResponse=false;throw Error("ACK_LOST");}
  return response;
 });
 const app=openScheduledPublication(client,target);
 async function stage(video="T"+String(++serial).padStart(10,"0")){
  const pub=randomUUID(), b={publicationId:pub,generation:1,videoId:video,manifestHash:"1".repeat(64),
   target:{project,bucket,ownerUid:owner,database:"(default)"},mediaHash:"2".repeat(64),subtitleHash:"3".repeat(64),
   learningHash:"4".repeat(64),catalogHash:CATALOG_PROTOCOL_3_DIGEST,qualityReceiptId:"native",qualityDigest:"6".repeat(64),
   publisherContract:"p422",catalogProtocol:3};
  const pins={binding:b,jobId:"job-"+serial,sourceEpoch:"p41-local-0123456789ab",receiptKey:"7".repeat(64)};
  const objects=["media","subtitle","reviewedLearning","canonicalLearning","manifest"].map((role,i)=>{
   const sha256=[b.mediaHash,b.subtitleHash,b.learningHash,"5".repeat(64),b.manifestHash][i];
   return {role,sha256,path:"private-candidates/sha256/"+sha256,generation:"9007199254740993",size:1};
  });
  const bindingDigest=commandDigest(pins);
  await client.commitDocuments([{path:["p42PrivateCandidates",commandDigest([b.target,pub])],previous:null,
   fields:{kind:"p42-private-v1",bindingDigest,objects,recordDigest:commandDigest([bindingDigest,objects])}}]);
  return {pins,pub,material:"bbc_"+video,bindingDigest};
 }
 async function authorize(row,fields={}){
  const end=start+86400000;
  const auth={grantRevision:1,active:true,canceled:false,manualDemand:false,run:"run",day:today,due:start,deadline:end,
   leaseOwner:"worker",fence:1,leaseUntil:end,permit:randomUUID(),publication:row.pub,permitUntil:end,
   candidateBinding:row.bindingDigest,...fields};
  await app.replaceAuthority(auth,await app.version());return auth;
 }
 const read=async path=>{
  const row=await client.readDoc(path.split("/"));
  return row?{exists:true,data:()=>row.fields,createTime:row.createTime,updateTime:row.updateTime}:{exists:false};
 };
 return {app,stage,authorize,totals,read,owner,client,stall:fn=>{beforeAttempt=fn;},lose:()=>{loseResponse=true;}};
}
const normal=fixture(), late=await normal.stage(), same=await normal.stage(late.pins.binding.videoId);
await normal.authorize(late,{due:view.dayStart(dayBefore),deadline:start,day:dayBefore});
const invalid=await (await normal.app.reserve(late.pins))();
assert.equal(invalid.status,"INVALID");
assert.equal((await normal.app.visible(late.material)).status,"INVALID");
pass("cross-day INVALID; no Pointer or Debit");
await normal.authorize(same);
const send=await normal.app.reserve(same.pins);
normal.lose();
assert.equal((await send()).status,"UNKNOWN");
const recoveryWrites=normal.totals.attemptedDocumentWrites;
const recovered=await normal.app.reconcile(same.pub);
assert.equal(recovered.status,"VALID");
assert.deepEqual(recovered.pointer,recovered.debit);
assert.deepEqual(await normal.app.reconcile(same.pub),recovered);
assert.equal(normal.totals.attemptedDocumentWrites,recoveryWrites);
pass("reuse invalid material and slot; lost ACK recovers by point read with zero writes");
const marker={scheduledDecisionId:recovered.pointer.decisionId,scheduledBinding:recovered.pointer.binding};
assert.deepEqual(await reader.scheduledPointer(normal.read,marker,normal.owner,same.material),recovered.pointer);
await assert.rejects(reader.scheduledPointer(normal.read,{...marker,scheduledBinding:"0".repeat(64)},normal.owner,same.material),/UNVERIFIED/);
await assert.rejects(reader.scheduledPointer(normal.read,marker,"another-owner",same.material),/UNVERIFIED/);
assert.equal(await reader.scheduledPointer(normal.read,{},normal.owner,same.material),null);
assert.equal((await fetch(origin+"/v1/projects/demo-codepilot-p42/databases/(default)/documents/scheduledPublicationDecisions/"+marker.scheduledDecisionId)).status,403);
pass("ELP reader uses same service metadata; wrong binding/owner and anonymous direct read rejected");
const body=(await normal.read("scheduledPublicationDecisions/"+marker.scheduledDecisionId)).data();
for(const field of ["deadline","leaseUntil","permitUntil"]){
 const exact=start+1000, updated={...body,[field]:exact}, lookup={id:marker.scheduledDecisionId,owner:normal.owner,material:same.material,binding:view.pin(updated)};
 const row={body:updated,createTime:new Date(exact).toISOString(),updateTime:new Date(exact).toISOString()};
 assert.equal(view.publicationView(row,lookup).status,"INVALID");
 const justBefore=new Date(exact-1).toISOString().replace("999Z","999999999Z");
 assert.equal(view.publicationView({...row,createTime:justBefore,updateTime:justBefore},lookup).status,"VALID");
}
pass("deadline, lease and permit equality reject; exact nanosecond prior passes");
const duplicate=await normal.stage(same.pins.binding.videoId);
await normal.authorize(duplicate);
await assert.rejects(normal.app.reserve(duplicate.pins),/MATERIAL_RESERVED/);
pass("stable material identity spans publication IDs");
let authorityCalls=normal.totals;
for(const [label,patch] of Object.entries({grant:{grantRevision:2,active:false},cancel:{canceled:true},lease:{fence:2},
 permit:{permit:randomUUID()},manual:{manualDemand:true}})){
 const f=fixture(), row=await f.stage(), auth=await f.authorize(row), commit=await f.app.reserve(row.pins);
 f.stall(async()=>f.app.replaceAuthority({...auth,...patch},await f.app.version()));
 assert.equal((await commit()).status,"UNKNOWN");
 assert.equal((await f.app.reconcile(row.pub)).status,"UNKNOWN");
 await assert.rejects(commit(),/PERMIT_CONSUMED/);
 pass(label+" authority CAS wins before decision; no replay dispatch");
}
const carry=fixture(), hold=await carry.stage();
await carry.authorize(hold,{due:view.dayStart(dayBefore),deadline:start,day:dayBefore});
await carry.app.reserve(hold.pins);
assert.equal((await carry.app.reconcile(hold.pub)).status,"UNKNOWN");
const next=await carry.stage();
await carry.authorize(next);
await assert.rejects(carry.app.reserve(next.pins),/CARRY/);
pass("404 retains cross-day hold");
const capacity=fixture();
for(let i=0;i<4;i++){
 const row=await capacity.stage();await capacity.authorize(row);
 assert.equal((await (await capacity.app.reserve(row.pins))()).status,"VALID");
}
const last=await capacity.stage();await capacity.authorize(last);
const racers=await Promise.allSettled([capacity.app.reserve(last.pins),capacity.app.reserve(last.pins)]);
assert.equal(racers.filter(x=>x.status==="fulfilled").length,1);
assert.equal((await racers.find(x=>x.status==="fulfilled").value()).status,"VALID");
const sixth=await capacity.stage();await capacity.authorize(sixth);
await assert.rejects(capacity.app.reserve(sixth.pins),/CAPACITY_RESERVED/);
pass("last slot CAS admits one reservation; sixth effect refused",{normal:authorityCalls,capacity:capacity.totals});

const manual=fixture(), manualFirst=await manual.stage();
const manualMarker=["users",manual.owner,"publicationGenerations",manualFirst.material];
await manual.authorize(manualFirst);
const dispatch=await manual.app.reserve(manualFirst.pins);
manual.stall(()=>manual.client.commitDocuments([{path:manualMarker,previous:null,fields:{
 ownerId:manual.owner,materialId:manualFirst.material,publicationId:"manual-first",generation:1,
}}]));
assert.equal((await dispatch()).status,"UNKNOWN");
assert.equal((await manual.app.reconcile(manualFirst.pub)).status,"UNKNOWN");
assert.equal((await manual.client.readDoc(manualMarker)).fields.publicationId,"manual-first");
assert.equal(await manual.client.readDoc(["users",manual.owner,"materials",manualFirst.material]),null);
pass("manual wins same-material generation CAS; no scheduled pointer or debit");

const scheduled=fixture(), scheduledFirst=await scheduled.stage();
await scheduled.authorize(scheduledFirst);
const committed=await (await scheduled.app.reserve(scheduledFirst.pins))();
assert.equal(committed.status,"VALID");
const generation=["users",scheduled.owner,"publicationGenerations",scheduledFirst.material];
const winner=await scheduled.client.readDoc(generation);
assert.equal(winner.fields.scheduledPending,true);
assert.equal(winner.fields.scheduledDecisionId,committed.pointer.decisionId);
assert.equal(await scheduled.app.expiredGeneration(winner,scheduledFirst.material),false);
await assert.rejects(scheduled.client.commitDocuments([{path:generation,previous:null,fields:{
 ownerId:scheduled.owner,materialId:scheduledFirst.material,publicationId:"manual-loser",generation:1,
}}]),/BBC_FIREBASE_HTTP_/);
assert.deepEqual(await scheduled.app.reconcile(scheduledFirst.pub),committed);
pass("scheduled wins same-material generation CAS; stale manual write is rejected");
