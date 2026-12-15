import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readPrivateFile } from "./transport-auth.js";
import { planOwnerBootstrap, initializeOwnerBootstrap, type BootstrapInput, type VerifyOwner } from "./owner-bootstrap.js";

// Native owner terminal only. Uses existing GitHub CLI login; no token export,
// no password collection, no network listener and no remote provisioning API.
function gh(path:string){
  try{return JSON.parse(execFileSync("gh",["api","--hostname","github.com",path],{
    encoding:"utf8",timeout:15000,maxBuffer:128*1024,stdio:["ignore","pipe","ignore"],
    env:{...process.env,GH_PROMPT_DISABLED:"1"},
  }));}catch{throw Error("SHARED_MEMORY_OWNER_GITHUB_UNAVAILABLE");}
}
const verify:VerifyOwner=async name=>{
  const user=gh("/user"),repo=gh("/repos/"+name);
  if(!Number.isSafeInteger(user.id)||!Number.isSafeInteger(repo.id)||typeof repo.full_name!=="string")
    throw Error("SHARED_MEMORY_OWNER_GITHUB_INVALID");
  return {account_id:String(user.id),repository_id:String(repo.id),full_name:repo.full_name,admin:repo.permissions?.admin===true};
};
async function main(){
  const [action,home,...extra]=process.argv.slice(2);
  if(!home||!isAbsolute(home)||realpathSync(home)!==home||extra.length||!["plan","initialize"].includes(action??""))
    throw Error("SHARED_MEMORY_OWNER_USAGE");
  const input=JSON.parse(readPrivateFile(join(home,"enrollment.json")).toString("utf8")) as BootstrapInput;
  const plan=await planOwnerBootstrap(home,input,verify);
  const preview={plan_sha256:plan.plan_sha256,host:plan.config.host,port:plan.config.port,
    grants:plan.grants.map(g=>({repository:g.repository.full_name,repository_id:g.repository.repository_id,device_id:g.device_id,access:g.access,reviewer:g.reviewer,expires_at:g.expires_at}))};
  console.log(JSON.stringify(preview,null,2));
  if(action==="plan")return;
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error("SHARED_MEMORY_OWNER_NATIVE_TERMINAL_REQUIRED");
  const terminal=createInterface({input:process.stdin,output:process.stdout});
  let answer:string;
  try{answer=await terminal.question("Confirm the exact plan SHA-256 to initialize this NEW private service: ");}
  finally{terminal.close();}
  if(answer!==plan.plan_sha256)throw Error("SHARED_MEMORY_OWNER_CONFIRMATION_REQUIRED");
  console.log(JSON.stringify(await initializeOwnerBootstrap(home,input,verify,answer)));
}
main().catch(e=>{console.error(e instanceof Error&&/^[A-Z0-9_]+$/.test(e.message)?e.message:"SHARED_MEMORY_OWNER_BOOTSTRAP_FAILED");process.exitCode=1;});
