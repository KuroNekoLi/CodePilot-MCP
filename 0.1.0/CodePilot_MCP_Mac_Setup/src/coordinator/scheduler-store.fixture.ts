import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandDigest, dayWindow, type PublicationBinding } from "./schedule-policy.js";
import type { SchedulerActor, SchedulerRoot } from "./scheduler-store.js";
import {
  BBC_WORKFLOW_ID, claimNextJob, createScheduledJob, executeSchedulerControl, hashCanonical, issueWorker,
  openCoordinatorDatabase, prepareScheduledPublication, registerWorkflow, submitQualityReceipt,
} from "./store.js";

export const date = "2026-12-11";
export const nextDate = "2026-12-12";
export const time = dayWindow(date).dueMs;
export const nextTime = dayWindow(nextDate).dueMs;
export const scope = {environment:"synthetic",workflowId:BBC_WORKFLOW_ID,target:{project:"demo-scheduler",
  database:"default",bucket:"demo-scheduler",ownerUid:"isolated-owner"}};
export const root: SchedulerRoot = {scope,epoch:"fixture",contract:{repositoryRevision:"a".repeat(40),
  contractDigest:commandDigest("schema"),schemaVersion:6,workerContract:"fixture-worker",
  publisherContract:"fixture-publisher",catalogProtocol:3,qualityPolicyDigest:commandDigest("quality"),
  validatorDigest:commandDigest("validator"),kitDigest:commandDigest("kit")}};
export const actor = (requestId: string, principal = "fixture-owner", role: SchedulerActor["role"] = "OWNER"): SchedulerActor =>
  ({principal,role,requestId,contract:root.contract,grantActive:true,
    flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:true},
    resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
    materialLookup:{checked:true,existingVideoIds:[]}});
export const create = {type:"CREATE_SCHEDULE",policy:{scheduleId:"fixture",scope,revision:1,status:"DRAFT",
  startMinute:480,targetCount:5,allowedChannelIds:["channel"],physicalDayCap:5}} as const;
export const activation = {type:"CONTROL_SCHEDULE",scheduleId:"fixture",expectedRevision:1,action:"ACTIVATE"} as const;
export const occur = (day: string) => ({type:"OCCUR",scheduleId:"fixture",businessDate:day,runId:day} as const);
export const worker = (id: string) => ({worker_id:id,device_id:id,runtime_id:id,session_id:id,instance_id:id,
  platform:"linux",capabilities:["bbc.pipeline"]});
export type Db = ReturnType<typeof openCoordinatorDatabase>;

export function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"scheduler-integration-"));
  const path = join(dir,"coordinator.db");
  const db = openCoordinatorDatabase(path,{...root,initialize:true});
  registerWorkflow(db,{workflow_id:BBC_WORKFLOW_ID,version:"1",stages:[{id:"DOWNLOAD"},{id:"FIREBASE_SYNCHRONIZATION"}]},time);
  const automatedToken = issueWorker(db,worker("automated-worker"),time).token;
  issueWorker(db,worker("manual-worker"),time);
  function close() {
    if (db.open) db.close();
    rmSync(dir,{recursive:true,force:true});
  }
  return {db,path,dir,close,automatedToken};
}

export function startRun(db: Db, day: string, now: number) {
  assert.equal(executeSchedulerControl(db,actor("occur-"+day),occur(day),now).ok,true);
  assert.equal(executeSchedulerControl(db,actor("start-"+day),{type:"TRANSITION_RUN",runId:day,next:"ACTIVE"},now).ok,true);
}

export function start(db: Db) {
  assert.equal(executeSchedulerControl(db,actor("create"),create,time).ok,true);
  assert.equal(executeSchedulerControl(db,actor("activate"),activation,time).ok,true);
  startRun(db,date,time);
}

export const video = (index: number) => "v"+String(index).padStart(10,"0");
export function scheduledJob(db: Db, index: number, day: string, now: number) {
  const id = video(index);
  const source = {videoId:id,channelId:"channel",publishedAtMs:dayWindow(day).startMs,
    precision:"ACTUAL",playback:"VOD",provenanceVerified:true} as const;
  const job = createScheduledJob(db,{runId:day,actor:actor("create-"+id),source},
    {job_key:id,title:id,stage:"FIREBASE_SYNCHRONIZATION"},now);
  assert.ok(job);
  return job;
}

export function claim(db: Db, day: string, now: number, key?: string) {
  return claimNextJob(db,"automated-worker",BBC_WORKFLOW_ID,30_000,now,key,1,undefined,undefined,
    false,undefined,false,false,false,{runId:day,actor:actor("claim-"+day)});
}

export type PrepareArguments = Parameters<typeof prepareScheduledPublication> extends [Db,...infer Args] ? Args : never;
export function prepareArguments(db: Db, id: string, key: string, day: string, fence: number, now: number): PrepareArguments {
  const lease = {worker_id:"automated-worker",fencing_token:fence};
  const manifest = commandDigest("manifest-"+key);
  const payload = {quality_review_status:"PASSED",quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true}};
  const quality = submitQualityReceipt(db,id,lease,{receipt_type:"firebase_publication_quality",receipt_sha256:hashCanonical(payload),
    dependency_hash:manifest,validator_version:"test",payload},now);
  return [id,lease,{idempotency_key:"prepare-"+key,manifest_hash:manifest,target:{project:scope.target.project,
    bucket:scope.target.bucket,uid:scope.target.ownerUid,material_id:"bbc_"+key},quality_receipt_id:quality.receipt_id},
  {runId:day,actor:actor("prepare-"+key,lease.worker_id)},
  {mediaHash:commandDigest("media"),subtitleHash:commandDigest("subtitle"),learningHash:commandDigest("learning"),
    catalogHash:commandDigest("catalog")},now];
}

export function ready(db: Db, index: number, day: string, now: number): PrepareArguments {
  const job = scheduledJob(db,index,day,now);
  const lease = claim(db,day,now,job.job_key);
  assert.ok(lease);
  return prepareArguments(db,job.job_id,job.job_key,day,lease.fencing_token,now);
}

export function reserve(db: Db, index: number, day: string, now: number): PublicationBinding {
  const result = prepareScheduledPublication(db,...ready(db,index,day,now));
  assert.equal(result.ok,true,JSON.stringify(result));
  return result.value;
}
