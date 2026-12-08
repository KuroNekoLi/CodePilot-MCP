import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { bbcVideoId } from "./job-key.js";

type JobRow = {job_id:string;job_key:string;workflow_id:string;stage:string;status:string;attempt:number;fencing_token:number;lease_owner:string|null;lease_until_ms:number|null;checkpoint_json:string;created_at_ms:number};
const workflowId = "bbc-pipeline-v1";
const identitySql = "CASE WHEN length(job_key)=15 AND substr(job_key,1,4)='bbc-' AND substr(job_key,5) NOT GLOB '*[^A-Za-z0-9_-]*' THEN substr(job_key,5) ELSE job_key END";

function reconciliationRequired(row:JobRow):boolean {
  const cp=JSON.parse(row.checkpoint_json);
  return cp.reconciliation_required===true||cp.migration_provenance?.reconciliation_required===true;
}

/** Delete untouched duplicate jobs only; preserve the evidence-bearing keeper.
 * Deployment backup is the recovery boundary; no permanent archive is created.
 */
export function migrateBbcJobIdentity(db:Database.Database,assertDrained:()=>void,now=Date.now()) {
  return db.transaction(()=>{
    assertDrained();
    const retired=new Map<string,string>();
    const rows=db.prepare("SELECT * FROM coordinator_jobs WHERE workflow_id=?").all(workflowId) as JobRow[];
    const groups=new Map<string,JobRow[]>();
    for(const row of rows){
      const id=bbcVideoId(row.job_key);if(!id)continue;
      const group=groups.get(id)??[];group.push(row);groups.set(id,group);
    }
    const refs=db.prepare(`SELECT (
      (SELECT COUNT(*) FROM coordinator_artifact_refs WHERE job_id=@id)+
      (SELECT COUNT(*) FROM coordinator_quality_receipts WHERE job_id=@id)+
      (SELECT COUNT(*) FROM coordinator_publications WHERE job_id=@id)+
      (SELECT COUNT(*) FROM coordinator_bbc_agent_slots WHERE job_id=@id)
    ) AS n`);
    const untouched=(row:JobRow)=>row.status==="PENDING"&&row.stage==="DISCOVERY"&&row.attempt===0&&row.fencing_token===0&&row.lease_owner===null&&row.lease_until_ms===null&&(refs.get({id:row.job_id}) as {n:number}).n===0;
    const deferred=db.prepare("SELECT 1 FROM coordinator_bbc_deferred_jobs WHERE job_id=?");
    let deleted=0;
    for(const [videoId,group] of groups){
      if(group.length<2)continue;
      const progressed=group.filter(row=>!untouched(row));
      if(progressed.length>1)throw new Error("COORDINATOR_BBC_DUPLICATE_EVIDENCE_CONFLICT:"+videoId);
      const keeper=progressed[0]??group.sort((a,b)=>Number(reconciliationRequired(b))-Number(reconciliationRequired(a))||Number(Boolean(deferred.get(a.job_id)))-Number(Boolean(deferred.get(b.job_id)))||Number(b.job_key===videoId)-Number(a.job_key===videoId)||a.created_at_ms-b.created_at_ms||a.job_id.localeCompare(b.job_id))[0]!;
      for(const row of group){
        if(row.job_id===keeper.job_id)continue;
        if(!untouched(row))throw new Error("COORDINATOR_BBC_DUPLICATE_EVIDENCE_CONFLICT:"+videoId);
        retired.set(row.job_id,keeper.job_id);
        db.prepare("DELETE FROM coordinator_bbc_deferred_jobs WHERE job_id=?").run(row.job_id);
        db.prepare("DELETE FROM coordinator_jobs WHERE job_id=?").run(row.job_id);
        db.prepare("DELETE FROM coordinator_events WHERE job_id=?").run(row.job_id);
        deleted++;
      }
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS coordinator_bbc_video_identity ON coordinator_jobs(workflow_id,(${identitySql})) WHERE workflow_id='bbc-pipeline-v1'`);
    // Rewrite creation receipts before commit, without retaining a permanent alias table.
    if(retired.size){
      const receipts=db.prepare("SELECT scope,idempotency_key,response_json FROM coordinator_idempotency WHERE scope LIKE 'jobs-%'").all() as Array<{scope:string;idempotency_key:string;response_json:string}>;
      for(const r of receipts){
        const value=JSON.parse(r.response_json) as {jobs?:Array<Record<string,unknown>>;newly_created_job_keys?:string[]};
        if(!Array.isArray(value.jobs))continue;
        const keys=new Set<string>();let changed=false;
        value.jobs=value.jobs.map(job=>{
          const id=typeof job.job_id==="string"?retired.get(job.job_id):undefined;
          if(!id)return job;
          const keeper=db.prepare("SELECT * FROM coordinator_jobs WHERE job_id=?").get(id) as Record<string,unknown>|undefined;
          if(!keeper)throw new Error("COORDINATOR_BBC_KEEPER_MISSING");
          const {required_capabilities_json,checkpoint_json,...rest}=keeper;
          if(typeof job.job_key==="string")keys.add(job.job_key);
          changed=true;
          return {...rest,required_capabilities:JSON.parse(String(required_capabilities_json)),checkpoint:JSON.parse(String(checkpoint_json))};
        });
        if(changed){
          value.newly_created_job_keys=(value.newly_created_job_keys??[]).filter(key=>!keys.has(key));
          db.prepare("UPDATE coordinator_idempotency SET response_json=? WHERE scope=? AND idempotency_key=?").run(JSON.stringify(value),r.scope,r.idempotency_key);
        }
      }
      db.prepare("INSERT INTO coordinator_events(event_id,workflow_id,event_type,payload_json,occurred_at_ms) VALUES(?,?,?,?,?)").run(randomUUID(),workflowId,"BBC_DUPLICATE_JOBS_DELETED",JSON.stringify({count:deleted}),now);
    }
    return deleted;
  }).immediate();
}
