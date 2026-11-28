import Database from "better-sqlite3";
import {getApprovedProject} from "../../workspace/registry.js";
import {getDatabasePath} from "../tasks.js";
import {memoryRevision} from "../retrieval/revision.js";
import {memoryVisibility,visibleMemorySql} from "../retrieval/policy.js";
import {scrubMemoryText} from "../retrieval/redaction.js";
export async function evidenceInventory(projectId:string,limit=20,afterId=""){
 if(!Number.isInteger(limit)||limit<1||limit>50||afterId.length>100||afterId.includes("\0"))throw Error("INVALID_EVIDENCE_INVENTORY_INPUT");
 const project=await getApprovedProject(projectId),revision=memoryRevision(project.canonical_root);
 const db=new Database(getDatabasePath(),{readonly:true,fileMustExist:true,timeout:1000});
 try{
  const columns=new Set((db.prepare("PRAGMA table_info(memory_evidence)").all() as {name:string}[]).map(x=>x.name));
  const typed=columns.has("evidence_type")?"e.evidence_type IS NOT NULL AND e.evidence_type<>''":"0";
  const external=columns.has("verification_method")?"e.verification_method='external_artifact_sha256'":"0";
  const cte=`WITH classified AS (
   SELECT m.id,m.title,count(e.id) evidence_count,
   sum(CASE WHEN ${typed} THEN 1 ELSE 0 END) typed_count,
   sum(CASE WHEN ${external} THEN 1 ELSE 0 END) external_count
   FROM memories m LEFT JOIN memory_evidence e ON e.memory_id=m.id
   WHERE ${visibleMemorySql} GROUP BY m.id
  ), inventory AS (SELECT *,CASE WHEN evidence_count=0 THEN 'missing' WHEN typed_count=0 THEN 'legacy_only' WHEN typed_count<evidence_count THEN 'mixed' ELSE 'typed_only' END AS evidence_shape FROM classified)`;
  const scope=memoryVisibility(projectId,revision,false,true);
  const result=db.transaction(()=>{
   const counts=db.prepare(cte+" SELECT evidence_shape,count(*) count,sum(external_count) external_anchors FROM inventory GROUP BY evidence_shape ORDER BY evidence_shape").all(scope);
   const rows=db.prepare(cte+" SELECT id,title,evidence_count,typed_count,evidence_shape FROM inventory WHERE evidence_shape<>'typed_only' AND id>@afterId ORDER BY id LIMIT @limit").all({...scope,afterId,limit:limit+1}) as {id:string;title:string;evidence_count:number;typed_count:number;evidence_shape:string}[];
   const page=rows.slice(0,limit).map(r=>({memory_id:r.id,title:scrubMemoryText(r.title).slice(0,160),evidence_count:r.evidence_count,typed_count:r.typed_count,evidence_shape:r.evidence_shape,usable_as_current_fact:false}));
   return {counts,review_leads:page,next_after_id:rows.length>limit?page.at(-1)?.memory_id:null,typed_schema_present:columns.has("evidence_type")};
  })();
  const confirmed=await getApprovedProject(projectId);
  if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root||JSON.stringify(memoryRevision(confirmed.canonical_root))!==JSON.stringify(revision))throw Error("MEMORY_INVENTORY_SCOPE_CHANGED");
  return {...result,scope:"visible_current_lifecycle",verification_performed:false,instruction:"Structure only, not evidence validity. Review claims individually; use memory_propose with supersedes_id only when the replacement covers the original claim, then normal review. Never promote historical observations automatically."};
 }finally{db.close();}
}
