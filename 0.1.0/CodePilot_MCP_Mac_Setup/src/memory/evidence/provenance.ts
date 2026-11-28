import Database from "better-sqlite3";
import {getApprovedProject} from "../../workspace/registry.js";
import {getDatabasePath} from "../tasks.js";
import {memoryRevision} from "../retrieval/revision.js";
import {memoryVisibility,visibleMemorySql} from "../retrieval/policy.js";
import {scrubMemoryText} from "../retrieval/redaction.js";
import {checkEvidence,evidenceLocator} from "./validators.js";
import {artifactIdSchema} from "./artifacts.js";
import {walkRelations} from "../relationships/traverse.js";
import type {EvidenceRow} from "./types.js";
type Row=EvidenceRow&{title:string;status:string};
export async function artifactLinks(input:{project_id:string;artifact_id?:string;memory_id?:string;fingerprint?:string;limit:number;after_id:string;include_related:boolean}){
 const {project_id,limit,after_id}=input;
 if(Boolean(input.artifact_id)===Boolean(input.memory_id)||!Number.isInteger(limit)||limit<1||limit>50||after_id.length>100||after_id.includes("\0")||input.fingerprint&&!/^[a-f0-9]{64}$/.test(input.fingerprint))throw Error("INVALID_ARTIFACT_QUERY");
 if(input.artifact_id)artifactIdSchema.parse(input.artifact_id);
 const project=await getApprovedProject(project_id),rev=memoryRevision(project.canonical_root),scope=memoryVisibility(project_id,rev,false,true);
 const db=new Database(getDatabasePath(),{readonly:true,fileMustExist:true,timeout:1000});
 try{
  if(!db.prepare("PRAGMA table_info(memory_evidence)").all().some((r:any)=>r.name==="locator_json"))return {schema_supported:false,links:[],next_after_id:null,usable_as_current_fact:false};
  const load=()=>{
   if(input.memory_id&&!db.prepare(`SELECT 1 FROM memories m WHERE m.id=@id AND ${visibleMemorySql}`).get({...scope,id:input.memory_id}))throw Error("MEMORY_NOT_FOUND");
   return db.prepare(`SELECT e.*,m.title,m.status FROM memory_evidence e JOIN memories m ON m.id=e.memory_id WHERE ${visibleMemorySql}
    AND e.verification_method='external_artifact_sha256' AND e.id>@after
    AND (@memory IS NULL OR m.id=@memory) AND (@artifact IS NULL OR CASE WHEN json_valid(e.locator_json) THEN json_extract(e.locator_json,'$.artifact_id')=@artifact ELSE 0 END)
    AND (@fingerprint IS NULL OR e.fingerprint=@fingerprint) ORDER BY e.id LIMIT @limit`).all({...scope,after:after_id,memory:input.memory_id??null,artifact:input.artifact_id??null,fingerprint:input.fingerprint??null,limit:limit+1}) as Row[];
  };
  const rows=db.transaction(load)(),links=[],signal=AbortSignal.timeout(2000);
  for(const row of rows.slice(0,limit)){
   const locator=evidenceLocator(row.locator_json);
   const checked=await checkEvidence(row,{projectId:project_id,root:project.canonical_root,independentDecisionSeen:false,now:Date.now(),signal});
   links.push({memory_id:row.memory_id,title:scrubMemoryText(row.title).slice(0,160),evidence_id:row.id,artifact_id:locator?.artifact_id??null,archive_entries:locator?.archive_entries??null,artifact_sha256:row.fingerprint,member_sha256:locator?.member_sha256??null,version:locator?.version??null,evidence_type:row.evidence_type,observed_at:row.observed_at,expires_at:row.expires_at,verification:checked.result,usable_as_current_fact:false});
  }
  const related_impact=[],warnings:string[]=[];
  if(input.include_related){
   const seeds=[...new Set(links.filter(l=>["changed","missing","expired"].includes(l.verification.result)).map(l=>l.memory_id))];
   if(seeds.length>3)warnings.push("IMPACT_SEED_LIMIT");
   for(const id of seeds.slice(0,3)){try{const g=await walkRelations(db,project,rev,{project_id,memory_id:id,depth:1,limit:10},true);related_impact.push(...g.suggestions);if(g.truncated)warnings.push("IMPACT_GRAPH_TRUNCATED");}catch{warnings.push("IMPACT_GRAPH_UNAVAILABLE");}}
  }
  const current=await getApprovedProject(project_id);
  if(current.approval_id!==project.approval_id||current.canonical_root!==project.canonical_root||JSON.stringify(memoryRevision(current.canonical_root))!==JSON.stringify(rev)||JSON.stringify(db.transaction(load)())!==JSON.stringify(rows))throw Error("ARTIFACT_SNAPSHOT_CHANGED");
  return {schema_supported:true,links,next_after_id:rows.length>limit?links.at(-1)?.evidence_id:null,related_impact,warnings,verification_budget_exceeded:signal.aborted,automatic_mutation:false,usable_as_current_fact:false};
 }finally{db.close();}
}
