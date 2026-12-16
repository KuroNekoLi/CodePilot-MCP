import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { connectStagingWorker,openStagingWorkerChannel } from "./staging-worker-channel.js";
import { BBC_SKILL_DIGEST, type SkillExecutionInput } from "./bbc-skill-contract.js";

const instance="p41-local-417000000001";
const workerSid="S-1-5-21-1-2-3-1100";
const transportError=/BBC_STAGING_WORKER_UNAVAILABLE/;
const fixtureCredential=()=>randomBytes(32).toString("base64url");

test("dedicated channel authenticates both peers and rejects a different Worker SID",async()=>{
  const credential=fixtureCredential();
  const owner=await openStagingWorkerChannel(instance,credential,workerSid,{host:"127.0.0.1",port:0});
  try{
    const handler=async(method:string,value:unknown)=>method==="discover"?value:true;
    await assert.rejects(connectStagingWorker(instance,fixtureCredential(),workerSid,handler,owner.address),transportError);
    await assert.rejects(connectStagingWorker(instance,credential,"S-1-5-21-1-2-3-1101",handler,owner.address),transportError);
    const worker=await connectStagingWorker(instance,credential,workerSid,handler,owner.address);
    assert.equal(owner.ready(),true);
    assert.deepEqual(await owner.call("discover",["fixture"]),["fixture"]);
    worker.close();
  }finally{await owner.close();}
});

test("only checkpoint artifacts cross the Worker channel; bytes return intact",async()=>{
  const credential=fixtureCredential(),hash="a".repeat(64);
  const owner=await openStagingWorkerChannel(instance,credential,workerSid,{host:"127.0.0.1",port:0});
  const worker=await connectStagingWorker(instance,credential,workerSid,async(method,_value,controls)=>{
    if(method==="shutdown")return true;
    await assert.rejects(controls.readArtifact("b".repeat(64)),transportError);
    return controls.readArtifact(hash);
  },owner.address);
  try{
    const source={videoId:"P417Source1"} as SkillExecutionInput["source"];
    const intent={stage:"DOWNLOAD",deadlineMs:Date.now()+5000,skillDigest:BBC_SKILL_DIGEST} as SkillExecutionInput["intent"];
    const receipt=await owner.stage("native",{intent,source,checkpoint:{hashes:{media:hash}},async readArtifact(key){
      assert.equal(key,hash);
      return Buffer.from("bounded fixture bytes");
    }});
    assert.deepEqual(receipt,Buffer.from("bounded fixture bytes"));
  }finally{await owner.close();worker.close();}
});

test("model permission is single-use and a disconnected call rejects without reconnect or re-dispatch",async()=>{
  const credential=fixtureCredential();
  const owner=await openStagingWorkerChannel(instance,credential,workerSid,{host:"127.0.0.1",port:0});
  const id="1".repeat(64);
  let calls=0,dispatch=0;
  const worker=await connectStagingWorker(instance,credential,workerSid,async(method,_value,controls)=>{
    if(method==="shutdown")return true;
    assert.equal(method,"model");
    calls++;
    await assert.rejects(controls.dispatch("2".repeat(64)),transportError);
    await controls.dispatch(id);
    await assert.rejects(controls.dispatch(id),transportError);
    worker.close();
  },owner.address);
  try{
    await assert.rejects(owner.transport.run({intentId:id,model:"offline",prompt:"fixture",tokenTarget:24000,initial:true,
      deadlineMs:Date.now()+10_000,signal:AbortSignal.timeout(10_000),beforeDispatch:()=>{dispatch++;}}),transportError);
    assert.equal(calls,1);
    assert.equal(dispatch,1);
  }finally{await owner.close();}
});
