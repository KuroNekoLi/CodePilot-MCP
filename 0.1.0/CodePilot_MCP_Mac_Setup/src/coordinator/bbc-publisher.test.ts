import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {GoogleAuth} from "google-auth-library";
import {createProductionBbcPublisher,createEmulatorBbcPublisher} from "./bbc-emulator-publisher.js";
import {type BbcPublicationIntent} from "./store.js";

const target={project:"english-learning-player-auth",bucket:"english-learning-player-auth.firebasestorage.app",uid:"fixture-owner"};
const emulatorVariables=["FIRESTORE_EMULATOR_HOST","FIREBASE_STORAGE_EMULATOR_HOST","STORAGE_EMULATOR_HOST","FIREBASE_AUTH_EMULATOR_HOST"] as const;
function withoutEmulatorEnv(run:()=>void){
  const previous=emulatorVariables.map(k=>process.env[k]);
  try {for(const k of emulatorVariables)delete process.env[k];run();}
  finally {emulatorVariables.forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i];});}
}

test("production publisher requires explicit fixed ELP target and rejects emulator configuration",()=>{
  withoutEmulatorEnv(()=>{
    assert.throws(()=>createProductionBbcPublisher({target,enabled:false}),/PRODUCTION_TARGET_INVALID/);
    assert.throws(()=>createProductionBbcPublisher({target:{...target,project:"demo-not-production"},enabled:true}),/PRODUCTION_TARGET_INVALID/);
    assert.throws(()=>createProductionBbcPublisher({target:{...target,bucket:"other.appspot.com"},enabled:true}),/PRODUCTION_TARGET_INVALID/);
    assert.throws(()=>createProductionBbcPublisher({target:{...target,uid:""},enabled:true}),/PRODUCTION_TARGET_INVALID/);
    assert.deepEqual(createProductionBbcPublisher({target,enabled:true}).target,target);
    process.env.FIRESTORE_EMULATOR_HOST="127.0.0.1:8080";
    assert.throws(()=>createProductionBbcPublisher({target,enabled:true}),/PRODUCTION_TARGET_INVALID/);
  });
  assert.throws(()=>createEmulatorBbcPublisher({target,firestore:"http://127.0.0.1:8080",storage:"http://127.0.0.1:9199"}),/EMULATOR_TARGET_REQUIRED/);
  assert.throws(()=>createEmulatorBbcPublisher({target:{project:"demo-bbc",bucket:"demo-bbc.appspot.com",uid:"test-owner"},firestore:"https://firestore.googleapis.com",storage:"http://127.0.0.1:9199"}),/EMULATOR_LOOPBACK_REQUIRED/);
});

test("production transport uses official ADC on fixed HTTPS endpoint; ADC failure sends no request",async(t)=>{
  let publisher:ReturnType<typeof createProductionBbcPublisher>|undefined;
  withoutEmulatorEnv(()=>{publisher=createProductionBbcPublisher({target,enabled:true});});
  const root=mkdtempSync(join(tmpdir(),"bbc-adc-contract-"));
  try{
    const media=join(root,"fixture.m4a"),subtitle=join(root,"fixture.srt"),learning=join(root,"fixture.json");
    execFileSync(process.env.FFMPEG_PATH??"ffmpeg",["-v","error","-f","lavfi","-i","anullsrc=r=16000:cl=mono","-t","0.2","-c:a","aac",media],{timeout:15000,stdio:"ignore"});
    writeFileSync(subtitle,"fixture");writeFileSync(learning,"{}");
    const hashes={media:"a".repeat(64),subtitle:"b".repeat(64),learning_content:"c".repeat(64)};
    const intent:BbcPublicationIntent={publication_id:"fixture",publisher_owner:"fixture",generation:1,job_id:"fixture",video_id:"fixture1234",title:"fixture",category:null,hashes,manifest_hash:"d".repeat(64),target:{...target,material_id:"bbc_fixture1234"},artifact_refs:[],non_english_cues:[]};
    const paths=new Map([[hashes.media,media],[hashes.subtitle,subtitle],[hashes.learning_content,learning]]);
    let adcFailure=true,adcCalls=0,requests=0;
    t.mock.method(GoogleAuth.prototype,"getAccessToken",async()=>{adcCalls++;if(adcFailure)throw new Error("fixture");return "fixture-access-token";});
    t.mock.method(globalThis,"fetch",async(url:unknown,init?:RequestInit)=>{
      requests++;
      assert.equal(String(url),"https://firestore.googleapis.com/v1/projects/english-learning-player-auth/databases/(default)/documents/coordinatorPublicationFences/bbc_fixture1234");
      assert.equal(new Headers(init?.headers).get("authorization"),"Bearer fixture-access-token");
      assert.equal(init?.redirect,"error");
      return new Response(null,{status:403});
    });
    await assert.rejects(publisher!.publish(intent,paths,()=>{}),/SERVER_ADC_UNAVAILABLE/);
    assert.equal(adcCalls,1);assert.equal(requests,0);
    adcFailure=false;
    await assert.rejects(publisher!.publish(intent,paths,()=>{}),/FIREBASE_HTTP_403/);
    assert.equal(adcCalls,2);assert.equal(requests,1);
  }finally{rmSync(root,{recursive:true,force:true});}
});
