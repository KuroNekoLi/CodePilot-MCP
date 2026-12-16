import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandDigest, dayWindow } from "./schedule-policy.js";
import type { CoreCommand } from "./schedule-reducer.js";
import type { SchedulerActor, SchedulerRoot } from "./scheduler-store.js";
import { executeSchedulerControl, openCoordinatorDatabase } from "./store.js";

const date = "2026-12-11";
const time = dayWindow(date).dueMs;
const scope = {environment:"synthetic",workflowId:"fixture",target:{project:"demo-scheduler",
  database:"default",bucket:"demo-scheduler",ownerUid:"isolated-owner"}};
const root: SchedulerRoot = {scope,epoch:"fixture",contract:{repositoryRevision:"a".repeat(40),
  contractDigest:commandDigest("schema"),schemaVersion:6,workerContract:"fixture-worker",
  publisherContract:"fixture-publisher",catalogProtocol:3,qualityPolicyDigest:commandDigest("quality"),
  validatorDigest:commandDigest("validator"),kitDigest:commandDigest("kit")}};
const actor = (requestId: string): SchedulerActor => ({principal:"fixture-owner",role:"OWNER",requestId,contract:root.contract,
  grantActive:true,flags:{toolsVisible:true,timer:true,scheduledAdmission:true,executor:true,autopublish:false},
  resources:{manualHeadroomVerified:true,manualDemand:false,automaticSlots:1,watermarksSafe:true},
  materialLookup:{checked:true,existingVideoIds:[]}});
const create = {type:"CREATE_SCHEDULE",policy:{scheduleId:"fixture",scope,revision:1,status:"DRAFT",
  startMinute:480,targetCount:2,allowedChannelIds:["channel"],physicalDayCap:5}} as const satisfies CoreCommand;
const activation = {type:"CONTROL_SCHEDULE",scheduleId:"fixture",expectedRevision:1,action:"ACTIVATE"} as const;
const occur = {type:"OCCUR",scheduleId:"fixture",businessDate:date,runId:"fixture-run"} as const;

test("schema 6 rejects legacy roots and legacy startup rejects schema 6", () => {
  const dir = mkdtempSync(join(tmpdir(),"scheduler-root-"));
  try {
    const legacy = join(dir,"legacy.db");
    openCoordinatorDatabase(legacy).close();
    const before = readFileSync(legacy);
    assert.throws(() => openCoordinatorDatabase(legacy,{...root,initialize:true}), /SCHEMA_VERSION_MISMATCH/);
    assert.deepEqual(readFileSync(legacy),before);
    const candidate = join(dir,"candidate.db");
    openCoordinatorDatabase(candidate,{...root,initialize:true}).close();
    assert.throws(() => openCoordinatorDatabase(candidate), /COORDINATOR_DATABASE_VERSION_UNSUPPORTED/);
    assert.throws(() => openCoordinatorDatabase(candidate,{...root,epoch:"other"}), /SCHEMA_VERSION_MISMATCH/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("Coordinator writer persists occurrence authority and advances time on refusal and replay", () => {
  const dir = mkdtempSync(join(tmpdir(),"scheduler-clock-"));
  const path = join(dir,"coordinator.db");
  let db = openCoordinatorDatabase(path,{...root,initialize:true});
  try {
    const off = actor("disabled");
    const {flags: _flags,...defaults} = off;
    assert.deepEqual(executeSchedulerControl(db,defaults,create,time),{ok:false,reason:"ACTION_NOT_AUTHORIZED"});
    assert.equal(executeSchedulerControl(db,actor("create"),create,time).ok,true);
    assert.equal(executeSchedulerControl(db,actor("activate"),activation,time+1).ok,true);
    assert.equal(executeSchedulerControl(db,actor("occur"),occur,time+2).ok,true);
    assert.equal(executeSchedulerControl(db,actor("stale-cas"),activation,time+3).ok,false);
    const later = time+4;
    assert.deepEqual(executeSchedulerControl(db,actor("occur"),occur,later),{ok:true,value:"REPLAY:OCCURRENCE_CREATED"});
    assert.throws(() => db.prepare("UPDATE scheduler_occurrences SET run_id='substitution'").run(),/SCHEDULER_IMMUTABLE_ROW/);
    db.close();
    db = openCoordinatorDatabase(path,root);
    assert.deepEqual(executeSchedulerControl(db,actor("occur"),occur,later-1),{ok:false,reason:"CLOCK_REVIEW"});
    assert.deepEqual(executeSchedulerControl(db,actor("occur"),occur,later),{ok:true,value:"REPLAY:OCCURRENCE_CREATED"});
    assert.deepEqual(db.prepare("SELECT revision FROM scheduler_occurrences").get(),{revision:2});
    const rolledBack = db.transaction(() => {
      assert.equal(executeSchedulerControl(db,actor("start"),{type:"TRANSITION_RUN",runId:"fixture-run",next:"ACTIVE"},later+1).ok,true);
      throw Error("FIXTURE_ROLLBACK");
    });
    assert.throws(() => rolledBack.immediate(),/FIXTURE_ROLLBACK/);
    assert.deepEqual(db.prepare("SELECT status FROM scheduler_runs").get(),{status:"DUE"});
    assert.deepEqual(db.prepare("SELECT observed_ms FROM scheduler_metadata").get(),{observed_ms:later});
  } finally {
    if (db.open) db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
