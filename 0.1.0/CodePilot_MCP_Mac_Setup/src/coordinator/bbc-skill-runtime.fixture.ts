import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BBC_COORDINATOR_WORKFLOW } from "./bbc-client.js";
import { YOUTUBE_CHANNELS } from "./bbc-retention.js";
import {
  BBC_SKILL_CAPABILITY, BBC_SKILL_CONTRACT, BBC_SKILL_DIGEST, type SkillBudget, type SkillExecutionInput, type SkillOutput,
} from "./bbc-skill-contract.js";
import { openBbcSkillRuntime, type BbcSkillConfig } from "./bbc-skill-runtime.js";
import { commandDigest, dayWindow, type Decision } from "./schedule-policy.js";
import type { SchedulerRoot } from "./scheduler-store.js";
import {
  executeSchedulerControl, hashCanonical, issueWorker, openCoordinatorDatabase, registerWorkflow,
} from "./store.js";

const approved=YOUTUBE_CHANNELS.filter(source=>source.enabled);
export const channel=approved[0]!.id, otherChannel=approved[1]!.id;
export const day="2026-12-12", time=dayWindow(day).dueMs;
export const scope={environment:"synthetic",workflowId:BBC_COORDINATOR_WORKFLOW.workflow_id,
  target:{project:"demo-bbc-elp",database:"default",bucket:"demo-bbc-elp",ownerUid:"isolated-owner"}};
const contract={repositoryRevision:"a".repeat(40),contractDigest:commandDigest("test"),schemaVersion:6,
  workerContract:"fixture-worker",publisherContract:"fixture-publisher",catalogProtocol:3 as const,qualityPolicyDigest:commandDigest("quality-v3"),
  validatorDigest:commandDigest("elp-kit-fixture"),kitDigest:BBC_SKILL_CONTRACT.kitManifestSha256};
export const root:SchedulerRoot={scope,contract,epoch:"fixture-bbc"};
export const owner=(requestId="skill-owner")=>({principal:"owner",role:"OWNER" as const,requestId,contract,grantActive:true,
  flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:false},
  resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
  materialLookup:{checked:true,existingVideoIds:[]}});
export const authority=(id?:string)=>({actor:owner(id),modelUsage:{fiveHourRemaining:90,weeklyRemaining:90},
  provider:{id:"synthetic",capability:"AUTONOMOUS_SYNTHETIC" as const}});
export const source=(index:number,sourceChannel=channel,when=time-1)=>{
  const videoId="v"+String(index).padStart(10,"0");
  return {videoId,channelId:sourceChannel,publishedAtMs:when,precision:"ACTUAL" as const,playback:"VOD" as const,
    title:"Fixture "+index,provenanceVerified:true,evidenceSha256:commandDigest([videoId,sourceChannel,when])};
};
export const get=<T>(result:Decision<T>):T=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
export const deny=<T>(result:Decision<T>,reason:string)=>assert.deepEqual(result,{ok:false,reason});
export const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const json=(value:unknown)=>Buffer.from(JSON.stringify(value));
const srt=readFileSync(new URL("../../test/fixtures/coordinator-publication/DemoBbc01AA.srt",import.meta.url));
const learning=readFileSync(new URL("../../test/fixtures/coordinator-publication/DemoBbc01AA.learning.json",import.meta.url));
const duration=120000;
const file=(type:string,bytes:Buffer,dependency:string)=>({type,bytes,dependency});
const receipt=(type:string,dependency:string,payload:Record<string,unknown>,validator="fixture-verified")=>({type,dependency,payload,validator});
export const data=(x:unknown)=>x as Record<string,unknown>;

function pcmFixture() {
  const audio=Buffer.alloc(44+8000*2*duration/1000);
  audio.write("RIFF"); audio.writeUInt32LE(audio.length-8,4); audio.write("WAVEfmt ",8);
  audio.writeUInt32LE(16,16); audio.writeUInt16LE(1,20); audio.writeUInt16LE(1,22);
  audio.writeUInt32LE(8000,24); audio.writeUInt32LE(16000,28); audio.writeUInt16LE(2,32);
  audio.writeUInt16LE(16,34); audio.write("data",36); audio.writeUInt32LE(audio.length-44,40);
  let samples=0;
  for(let offset=44;offset<audio.length;offset+=2) { audio.readInt16LE(offset);samples++; }
  assert.equal(samples/8,duration);
  return audio;
}

export function fixtureDriver(official:boolean,opts:{missingMediaReceipt?:boolean;invalidLearning?:boolean}) {
  return async ({intent,source:provenance,checkpoint,transcriptPath,learningPlan}:SkillExecutionInput):Promise<SkillOutput>=>{
    const h=data(checkpoint.hashes), media=String(h?.media);
    if(intent.stage==="DOWNLOAD"){
      const bytes=pcmFixture();
      bytes.writeUInt16LE(Number.parseInt(sha(Buffer.from(provenance.videoId)).slice(0,4),16),44);
      const mediaSha=sha(bytes);
      const pre={status:"READY",media_sha256:mediaSha,duration_ms:duration};
      const caption=official?{status:"AVAILABLE",kind:"human",source_state:"PROVIDED_EN",source_evidence:{
        metadata_field:"subtitles",video_id:provenance.videoId,channel_id:provenance.channelId,
        native_language:"en",automatic:false,translated:false,
      }}:{status:"UNAVAILABLE",source_state:"NO_OFFICIAL",kind:null};
      const preBytes=json(pre), captionBytes=json(caption);
      return {checkpoint:{quality_pipeline_version:3,hashes:{media:mediaSha},
        v3_preflight:{...pre,sha256:sha(preBytes)},v3_source_caption:{...caption,sha256:sha(captionBytes)}},
        artifacts:[file("media_audio",bytes,String(checkpoint.skill_source_sha256)),
          file("v3_publication_preflight",preBytes,mediaSha),file("v3_source_caption",captionBytes,mediaSha)],
        receipts:opts.missingMediaReceipt?[]:[receipt("media_validation",mediaSha,{full_decode:true,media_sha256:mediaSha})]};
    }
    if(intent.stage==="CLASSIFICATION")return {checkpoint:{category:"society"}};
    if(intent.stage==="TRANSCRIPTION" && transcriptPath==="PUBLISHER"){
      const plan=json({media,kind:"fixture-plan"}),review=json({media,kind:"fixture-review"}),planSha=sha(plan);
      const windows=[[0,15000],[52500,67500],[105000,duration]].map(([start,end],index)=>{
        const bytes=json({index,start_ms:start,end_ms:end});
        return {bytes,span:{index,start_ms:start,end_ms:end,sha256:sha(bytes)}};
      });
      const gate={status:"ACCEPTED",media_sha256:media,caption_sha256:data(checkpoint.v3_source_caption).sha256,
        plan_sha256:planSha,review_sha256:sha(review),duration_ms:duration,samples:windows.map(x=>x.span)};
      return {checkpoint:{v3_transcript_path:"PUBLISHER",v3_publisher_gate:gate},
        artifacts:[file("v3_publisher_plan",plan,media),file("v3_publisher_review",review,planSha),
          ...windows.map(x=>file("v3_publisher_sample",x.bytes,planSha))],
        receipts:[receipt("publisher_caption_review",media,gate,"bbc-publisher-caption-v1")]};
    }
    if(intent.stage==="TRANSCRIPTION" && transcriptPath==="ASR"){
      const window=json({start_ms:0,end_ms:duration,fixture:true});
      const asr=json({cues:["Dr. Lee will come","under fire today. We agree."],fixture:true});
      return {checkpoint:{v3_transcript_path:"ASR",v3_full_asr:{sha256:sha(asr),media_sha256:media,
        duration_ms:duration,decoded_coverage:"full",windows:[{window_index:0,start_ms:0,end_ms:duration,
          decoded_ms:duration,sha256:sha(window)}]}},artifacts:[file("asr_candidate",asr,media),file("v3_full_asr_window",window,media)],
        receipts:[receipt("asr_review",media,{ok:true,transcript_sha256:sha(asr)})]};
    }
    const subtitle=sha(srt);
    if(intent.stage==="SUBTITLE_GENERATION")return {checkpoint:{hashes:{media,subtitle}},
      artifacts:[file("bilingual_srt_candidate",srt,media)],receipts:[receipt("translation_review",subtitle,{ok:true})]};
    if(intent.stage==="SUBTITLE_REVIEW"){
      const path=checkpoint.v3_transcript_path;
      const comparison=json({path,media,subtitle}),decision=json({media,subtitle,accepted:true});
      const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:media,subtitle_sha256:subtitle,
        transcript_path:path,comparison_sha256:sha(comparison),decision_sha256:sha(decision),
        ...(path==="PUBLISHER"?{publisher_gate_sha256:hashCanonical(checkpoint.v3_publisher_gate)}:{})};
      return {checkpoint:{v3_freeze:freeze},
        artifacts:[file("bilingual_srt",srt,media),file("v3_subtitle_decision",decision,subtitle),
          file(path==="PUBLISHER"?"v3_publisher_comparison":"v3_full_comparison",comparison,hashCanonical({media,subtitle}))],
        receipts:[receipt("subtitle_review",subtitle,freeze,"bbc-quality-v3")]};
    }
    if(intent.stage==="LEARNING_CONTENT_GENERATION"){
      assert.match(learningPlan?.jobId??"",/^[a-f0-9]{64}$/);
      assert.ok(learningPlan?.requests.length);
      const bytes=opts.invalidLearning?json({invalid:"learning fixture"}):learning;
      return {checkpoint:{hashes:{media,subtitle,learning_content:sha(bytes)}},artifacts:[file("learning_content_candidate",bytes,subtitle)],
        receipts:[receipt("learning_review",sha(bytes),{kit_validation:"valid",learning_content_sha256:sha(bytes)})]};
    }
    throw Error("BBC_FIXTURE_STAGE_UNEXPECTED");
  };
}

export async function fixture(opts:{official?:boolean;target?:number;missingMediaReceipt?:boolean;invalidLearning?:boolean;enabled?:boolean;
  localCalls?:number;providerHook?:(input:SkillExecutionInput)=>Promise<void>}={}){
  const dir=mkdtempSync(join(tmpdir(),"bbc-skill-"));
  const path=join(dir,"coordinator.db"), blobs=join(dir,"blobs");
  let db=openCoordinatorDatabase(path,{...root,initialize:true}), now=time,modelCalls=0;
  const driver=fixtureDriver(opts.official===true,opts);
  const providers:SkillBudget[]=[
    {id:"local",capability:"SYNTHETIC",daily:{calls:opts.localCalls??20,tokens:500,currencyMinor:0}},
    {id:"windowed",capability:"SYNTHETIC",daily:{calls:20,tokens:500,currencyMinor:0},windows:[{id:"fixture-window",stopRemaining:10}]},
  ];
  const config:BbcSkillConfig={owner:"owner",workerRuntime:"worker-runtime",enabled:opts.enabled!==false,artifactDirectory:blobs,
    providers,adapters:providers.map(provider=>({id:provider.id,capability:"SYNTHETIC" as const,async execute(input){
      assert.equal(db.inTransaction,false);
      assert.equal(db.prepare("SELECT state FROM bbc_skill_intents WHERE intent_digest=?").pluck().get(input.intent.id),"STARTED");
      modelCalls++;
      await opts.providerHook?.(input);
      return driver(input);
    }})),nativeFixture:async input=>{assert.equal(db.inTransaction,false);return driver(input);},clock:()=>now};
  try {
    registerWorkflow(db,BBC_COORDINATOR_WORKFLOW,time);
    const workerToken=(id:string,capabilities:string[])=>issueWorker(db,{worker_id:id,device_id:id,runtime_id:"worker-runtime",
      session_id:id,instance_id:id,platform:"linux",capabilities},time).token;
    const a=workerToken("first",["bbc.pipeline",BBC_SKILL_CAPABILITY]), b=workerToken("second",["bbc.pipeline",BBC_SKILL_CAPABILITY]),
      limited=workerToken("limited",["bbc.pipeline"]);
    get(executeSchedulerControl(db,owner("create"),{type:"CREATE_SCHEDULE",policy:{scheduleId:"bbc",scope,revision:1,status:"DRAFT",
      startMinute:480,targetCount:opts.target??2,allowedChannelIds:[channel,otherChannel],physicalDayCap:5}},time));
    get(executeSchedulerControl(db,owner("activate"),{type:"CONTROL_SCHEDULE",scheduleId:"bbc",expectedRevision:1,action:"ACTIVATE"},time));
    let runtime=await openBbcSkillRuntime(db,config,true);
    return {get db(){return db;},get runtime(){return runtime;},a,b,limited,blobs,dir,path,
      time:(value:number)=>{now=value;},now:()=>now,calls:()=>modelCalls,
      arm(){get(runtime.wake.arm(authority(),"bbc",now));return get(runtime.wake.tick(authority(),now));},
      async reopen(){db.close();db=openCoordinatorDatabase(path,root);runtime=await openBbcSkillRuntime(db,config);},
      close(){if(db.open)db.close();rmSync(dir,{recursive:true,force:true});},
    };
  } catch(e) {db.close();rmSync(dir,{recursive:true,force:true});throw e;}
}
