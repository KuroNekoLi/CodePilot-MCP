import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { getApprovedProject } from "../../workspace/registry.js";
import { parseGitHubOrigin, type WorkspaceIdentity } from "./repository-identity.js";
export type ApprovedWorkspace = Readonly<{ identity: WorkspaceIdentity; can_write: boolean }>;
// Trusted local composition supplies deviceId, not a remote request.
export async function readApprovedWorkspace(deviceId:string,projectId:string):Promise<ApprovedWorkspace>{
  const project=await getApprovedProject(projectId);
  const env:NodeJS.ProcessEnv={...process.env,GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0"};
  for(const key of Object.keys(env))if(key.startsWith("GIT_")&&key!=="GIT_OPTIONAL_LOCKS"&&key!=="GIT_TERMINAL_PROMPT")delete env[key];
  const git=(args:string[])=>execFileSync("git",["-C",project.canonical_root,...args],{
    encoding:"utf8",timeout:10_000,maxBuffer:8192,windowsHide:true,env,stdio:["ignore","pipe","ignore"],
  }).trim();
  let locator;
  try{
    if(realpathSync(git(["rev-parse","--show-toplevel"]))!==realpathSync(project.canonical_root))
      throw Error("ROOT_MISMATCH");
    const origins=git(["config","--local","--get-all","remote.origin.url"]).split(/\r?\n/);
    if(origins.length!==1)throw Error("AMBIGUOUS_ORIGIN");
    locator=parseGitHubOrigin(origins[0]!);
    if(parseGitHubOrigin(git(["remote","get-url","origin"])).full_name!==locator.full_name)
      throw Error("ORIGIN_REWRITE");
  }catch{throw Error("MEMORY_WORKSPACE_ORIGIN_UNVERIFIED");}
  const current=await getApprovedProject(projectId);
  if(current.approval_id!==project.approval_id||current.canonical_root!==project.canonical_root||
    current.access_mode!==project.access_mode)throw Error("MEMORY_WORKSPACE_CHANGED");
  return Object.freeze({identity:Object.freeze({device_id:deviceId,project_id:projectId,approval_id:project.approval_id,locator}),
    can_write:project.access_mode==="read_write"});
}
