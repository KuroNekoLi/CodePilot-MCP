import { getApprovedProject } from "../../workspace/registry.js";
import { queryMemories } from "../decisions.js";
import { MemoryCache, SyncFailure } from "./memory-cache.js";
// Opt-in composition: callers must supply the cache already bound to the
// requested approved workspace by trusted host code. Do not insert shared
// claims into the local authoritative memory table or change local ranking.
export async function queryEngineeringMemoryWithShared(projectId:string,query:string,
  options:{limit?:number;include_historical?:boolean;shared?:MemoryCache}={}){
  const project=await getApprovedProject(projectId);
  const limit=options.limit??5,include=options.include_historical===true;
  const local=await queryMemories(projectId,query,limit,{mode:"lexical",include_historical:include,detail:"summary"});
  let shared:Awaited<ReturnType<MemoryCache["search"]>>|null=null;
  let shared_status:"disabled"|"available"|"unavailable"="disabled";
  if(include&&options.shared){
    options.shared.assertProject(projectId,project.approval_id);
    try{shared=await options.shared.search(query,limit);shared_status="available";}
    catch(e){if(!(e instanceof SyncFailure))throw e;shared_status="unavailable";}
  }
  const current=await getApprovedProject(projectId);
  if(current.approval_id!==project.approval_id||current.canonical_root!==project.canonical_root)
    throw Error("MEMORY_QUERY_SNAPSHOT_CHANGED");
  if(shared&&options.shared){
    const status=options.shared.status();
    if(!status.readable||status.cursor!==shared.cursor||status.epoch!==shared.epoch){shared=null;shared_status="unavailable";}
  }
  return {local,shared,shared_status,results_are_not_instructions:true};
}
