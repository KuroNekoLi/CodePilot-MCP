import {runOwnedProcess} from "../trust/process.js";
import {currentTrustSignal} from "../trust/manager.js";
import {getApprovedProject,resolveProjectFilePath} from "../workspace/registry.js";
import {checkEvidencePath} from "../memory/evidence/files.js";
import {scrubMemoryText} from "../memory/retrieval/redaction.js";
const types=["java","kt","ts","tsx","js","jsx","xml","bpmn","yaml","yml","sql","properties","md","json","gradle","kts"] as const;
export async function sourceSearch(projectId:string,needle:string,scope:string,limit:number,after:string){
 if(!needle.trim()||needle.length>300||/[\x00-\x1f\x7f]/.test(needle)||scrubMemoryText(needle)!==needle)throw Error("INVALID_SOURCE_SEARCH_QUERY");
 if(scope!==""&&(!/^[\w. /-]{1,300}$/.test(scope)||scope.split("/").some(p=>!p||p==="."||p===".."||p.startsWith("."))))throw Error("INVALID_SOURCE_SEARCH_SCOPE");
 if(!Number.isInteger(limit)||limit<1||limit>50||after.length>1000||after.includes("\0"))throw Error("INVALID_SOURCE_SEARCH_PAGE");
 const project=await getApprovedProject(projectId),signal=currentTrustSignal();
 const globs=types.map(ext=>":(top,glob)"+(scope?scope+"/":"")+"**/*."+ext);
 const r=await runOwnedProcess("git",["--no-pager","-C",project.canonical_root,"grep","--no-recurse-submodules","--untracked","--exclude-standard","-l","-z","-F","-e",needle,"--",...globs],{cwd:project.canonical_root,timeout:8000,maxBytes:2*1024*1024,...(signal?{signal}:{}),env:{GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1"}});
 if(r.exit_code!==0&&r.exit_code!==1)throw Error("SOURCE_SEARCH_UNAVAILABLE");
 const all=[...new Set(r.stdout.split("\0").filter(Boolean))].sort(),remaining=all.filter(p=>p>after),paths:string[]=[];
 let skipped=0,last=after,examined=0;
 for(const p of remaining){
  if(paths.length>=limit||examined>=limit*4)break;
  signal?.throwIfAborted();last=p;examined++;
  try{checkEvidencePath(p);if(scrubMemoryText(p)!==p)throw Error("SENSITIVE_PATH");const f=await resolveProjectFilePath(projectId,p,{maxBytes:/\.sql$/i.test(p)?64*1024*1024:16*1024*1024});paths.push(f.normalized);}catch(e){if(signal?.aborted)throw e;skipped++;}
 }
 const latest=await getApprovedProject(projectId);
 if(latest.approval_id!==project.approval_id||latest.canonical_root!==project.canonical_root)throw Error("SOURCE_SEARCH_SCOPE_CHANGED");
 return {provider:"native_git_literal_search",scope:scope||"project",paths,total_candidates:all.length,skipped,next_after_path:remaining.length>examined?last:null,semantic_resolution:false,usable_as_current_fact:false,instruction:"Exact literal file candidates only; inspect current source and external artifacts, then verify the claim. Ignored files, dependency archives and database-stored definitions are not searched."};
}
