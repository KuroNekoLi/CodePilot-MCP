// Owner-run only. This command is intentionally not exposed through MCP.
import {spawnSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {realpathSync} from "node:fs";
import {resolve,isAbsolute} from "node:path";
const root=realpathSync(fileURLToPath(new URL("../../../",import.meta.url)));
const node=process.env.CODEPILOT_GITNEXUS_NODE;
const cli=process.env.CODEPILOT_GITNEXUS_CLI;
if(!node||!cli||!isAbsolute(node)||!isAbsolute(cli))throw Error("Set owner-controlled absolute CODEPILOT_GITNEXUS_NODE and CODEPILOT_GITNEXUS_CLI");
const mode=process.argv[2]??"status";
if(!["status","refresh","watch","probe"].includes(mode)||(mode==="probe"?process.argv.length!==5:process.argv.length>3))throw Error("Expected status, refresh, watch, or probe SYMBOL RELATIVE_FILE");
const env={PATH:process.env.PATH,HOME:process.env.HOME,GITNEXUS_CONTENT_RETENTION:"full",GIT_OPTIONAL_LOCKS:"0"};
const run=(args,options={})=>spawnSync(node,[cli,...args],{cwd:root,env,encoding:"utf8",maxBuffer:4*1024*1024,...options});
const git=(args)=>{const r=spawnSync("git",["-C",root,...args],{encoding:"utf8",timeout:5000,env});if(r.status!==0)throw Error("Git preflight failed");return r.stdout.trim();};
if(resolve(git(["rev-parse","--show-toplevel"]))!==root)throw Error("Repository root mismatch");
const status=()=>{
 const r=run(["status","--json"],{timeout:30000});
 if(r.status!==0)throw Error("GitNexus status unavailable");
 const d=JSON.parse(r.stdout);
 if(d.repository!==root)throw Error("GitNexus repository identity mismatch");
 const head=git(["rev-parse","HEAD"]),branch=git(["rev-parse","--abbrev-ref","HEAD"]);
 const dirty=Boolean(git(["status","--porcelain=v1","--untracked-files=normal"]));
 const current=d.status==="up-to-date"||d.status==="current"||d.status==="fresh";
 const usable=current&&d.index?.commit===head&&d.branch===branch&&d.index?.runnerIdentityStatus==="current"&&!dirty;
 const result={provider_status:d.status,head,branch,indexed_commit:d.index?.commit??null,runner_identity:d.index?.runnerIdentityStatus??null,dirty,eligible_for_graph_probe:usable,mcp_attested:false};
 console.log(JSON.stringify(result,null,2));return result;
};
if(mode==="status"){status();}
else if(mode==="probe"){
 const before=status();
 if(!before.eligible_for_graph_probe)throw Error("Graph is stale or unverified; source fallback required");
 const symbol=process.argv[3],file=process.argv[4];
 if(!symbol||symbol.length>300||symbol.startsWith("-")||!file||isAbsolute(file)||file.startsWith("-")||file.split("/").some(x=>x===".."||x==="."))throw Error("Invalid probe target");
 const r=run(["context",symbol,"--file",file,"--limit","3"],{timeout:15000});
 if(r.status!==0)throw Error("GitNexus read probe unavailable");
 const start=r.stdout.indexOf("{");if(start<0)throw Error("GitNexus read probe invalid");
 const d=JSON.parse(r.stdout.slice(start));
 if(d.status!=="found"||d.symbol?.filePath!==file||d.symbol?.name!==symbol)throw Error("GitNexus read probe unconfirmed");
 const after=status();
 if(!after.eligible_for_graph_probe||after.head!==before.head||after.branch!==before.branch)throw Error("Graph snapshot changed");
 console.log(JSON.stringify({read_probe:"pass",provider:"gitnexus_cli",mcp_attested:false}));
}
else {
 const clean=()=>!git(["status","--porcelain=v1","--untracked-files=normal"]);
 const revision=()=>git(["rev-parse","--abbrev-ref","HEAD"])+":"+git(["rev-parse","HEAD"]);
 const refresh=()=>{
  if(!clean())throw Error("Commit/review changes first; dirty index is not attested");
  const expected=revision(),before=status();
  if(before.eligible_for_graph_probe)return expected;
  // No force, embeddings, context-file generation or automatic commit.
  const r=run(["analyze","--index-only","--workers","4",root],{stdio:"inherit",timeout:600000});
  if(r.status!==0)throw Error("GitNexus update failed; keep graph gated");
  if(!clean()||revision()!==expected||!status().eligible_for_graph_probe)throw Error("Refreshed graph did not pass status gate");
  return expected;
 };
 if(mode==="refresh")refresh();
 else{
  // GitNexus 1.6.12 native watch cannot accept --index-only; it observes source
  // changes, not a guaranteed Git revision transition. Poll the clean Git
  // revision instead, serialize refreshes, and use the provider's incremental
  // analyze implementation. Do not run another indexer concurrently.
  let last="",stopped=false;
  process.on("SIGINT",()=>{stopped=true;});
  process.on("SIGTERM",()=>{stopped=true;});
  while(!stopped){
   try{
    if(!clean()){last="";}
    else {
     const current=revision();
     if(last!==current)last=refresh();
    }
   }catch(e){last="";console.error("Index watch: "+(e instanceof Error?e.message:"refresh failed"));}
   if(!stopped)await sleep(last?5000:10000);
  }
 }
}
