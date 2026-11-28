import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getApprovedProject, requireProjectWriteAccess } from "../../workspace/registry.js";
import { prepareApprovalRecheck, readEvidenceRows } from "../evidence/freshness.js";
import { memoryRevision } from "../retrieval/revision.js";
import { memoryVisibility, visibleMemorySql, type MemoryRow, type VisibilityParams } from "../retrieval/policy.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { openDatabase } from "../tasks.js";
export const relationTypes=["supports","contradicts","depends_on","supersedes","related_to","derived_from","affects"] as const;
export type RelationType=typeof relationTypes[number];
export type RelationRow={id:string;project_id:string;from_memory_id:string;to_memory_id:string;relation_type:RelationType;status:string;confidence:number;source_kind:string;source_ref:string;evidence_json:string;created_at:string;updated_at:string;reviewed_at:string|null;reviewed_by:string|null};
export type RelationReview="approve"|"reject"|"deprecate";
export type RelationInput={project_id:string;from_memory_id:string;to_memory_id:string;relation_type:RelationType;source_kind:"user"|"file"|"commit"|"task";source_ref:string;confidence?:number;evidence_ids?:string[]};
export function relationsEnabled(){return process.env.CODEPILOT_MEMORY_RELATIONS_V2!=="0";}
export function assertRelationsEnabled(){if(!relationsEnabled())throw Error("MEMORY_RELATIONS_DISABLED");}
export function visibleNode(db:Database.Database,scope:VisibilityParams,id:string){
  return db.prepare(`SELECT m.* FROM memories m WHERE m.id=@id AND ${visibleMemorySql}`).get({...scope,id}) as MemoryRow|undefined;
}
function endpoints(db:Database.Database,scope:VisibilityParams,from:string,to:string){
  const a=visibleNode(db,scope,from),b=visibleNode(db,scope,to);
  if(!a||!b)throw Error("MEMORY_RELATION_NOT_FOUND");
  return [a,b] as const;
}
export function evidenceDigest(value:unknown){return createHash("sha256").update(JSON.stringify(value)).digest("hex");}
export function relationSnapshot(db:Database.Database,project:string,ids:string[],refs:string[]){
  const evidence=readEvidenceRows(db,project,ids);
  return [...new Set(refs)].sort().map(id=>{
    const row=evidence.find(e=>e.id===id);
    if(!row)throw Error("MEMORY_RELATION_EVIDENCE_INVALID");
    return {id,digest:evidenceDigest(row)};
  });
}
function event(db:Database.Database,row:RelationRow,action:string,actor:string,now:string){
  db.prepare("INSERT INTO memory_relation_events(id,project_id,relation_id,action,actor,occurred_at) VALUES(?,?,?,?,?,?)").run(randomUUID(),row.project_id,row.id,action,actor,now);
}
export async function proposeRelation(input:RelationInput){
  assertRelationsEnabled();
  const p=await requireProjectWriteAccess(input.project_id),rev=memoryRevision(p.canonical_root);
  let a=input.from_memory_id,b=input.to_memory_id;
  const type=input.relation_type,confidence=input.confidence??0.5,refs=input.evidence_ids??[];
  if(!relationTypes.includes(type)||type==="supersedes"||a===b||![a,b].every(x=>x&&x.length<=100&&!x.includes("\0"))||
     !["user","file","commit","task"].includes(input.source_kind)||!input.source_ref.trim()||input.source_ref.length>1000||scrubMemoryText(input.source_ref)!==input.source_ref||
     !Number.isFinite(confidence)||confidence<0||confidence>1||refs.length>10)throw Error("INVALID_MEMORY_RELATION");
  if(["contradicts","related_to"].includes(type)&&a>b)[a,b]=[b,a];
  const db=openDatabase();
  try{return db.transaction(()=>{
    endpoints(db,memoryVisibility(p.project_id,rev),a,b);
    const existing=db.prepare("SELECT id,status FROM memory_relations WHERE project_id=? AND from_memory_id=? AND to_memory_id=? AND relation_type=? AND status IN ('candidate','approved')").get(p.project_id,a,b,type) as {id:string;status:string}|undefined;
    if(existing)throw Error("MEMORY_RELATION_DUPLICATE");
    const snapshot=relationSnapshot(db,p.project_id,[a,b],refs);
    const id="rel_"+randomUUID().replaceAll("-",""),now=new Date().toISOString();
    db.prepare("INSERT INTO memory_relations(id,project_id,from_memory_id,to_memory_id,relation_type,status,confidence,source_kind,source_ref,evidence_json,created_at,updated_at) VALUES(?,?,?,?,?,'candidate',?,?,?,?,?,?)").run(id,p.project_id,a,b,type,confidence,input.source_kind,input.source_ref.trim(),JSON.stringify(snapshot),now,now);
    const row=db.prepare("SELECT * FROM memory_relations WHERE id=?").get(id) as RelationRow;
    event(db,row,"propose","agent",now);
    return {relation_id:id,status:"candidate",from_memory_id:a,to_memory_id:b,relation_type:type};
  }).immediate();}finally{db.close();}
}
export async function relationReviewPreview(projectId:string,id:string,action:RelationReview){
  assertRelationsEnabled();
  const p=await requireProjectWriteAccess(projectId),rev=memoryRevision(p.canonical_root),db=openDatabase();
  try{
    const row=db.prepare("SELECT * FROM memory_relations WHERE project_id=? AND id=?").get(projectId,id) as RelationRow|undefined;
    if(!row||row.source_kind==="lifecycle")throw Error("MEMORY_RELATION_NOT_FOUND");
    if(action==="deprecate"?row.status!=="approved":row.status!=="candidate")throw Error("MEMORY_RELATION_TRANSITION_DENIED");
    const [a,b]=endpoints(db,memoryVisibility(projectId,rev,action!=="approve"),row.from_memory_id,row.to_memory_id);
    return {row,from_title:scrubMemoryText(a.title),to_title:scrubMemoryText(b.title),snapshot:evidenceDigest([row,a,b,readEvidenceRows(db,projectId,[a.id,b.id])])};
  }finally{db.close();}
}
export async function reviewRelation(projectId:string,id:string,action:RelationReview,actor:string,expectedSnapshot:string){
  const preview=await relationReviewPreview(projectId,id,action);
  if(preview.snapshot!==expectedSnapshot)throw Error("MEMORY_RELATION_REVIEW_CHANGED");
  const p=await requireProjectWriteAccess(projectId),rev=memoryRevision(p.canonical_root),db=openDatabase();
  try{
    const row=preview.row;
    const [a,b]=endpoints(db,memoryVisibility(projectId,rev,action!=="approve"),row.from_memory_id,row.to_memory_id);
    const guards=action==="approve"?await Promise.all([prepareApprovalRecheck(db,p,a),prepareApprovalRecheck(db,p,b)]):[];
    const current=await requireProjectWriteAccess(projectId),currentRev=memoryRevision(current.canonical_root);
    if(current.approval_id!==p.approval_id||currentRev.branch!==rev.branch||currentRev.head!==rev.head)throw Error("MEMORY_RELATION_REVIEW_CHANGED");
    return db.transaction(()=>{
      const fresh=db.prepare("SELECT * FROM memory_relations WHERE project_id=? AND id=?").get(projectId,id);
      if(evidenceDigest(fresh)!==evidenceDigest(row))throw Error("MEMORY_RELATION_REVIEW_CHANGED");
      const rows=endpoints(db,memoryVisibility(projectId,rev,action!=="approve"),row.from_memory_id,row.to_memory_id);
      if(evidenceDigest([row,...rows,readEvidenceRows(db,projectId,[a.id,b.id])])!==expectedSnapshot)throw Error("MEMORY_RELATION_REVIEW_CHANGED");
      if(action==="approve"){
        const refs=JSON.parse(row.evidence_json) as Array<{id:string;digest:string}>;
        if(JSON.stringify(relationSnapshot(db,projectId,[a.id,b.id],refs.map(r=>r.id)))!==row.evidence_json)throw Error("MEMORY_RELATION_EVIDENCE_CHANGED");
        if(Date.now()-Date.parse(row.created_at)>30*86400000)throw Error("MEMORY_RELATION_CANDIDATE_EXPIRED");
        guards.forEach(g=>g());
      }
      const status=action==="approve"?"approved":action==="reject"?"rejected":"stale",now=new Date().toISOString();
      const changed=db.prepare("UPDATE memory_relations SET status=?,updated_at=?,reviewed_at=?,reviewed_by=? WHERE project_id=? AND id=? AND status=?").run(status,now,now,actor,projectId,id,row.status);
      if(changed.changes!==1)throw Error("MEMORY_RELATION_REVIEW_CHANGED");
      event(db,row,action,actor,now);
      return {relation_id:id,status,reviewed_at:now};
    }).immediate();
  }finally{db.close();}
}
