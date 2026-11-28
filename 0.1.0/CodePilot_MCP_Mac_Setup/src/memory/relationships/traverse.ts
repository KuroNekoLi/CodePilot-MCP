import type Database from "better-sqlite3";
import { getApprovedProject, type ApprovedProject } from "../../workspace/registry.js";
import { readEvidenceRows, verifyMemoryEvidence } from "../evidence/freshness.js";
import { memoryRevision } from "../retrieval/revision.js";
import { memoryVisibility, visibleMemorySql, staleReason, type MemoryRow, type Revision } from "../retrieval/policy.js";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { openDatabase } from "../tasks.js";
import { searchLexical } from "../retrieval/search.js";
import { lexicalIndexStatus } from "../retrieval/lexical-index.js";
import { identifiers } from "../retrieval/normalize.js";
import { assertRelationsEnabled, evidenceDigest, relationTypes, visibleNode, type RelationRow, type RelationType } from "./store.js";

export type GraphOptions={project_id:string;memory_id:string;types?:RelationType[];direction?:"incoming"|"outgoing"|"both";depth?:number;limit?:number;include_historical?:boolean};
const statusSql="((@historical=1 AND r.status IN ('approved','stale','superseded')) OR r.status='approved')";
const alias=(name:string)=>visibleMemorySql.replaceAll("m.",name+".");
type Walk={row:MemoryRow;depth:number;path:string[]};
function queryEdges(db:Database.Database,scope:ReturnType<typeof memoryVisibility>,id:string,types:RelationType[],direction:string,limit:number,impact:boolean){
  const select=`SELECT r.* FROM memory_relations r JOIN memories a ON a.id=r.from_memory_id AND a.project_id=r.project_id
    JOIN memories b ON b.id=r.to_memory_id AND b.project_id=r.project_id
    WHERE r.project_id=@projectId AND ${statusSql} AND ${alias("a")} AND ${alias("b")}
      AND r.relation_type IN (SELECT value FROM json_each(@types)) AND (`;
  const out=impact?"r.from_memory_id=@id AND r.relation_type='affects'":
    direction==="incoming"?"r.from_memory_id=@id AND r.relation_type IN ('contradicts','related_to')":"r.from_memory_id=@id";
  const incoming=impact?"r.to_memory_id=@id AND r.relation_type IN ('depends_on','derived_from')":
    direction==="outgoing"?"r.to_memory_id=@id AND r.relation_type IN ('contradicts','related_to')":"r.to_memory_id=@id";
  // Two indexable branches, bounded before union; both endpoint visibility checks apply before LIMIT.
  const sql=`SELECT * FROM (${select}${out}) ORDER BY r.id LIMIT @limit)
    UNION SELECT * FROM (${select}${incoming}) ORDER BY r.id LIMIT @limit) ORDER BY id LIMIT @limit`;
  return db.prepare(sql).all({...scope,id,types:JSON.stringify(types),limit}) as RelationRow[];
}
export async function walkRelations(db:Database.Database,project:ApprovedProject,revision:Revision,opts:GraphOptions,impact=false){
  assertRelationsEnabled();
  const depth=opts.depth??1,limit=opts.limit??20,types=impact?["depends_on","derived_from","affects"] as RelationType[]:opts.types??[...relationTypes],direction=opts.direction??"both";
  if(opts.project_id!==project.project_id||!Number.isInteger(depth)||depth<1||depth>3||!Number.isInteger(limit)||limit<1||limit>100||
      !types.length||types.length>7||types.some(t=>!relationTypes.includes(t))||!["incoming","outgoing","both"].includes(direction))throw Error("INVALID_MEMORY_RELATION_QUERY");
  const historical=opts.include_historical===true;
  const scope=memoryVisibility(project.project_id,revision,historical,true);
  const start=performance.now();
  const snapshot=db.transaction(()=>{
    const root=visibleNode(db,scope,opts.memory_id);
    if(!root)throw Error("MEMORY_RELATION_NOT_FOUND");
    const nodes=new Map<string,Walk>([[root.id,{row:root,depth:0,path:[]}]]);
    const edges=new Map<string,RelationRow>(),queue=[root.id];
    let truncated=false;
    for(let i=0;i<queue.length;i++){
      const id=queue[i]!,node=nodes.get(id)!;
      if(node.depth>=depth)continue;
      if(performance.now()-start>100){truncated=true;break;}
      const rows=queryEdges(db,scope,id,types,direction,limit+1,impact);
      if(rows.length>limit)truncated=true;
      for(const r of rows.slice(0,limit)){
        if(edges.has(r.id))continue;
        const next=r.from_memory_id===id?r.to_memory_id:r.from_memory_id;
        if(edges.size>=limit||(!nodes.has(next)&&nodes.size>=limit+1)){truncated=true;break;}
        const neighbor=visibleNode(db,scope,next);
        if(!neighbor)continue;
        edges.set(r.id,r);
        if(!nodes.has(next)){nodes.set(next,{row:neighbor,depth:node.depth+1,path:[...node.path,r.id]});queue.push(next);}
      }
    }
    const evidence=readEvidenceRows(db,project.project_id,[...nodes.keys()]);
    return {nodes,edges,evidence,truncated};
  })();
  const budget={now:Date.now(),remaining:40,signal:AbortSignal.timeout(500)};
  const fresh=new Map<string,Awaited<ReturnType<typeof verifyMemoryEvidence>>>();
  for(const [id,{row}] of snapshot.nodes){
    fresh.set(id,await verifyMemoryEvidence(db,project,row,revision,snapshot.evidence.filter(e=>e.memory_id===id),budget));
  }
  // Do not return an obsolete snapshot if a concurrent mutation changed the graph,
  // endpoints, evidence rows or project revision during asynchronous verification.
  const current=await getApprovedProject(project.project_id),rev=memoryRevision(current.canonical_root);
  if(current.approval_id!==project.approval_id||rev.branch!==revision.branch||rev.head!==revision.head)throw Error("MEMORY_RELATION_SNAPSHOT_CHANGED");
  db.transaction(()=>{
    for(const [id,{row}] of snapshot.nodes)if(evidenceDigest(visibleNode(db,scope,id))!==evidenceDigest(row))throw Error("MEMORY_RELATION_SNAPSHOT_CHANGED");
    for(const r of snapshot.edges.values())if(evidenceDigest(db.prepare("SELECT * FROM memory_relations WHERE project_id=? AND id=?").get(project.project_id,r.id))!==evidenceDigest(r))throw Error("MEMORY_RELATION_SNAPSHOT_CHANGED");
    if(evidenceDigest(readEvidenceRows(db,project.project_id,[...snapshot.nodes.keys()]))!==evidenceDigest(snapshot.evidence))throw Error("MEMORY_RELATION_SNAPSHOT_CHANGED");
  })();
  const nodes=[...snapshot.nodes.values()].map(({row,depth,path})=>({
    memory_id:row.id,title:scrubMemoryText(row.title),status:row.status,depth,path,
    verification_status:fresh.get(row.id)!.verification_status,reason:fresh.get(row.id)!.reason,
    usable_as_current_fact:!historical&&fresh.get(row.id)!.usable_as_current_fact,
    historical:!!staleReason(row,revision)&&!fresh.get(row.id)!.usable_as_current_fact
  }));
  const edges=[...snapshot.edges.values()].map(r=>{
    const refs=JSON.parse(r.evidence_json) as Array<{id:string;digest:string}>;
    const a=fresh.get(r.from_memory_id)!,b=fresh.get(r.to_memory_id)!;
    const refChanged=refs.some(ref=>{const e=snapshot.evidence.find(x=>x.id===ref.id);return !e||evidenceDigest(e)!==ref.digest;});
    const checked=refs.length>0&&refs.every(ref=>[...a.verification_evidence,...b.verification_evidence].some(e=>e.evidence_id===ref.id&&["unchanged","verified_observation"].includes(e.result)));
    const historicalEdge=r.status!=="approved"||[r.from_memory_id,r.to_memory_id].some(id=>!["approved","active"].includes(snapshot.nodes.get(id)!.row.status));
    const needsReview=refChanged||[a,b].some(f=>["needs_review","invalidated"].includes(f.verification_status));
    const verification_status=historicalEdge?"historical":needsReview?"needs_review":checked&&a.usable_as_current_fact&&b.usable_as_current_fact?"reviewed_evidence_unchanged":"unknown";
    return {relation_id:r.id,from_memory_id:r.from_memory_id,to_memory_id:r.to_memory_id,relation_type:r.relation_type,status:r.status,
      confidence:r.confidence,source_kind:r.source_kind,source_ref:scrubMemoryText(r.source_ref),evidence_ids:refs.map(ref=>ref.id),
      reviewed_at:r.reviewed_at,verification_status,usable_as_current_fact:false as const,
      historical:historicalEdge,asserted:true as const};
  });
  const rootFresh=fresh.get(opts.memory_id)!;
  const suggestions=impact&&["needs_review","invalidated"].includes(rootFresh.verification_status)
    ?nodes.filter(n=>n.depth>0).map(n=>({memory_id:n.memory_id,path:n.path,suggestion:"needs_review",reason:"UPSTREAM_EVIDENCE_CHANGED",automatic_mutation:false})):[];
  return {root_memory_id:opts.memory_id,nodes,edges,truncated:snapshot.truncated||budget.signal.aborted,
    reasons:[...(snapshot.truncated?["GRAPH_BUDGET_EXCEEDED"]:[]),...(budget.signal.aborted?["VERIFICATION_BUDGET_EXCEEDED"]:[])],
    conflicts:edges.filter(e=>e.relation_type==="contradicts").map(e=>({relation_id:e.relation_id,from_memory_id:e.from_memory_id,to_memory_id:e.to_memory_id,warning:"REVIEW_CONFLICTING_EVIDENCE"})),
    suggestions, ...(impact?{impact_root_verification:rootFresh.verification_status}:{}),codebase_adapter:"not_required"};
}
export async function memoryRelated(opts:GraphOptions,impact=false){
  assertRelationsEnabled();
  const project=await getApprovedProject(opts.project_id),db=openDatabase();
  try{return await walkRelations(db,project,memoryRevision(project.canonical_root),opts,impact);}finally{db.close();}
}
export async function suggestRelations(projectId:string,memoryId:string,limit=10){
  assertRelationsEnabled();
  if(!Number.isInteger(limit)||limit<1||limit>20)throw Error("INVALID_MEMORY_RELATION_QUERY");
  const project=await getApprovedProject(projectId),scope=memoryVisibility(projectId,memoryRevision(project.canonical_root)),db=openDatabase();
  try{
    const root=visibleNode(db,scope,memoryId);
    if(!root)throw Error("MEMORY_RELATION_NOT_FOUND");
    if(!lexicalIndexStatus(db,projectId).ready)return {suggestions:[],degraded_reason:"LEXICAL_INDEX_BUILDING"};
    const queries=[...new Set([...identifiers(root.title+" "+root.source_ref).slice(0,4),root.title])];
    const hits=new Map<string,string>();
    for(const q of queries){
      try{for(const h of searchLexical(db,scope,q,limit+1))if(h.id!==memoryId&&!hits.has(h.id))hits.set(h.id,h.match_kind);}catch{/* bounded unsupported query */}
    }
    const suggestions=[];
    for(const [id,match] of hits){
      if(suggestions.length>=limit)break;
      const a=memoryId<id?memoryId:id,b=memoryId<id?id:memoryId;
      if(db.prepare("SELECT 1 FROM memory_relations WHERE project_id=? AND from_memory_id=? AND to_memory_id=? AND relation_type='related_to' AND status IN ('candidate','approved')").get(projectId,a,b))continue;
      if(!visibleNode(db,scope,id))continue;
      suggestions.push({from_memory_id:a,to_memory_id:b,relation_type:"related_to",status:"suggestion",reason:"LEXICAL_"+match.toUpperCase(),requires_human_review:true,asserted:false});
    }
    return {suggestions,dry_run:true};
  }finally{db.close();}
}
