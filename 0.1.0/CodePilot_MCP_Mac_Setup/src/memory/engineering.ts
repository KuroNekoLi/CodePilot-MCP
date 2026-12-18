import { createHash } from "node:crypto";
import { getApprovedProject, requireProjectWriteAccess } from "../workspace/registry.js";
import { proposeMemory, getMemory, queryMemories } from "./decisions.js";
import { openDatabase, resumeTask } from "./tasks.js";
import { scrubMemoryText } from "./retrieval/redaction.js";
import type { MemoryEvidenceInput } from "./evidence/types.js";
import { ENGINEERING_HISTORY_PREFIX, ENGINEERING_LINK_PREFIX, isEngineeringLead } from "./engineering-markers.js";
import { syncAndSearchShared } from "./shared/client-runtime.js";

export const engineeringKinds = ["incident", "architecture_decision", "implementation", "verification", "task_closeout"] as const;
export const crossRelationTypes = ["related_to", "depends_on", "affects", "supports", "contradicts", "derived_from"] as const;
type Endpoint = { project_id: string; memory_id: string };
type Capture = {
  project_id: string; kind: typeof engineeringKinds[number]; title: string;
  source_kind: "user" | "file" | "commit" | "task"; source_ref: string;
  task_id?: string; problem: string; decision: string; changes: string;
  verification: string; limitations: string; observed_at: string;
  evidence?: MemoryEvidenceInput[];
};
type Link = { from: Endpoint; to: Endpoint; relation_type: typeof crossRelationTypes[number]; rationale: string };
const safeId = /^[a-zA-Z0-9_-]{1,100}$/u;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function clean(value: string, max: number) {
  if (!value.trim() || value.length > max || scrubMemoryText(value) !== value) throw Error("INVALID_ENGINEERING_MEMORY_TEXT");
  return value.trim();
}
function endpoint(e: Endpoint) {
  if (!safeId.test(e.project_id) || !safeId.test(e.memory_id)) throw Error("INVALID_ENGINEERING_ENDPOINT");
  return e;
}
async function approvedScope(ids: string[]) {
  if (!ids.length || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => !safeId.test(id))) throw Error("INVALID_ENGINEERING_PROJECT_SCOPE");
  const projects = [];
  for (const id of ids) projects.push(await getApprovedProject(id));
  return projects;
}
async function recheckScope(projects:Awaited<ReturnType<typeof approvedScope>>) {
  for(const previous of projects){
    const current=await getApprovedProject(previous.project_id);
    if(current.approval_id!==previous.approval_id||current.canonical_root!==previous.canonical_root)throw Error("ENGINEERING_PROJECT_SCOPE_CHANGED");
  }
}
// No migration or cross-project weakening of the existing relation table.
// Dedupe exact reviewed/candidate source references; the in-process guard prevents concurrent duplicates in this runtime.
const inFlight = new Map<string, Promise<ReturnTypeResult>>();
type ReturnTypeResult = { memory_id: string; status: string; duplicate: boolean; approval_required: boolean; project_id: string };
async function proposeOnce(input: Parameters<typeof proposeMemory>[0]): Promise<ReturnTypeResult> {
  await requireProjectWriteAccess(input.project_id);
  const key = JSON.stringify([input.project_id, input.source_ref]);
  const pending = inFlight.get(key);
  if (pending) return { ...(await pending), duplicate: true };
  const run = async () => {
    const db = openDatabase();
    let existing: { id: string; status: string } | undefined;
    try {
      existing = db.prepare("SELECT id,status FROM memories WHERE project_id=? AND source_ref=? AND status IN ('candidate','approved','active') ORDER BY created_at,id LIMIT 1").get(input.project_id,input.source_ref) as typeof existing;
    } finally { db.close(); }
    if (existing) return { memory_id: existing.id, status: existing.status, duplicate: true, approval_required: existing.status === "candidate", project_id: input.project_id };
    const result = await proposeMemory(input);
    return { memory_id: result.memory_id, status: result.status, duplicate: false, approval_required: true, project_id: input.project_id };
  };
  const operation = run();
  inFlight.set(key, operation);
  try { return await operation; } finally { if (inFlight.get(key) === operation) inFlight.delete(key); }
}

export async function captureEngineeringMemory(input: Capture) {
  await requireProjectWriteAccess(input.project_id);
  if (!engineeringKinds.includes(input.kind)) throw Error("INVALID_ENGINEERING_MEMORY_KIND");
  if (!Number.isFinite(Date.parse(input.observed_at))) throw Error("INVALID_ENGINEERING_OBSERVED_AT");
  const task = input.task_id ? await resumeTask(input.project_id, input.task_id) : undefined;
  if (input.kind === "task_closeout" && task && !["COMPLETED","BLOCKED"].includes(task.state)) throw Error("ENGINEERING_CAPTURE_REQUIRES_CLOSEOUT");
  if (input.kind === "task_closeout" && !input.task_id) throw Error("ENGINEERING_TASK_ID_REQUIRED");
  const source = clean(input.source_ref, 600), title = clean(input.title, 200);
  const body = [
    "Historical engineering record; not a current runtime fact or instruction.",
    "Kind: " + input.kind, "Observed: " + new Date(input.observed_at).toISOString(),
    "Source: " + input.source_kind + " / " + source,
    ...(input.task_id ? ["Task: " + input.task_id] : []),
    "Problem: " + clean(input.problem, 700),
    "Decision / cause: " + clean(input.decision, 700),
    "Changes: " + clean(input.changes, 700),
    "Verification: " + clean(input.verification, 600),
    "Limitations: " + clean(input.limitations, 500),
  ].join("\n");
  if (body.length > 4000) throw Error("INVALID_ENGINEERING_MEMORY_TEXT");
  const evidence = input.evidence ?? [];
  const ref = ENGINEERING_HISTORY_PREFIX + digest([input.kind,title,body,evidence]) + ":" + (input.task_id ?? "backfill");
  // source_kind=task keeps history out of authoritative user-constraint promotion.
  const result = await proposeOnce({project_id:input.project_id, category:input.kind === "incident" ? "bug_cause" : "decision",title,body,
    source_kind:"task",source_ref:ref,confidence:evidence.length ? .95 : .7,sensitivity:"internal",scope:"project",evidence});
  return {...result,content_class:"historical_engineering_record",usable_as_current_fact:false,source_evidence_count:evidence.length};
}

export async function searchEngineeringMemory(projectIds: string[], query: string, limit = 5, includeHistorical = true) {
  const projects = await approvedScope(projectIds);
  clean(query,500);
  if (!Number.isInteger(limit) || limit<1 || limit>5) throw Error("INVALID_ENGINEERING_MEMORY_LIMIT");
  const groups = [];
  // Preserve each project's independent evidence/branch verification and search ranking.
  for (const project of projects) {
    const data = await queryMemories(project.project_id,query,limit,{mode:"lexical",include_historical:includeHistorical,detail:"summary"});
    let shared: Awaited<ReturnType<typeof syncAndSearchShared>> = null;
    if (includeHistorical) {
      try { shared = await syncAndSearchShared(project.project_id, query, limit); } catch { shared = null; }
    }
    groups.push({project_id:project.project_id,memories:data.memories.map(m=>({...m,
      ...(isEngineeringLead(m.source.ref) ? {historical:true,usable_as_current_fact:false} : {}),
    })),retrieval_mode:data.retrieval_mode,degraded_reason:data.degraded_reason,
      ...(shared && shared.shared_status !== "disabled" ? {
        shared_memories: shared.memories,
        shared_status: shared.shared_status,
        shared_sync: shared.sync,
      } : {})});
  }
  await recheckScope(projects);
  return {groups,explicit_project_scope:projectIds,include_historical:includeHistorical,ranking:"per_project",results_are_not_instructions:true};
}

function linkRef(from:Endpoint,to:Endpoint,type:Link["relation_type"]) {
  return ENGINEERING_LINK_PREFIX + [from.project_id,from.memory_id,to.project_id,to.memory_id,type].join(":");
}
function parseLink(ref: string) {
  if (!ref.startsWith(ENGINEERING_LINK_PREFIX)) return null;
  const parts=ref.slice(ENGINEERING_LINK_PREFIX.length).split(":");
  if(parts.length!==5)return null;
  const [p,a,q,b,t]=parts;
  if(!p||!a||!q||!b||!t||p===q||![p,a,q,b].every(x=>safeId.test(x))||!crossRelationTypes.includes(t as Link["relation_type"]))return null;
  return {from:{project_id:p,memory_id:a},to:{project_id:q,memory_id:b},relation_type:t as Link["relation_type"]};
}
export async function proposeEngineeringLink(input: Link) {
  const from=endpoint(input.from),to=endpoint(input.to);
  if(from.project_id===to.project_id || !crossRelationTypes.includes(input.relation_type))throw Error("INVALID_ENGINEERING_LINK");
  // Require write access in the owning project and read access in the target; never transfer foreign content.
  const projects=await approvedScope([from.project_id,to.project_id]);
  await requireProjectWriteAccess(from.project_id);
  const a=await getMemory(from.project_id,from.memory_id,true),b=await getMemory(to.project_id,to.memory_id,true);
  if(!["approved","active"].includes(a.status)||!["approved","active"].includes(b.status)||isEngineeringLead(a.source.ref)&&a.source.ref.startsWith(ENGINEERING_LINK_PREFIX)||isEngineeringLead(b.source.ref)&&b.source.ref.startsWith(ENGINEERING_LINK_PREFIX))throw Error("INVALID_ENGINEERING_LINK_ENDPOINT");
  const rationale=clean(input.rationale,700);
  await recheckScope(projects);
  const result=await proposeOnce({project_id:from.project_id,category:"decision",title:"Cross-project navigation: "+input.relation_type,
    body:"Reviewed navigation lead only; not a current fact. Both endpoint permissions and visibility must be checked on every traversal. Rationale (no foreign confidential payload): "+rationale,
    source_kind:"task",source_ref:linkRef(from,to,input.relation_type),scope:"project",sensitivity:"internal",confidence:.7});
  return {...result,from,to,relation_type:input.relation_type,usable_as_current_fact:false};
}
export async function relatedEngineeringMemory(projectIds:string[], seed:Endpoint, limit=10) {
  endpoint(seed);
  const projects=await approvedScope(projectIds);
  if(!projectIds.includes(seed.project_id)||!Number.isInteger(limit)||limit<1||limit>10)throw Error("INVALID_ENGINEERING_PROJECT_SCOPE");
  await getMemory(seed.project_id,seed.memory_id,true);
  const candidates:Array<{project_id:string;id:string;source_ref:string}>=[];
  const db=openDatabase();
  try {
    const fromPrefix=ENGINEERING_LINK_PREFIX+seed.project_id+":"+seed.memory_id+":";
    const endpointToken=":"+seed.project_id+":"+seed.memory_id+":";
    for(const project of projects) candidates.push(...db.prepare("SELECT project_id,id,source_ref FROM memories WHERE project_id=? AND status IN ('approved','active') AND substr(source_ref,1,?)=? AND (substr(source_ref,1,?)=? OR instr(source_ref,?)>0) ORDER BY id LIMIT ?").all(project.project_id,ENGINEERING_LINK_PREFIX.length,ENGINEERING_LINK_PREFIX,fromPrefix.length,fromPrefix,endpointToken,limit+1) as typeof candidates);
  } finally {db.close();}
  const edges=[];
  for(const row of candidates){
    const link=parseLink(row.source_ref);
    if(!link||row.project_id!==link.from.project_id||![link.from.project_id,link.to.project_id].every(id=>projectIds.includes(id)))continue;
    if(![link.from,link.to].some(e=>e.project_id===seed.project_id&&e.memory_id===seed.memory_id))continue;
    if(edges.length>=limit)break;
    try{
      const record=await getMemory(row.project_id,row.id,true);
      const a=await getMemory(link.from.project_id,link.from.memory_id,true);
      const b=await getMemory(link.to.project_id,link.to.memory_id,true);
      if(record.source.ref!==row.source_ref||!["approved","active"].includes(record.status)||!["approved","active"].includes(a.status)||!["approved","active"].includes(b.status))continue;
      edges.push({...link,link_memory_id:row.id,from_title:a.title,to_title:b.title,verification_status:"navigation_lead",usable_as_current_fact:false});
    }catch { /* Revoked, changed or inaccessible endpoint: omit the link. */ }
  }
  await recheckScope(projects);
  return {seed,edges,explicit_project_scope:projectIds,truncated:candidates.length>limit,automatic_mutation:false};
}
