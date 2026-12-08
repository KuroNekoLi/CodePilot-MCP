import test from "node:test";
import assert from "node:assert/strict";
import {planParentExecution,planCueExecution} from "./bbc-agent-execution.js";
const pool={version:1,max_concurrent_jobs:5,active_count:0,active:[]};
const hash="a".repeat(64);
test("five parent slots are independent of host subagent capacity",()=>{
  const p=planParentExecution({pool,maintenance:false,eligibleJobs:20,availableAgentLaunches:19,controllerCanExecute:true});
  assert.deepEqual(p.parents.map(x=>x.agent_slot),[1,2,3,4,5]);
  assert.equal(p.unassigned_launch_capacity,15);
  assert.equal(p.parents.filter(x=>x.executor==="controller").length,1);
  assert.equal(p.advisory_only,true);
});
test("capacity and eligibility constrain parent launches, no lease reservation",()=>{
  assert.equal(planParentExecution({pool,maintenance:false,eligibleJobs:20,availableAgentLaunches:2,controllerCanExecute:true}).parents.length,3);
  assert.equal(planParentExecution({pool,maintenance:false,eligibleJobs:1,availableAgentLaunches:20,controllerCanExecute:false}).parents.length,1);
  const active={...pool,active_count:2,active:[{agent_slot:2,job_id:"j2",stage:"DOWNLOAD"},{agent_slot:4,job_id:"j4",stage:"TRANSCRIPTION"}]};
  assert.deepEqual(planParentExecution({pool:active,maintenance:false,eligibleJobs:10,availableAgentLaunches:3,controllerCanExecute:false}).parents.map(x=>x.agent_slot),[1,3,5]);
  assert.equal(planParentExecution({pool:active,maintenance:true,eligibleJobs:10,availableAgentLaunches:3,controllerCanExecute:false}).parents.length,0);
  assert.throws(()=>planParentExecution({pool:{...active,active_count:1},maintenance:false,eligibleJobs:10,availableAgentLaunches:3,controllerCanExecute:false}),/POOL_INVALID/);
});
test("adaptive disjoint ranges cover every cue exactly once, overlap only read context",()=>{
  for(const [duration,n,expected] of [[120000,40,0],[360000,60,2],[900000,101,3]] as const){
    const p=planCueExecution({stage:"SUBTITLE_REVIEW",durationMs:duration,cueCount:n,availableChildLaunches:3,inputSha256:hash});
    assert.equal(p.child_count,expected);
    assert.deepEqual(p.partitions.flatMap(x=>Array.from({length:x.cue_end-x.cue_start+1},(_,i)=>x.cue_start+i)),Array.from({length:n},(_,i)=>i+1));
    assert.ok(p.partitions.every(x=>x.input_sha256===hash&&x.context_before<=x.cue_start&&x.context_after>=x.cue_end));
  }
});
test("serial ASR and publication, small jobs and host capacity never overallocate",()=>{
  const base={durationMs:900000,cueCount:100,availableChildLaunches:3,inputSha256:hash};
  for(const stage of ["DOWNLOAD","TRANSCRIPTION","FIREBASE_SYNCHRONIZATION","NATIVE_VALIDATION"])assert.equal(planCueExecution({...base,stage}).child_count,0);
  assert.equal(planCueExecution({...base,stage:"SUBTITLE_REVIEW",availableChildLaunches:1}).child_count,1);
  assert.equal(planCueExecution({...base,stage:"SUBTITLE_REVIEW",cueCount:14}).child_count,0);
  assert.equal(planCueExecution({...base,stage:"SUBTITLE_REVIEW",availableChildLaunches:0}).child_count,0);
  assert.equal(planCueExecution({...base,stage:"SUBTITLE_REVIEW",durationMs:120000,materialComplexity:true}).child_count,1);
  assert.throws(()=>planCueExecution({...base,stage:"SUBTITLE_REVIEW",inputSha256:"invalid"}),/INPUT_INVALID/);
});
