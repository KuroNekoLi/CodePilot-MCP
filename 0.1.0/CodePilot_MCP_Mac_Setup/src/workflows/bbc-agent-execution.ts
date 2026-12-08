import { validateAgentSlot } from "../coordinator/worker-pool.js";

export const BBC_AGENT_EXECUTION_POLICY = {
  version: 2,
  lease_protocol_version: 1,
  slot_owner: "parent",
  subagent_lease_access: "none",
  max_children_per_parent: 3,
  heartbeat_interval_seconds: 60,
  min_cues_per_partition: 15,
} as const;

type Pool = {version:number;max_concurrent_jobs:number;active_count:number;active:readonly {agent_slot:number;job_id:string;stage:string}[]};
function count(n:number,max:number){
  if(!Number.isSafeInteger(n)||n<0||n>max)throw Error("BBC_AGENT_EXECUTION_BUDGET_INVALID");
  return n;
}

// Budget is supplied by the actual host/controller; this function does not spawn or reserve agents.
export function planParentExecution(input:{pool:Pool|null;maintenance:boolean;eligibleJobs:number;availableAgentLaunches:number;controllerCanExecute:boolean}){
  const launches=count(input.availableAgentLaunches,100),eligible=count(input.eligibleJobs,Number.MAX_SAFE_INTEGER);
  const pool=input.pool;
  if(!pool||pool.version!==1||pool.max_concurrent_jobs!==5||pool.active_count!==pool.active.length||
    pool.active.length>5||new Set(pool.active.map(x=>validateAgentSlot(x.agent_slot))).size!==pool.active.length)
    throw Error("BBC_AGENT_EXECUTION_POOL_INVALID");
  const occupied=new Set(pool.active.map(x=>x.agent_slot));
  const free=[1,2,3,4,5].filter(s=>!occupied.has(s));
  const capacity=launches+(input.controllerCanExecute?1:0);
  const selected=input.maintenance?[]:free.slice(0,Math.min(eligible,capacity));
  const parents=selected.map((agent_slot,i)=>({agent_slot,role:"parent" as const,executor:input.controllerCanExecute&&i===0?"controller":"host_agent",claim_action:"claim" as const}));
  const used=parents.filter(x=>x.executor==="host_agent").length;
  return {policy:BBC_AGENT_EXECUTION_POLICY,advisory_only:true,maintenance:input.maintenance,occupied_slots:[...occupied].sort((a,b)=>a-b),free_slots:free,parents,unassigned_launch_capacity:input.maintenance?0:launches-used,
    reason:input.maintenance?"MAINTENANCE":!eligible?"NO_ELIGIBLE_JOBS":!free.length?"POOL_FULL":!capacity?"NO_HOST_CAPACITY":"PARENT_FIRST",
    next:"Refresh status before dispatch; claim atomically; each parent loops independently. Never treat the plan as a reservation."};
}

const parallelStages=new Set(["SUBTITLE_GENERATION","SUBTITLE_REVIEW","LEARNING_CONTENT_GENERATION"]);
// Cue indexes are one-based positions in the exact frozen/input artifact, inclusive.
export function planCueExecution(input:{stage:string;durationMs:number;cueCount:number;availableChildLaunches:number;materialComplexity?:boolean;inputSha256:string}){
  const duration=count(input.durationMs,21600000),n=count(input.cueCount,100000),budget=count(input.availableChildLaunches,100);
  if(duration<1||n<1||! /^[a-f0-9]{64}$/.test(input.inputSha256))throw Error("BBC_AGENT_EXECUTION_INPUT_INVALID");
  const desired=duration<=180000?0:duration<=600000?2:3;
  const adjusted=input.materialComplexity?Math.max(1,desired):desired;
  const children=parallelStages.has(input.stage)?Math.min(adjusted,budget,3,Math.max(0,Math.floor(n/15)-1)):0;
  const partitions=Array.from({length:children+1},(_,i)=>({
    role:i===0?"parent":"subagent",
    partition:i,
    cue_start:Math.floor(i*n/(children+1))+1,
    cue_end:Math.floor((i+1)*n/(children+1)),
    input_sha256:input.inputSha256,
    context_before:Math.max(1,Math.floor(i*n/(children+1))+1-2),
    context_after:Math.min(n,Math.floor((i+1)*n/(children+1))+2),
  }));
  return {policy:BBC_AGENT_EXECUTION_POLICY,advisory_only:true,stage:input.stage,child_count:children,partitions,
    handoff:"Read-only context, exclusive output cue range; return findings or draft with cue IDs and input hash. Parent validates merge, quality, artifacts and all lease operations.",
    reason:!parallelStages.has(input.stage)?"SERIAL_STAGE":!children?"PARENT_ONLY":"PARTITIONED"};
}
