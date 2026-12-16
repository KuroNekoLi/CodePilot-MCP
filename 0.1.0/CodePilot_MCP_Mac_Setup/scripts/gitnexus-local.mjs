// Owner-run only. This command is intentionally not exposed through MCP.
import {spawnSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {realpathSync,lstatSync,mkdirSync,rmdirSync} from "node:fs";
import {resolve,isAbsolute,join} from "node:path";

const ownRoot=realpathSync.native(fileURLToPath(new URL("../../../",import.meta.url)));
const mode=process.argv[2]??"status";
const args=process.argv.slice(3);
if(!["status","refresh","watch","probe"].includes(mode))throw Error("Expected status, refresh, watch, or probe SYMBOL RELATIVE_FILE");
const probeArgs=mode==="probe"?args.splice(0,2):[];
const roots=[];
while(args.length){
 if(args.shift()!=="--repo")throw Error("Expected --repo ABSOLUTE_ROOT");
 const path=args.shift();
 if(!path||!isAbsolute(path))throw Error("Repository root must be absolute");
 roots.push(realpathSync.native(path));
}
if(!roots.length)roots.push(ownRoot);
if(roots.length>20||new Set(roots).size!==roots.length||mode==="probe"&&(roots.length!==1||probeArgs.length!==2))throw Error("Invalid repository selection");
const node=process.env.CODEPILOT_GITNEXUS_NODE;
const cli=process.env.CODEPILOT_GITNEXUS_CLI;
if(!node||!cli||!isAbsolute(node)||!isAbsolute(cli))throw Error("Set owner-controlled absolute CODEPILOT_GITNEXUS_NODE and CODEPILOT_GITNEXUS_CLI");
// Keep platform essentials (including Windows user/cache paths), not arbitrary inherited configuration.
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|home|userprofile|appdata|localappdata|systemroot|windir|temp|tmp|tmpdir|pathext|comspec)$/i.test(key)));
Object.assign(env,{GITNEXUS_CONTENT_RETENTION:"full",GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0"});
const run=(root,args,options={})=>spawnSync(node,[cli,...args],{cwd:root,env,encoding:"utf8",maxBuffer:4*1024*1024,...options});
const gitRun=(root,args)=>spawnSync("git",["-C",root,...args],{encoding:"utf8",timeout:5000,env,windowsHide:true});
const git=(root,args)=>{const r=gitRun(root,args);if(r.status!==0)throw Error("Git preflight failed");return r.stdout.trim();};
const sameRoot=(a,b)=>typeof a==="string"&&isAbsolute(a)&&realpathSync.native(a)===b;
function snapshot(root){
 if(!sameRoot(git(root,["rev-parse","--show-toplevel"]),root))throw Error("Repository root mismatch");
 const head=git(root,["rev-parse","HEAD"]),branch=git(root,["rev-parse","--abbrev-ref","HEAD"]);
 const dirty=Boolean(git(root,["status","--porcelain=v1","--untracked-files=normal"]));
 return {head,branch,dirty};
}
function metadataExists(root){
 for(const [path,dir] of [[join(root,".gitnexus"),true],[join(root,".gitnexus","meta.json"),false]]){
  let stat;
  try{stat=lstatSync(path);}catch(e){if(e?.code==="ENOENT")return false;throw e;}
  if(stat.isSymbolicLink()||!(dir?stat.isDirectory():stat.isFile())||realpathSync.native(path)!==path)throw Error("GitNexus index path unsafe");
 }
 return true;
}
function status(root){
 const rev=snapshot(root);
 if(!metadataExists(root))return {repository:root,provider_status:"missing",...rev,indexed_commit:null,runner_identity:null,eligible_for_graph_probe:false,mcp_attested:false};
 const r=run(root,["status","--json"],{timeout:30000});
 if(r.status!==0)throw Error("GitNexus status unavailable");
 const d=JSON.parse(r.stdout);
 if(!sameRoot(d.repository,root))throw Error("GitNexus repository identity mismatch");
 if(d.error==="not-indexed")return {repository:root,provider_status:"missing",...rev,indexed_commit:null,runner_identity:null,eligible_for_graph_probe:false,mcp_attested:false};
 const current=["up-to-date","current","fresh"].includes(d.status);
 const usable=current&&d.index?.commit===rev.head&&d.branch===rev.branch&&rev.branch!=="HEAD"&&d.index?.runnerIdentityStatus==="current"&&!rev.dirty;
 return {repository:root,provider_status:d.status,...rev,indexed_commit:d.index?.commit??null,runner_identity:d.index?.runnerIdentityStatus??null,eligible_for_graph_probe:usable,mcp_attested:false};
}
const emit=(result)=>console.log(JSON.stringify(result,null,2));
const revision=(s)=>s.branch+":"+s.head;
function assertRefreshable(root,rev){
 if(rev.dirty)throw Error("Commit/review changes first; dirty index is not attested");
 if(rev.branch==="HEAD")throw Error("Named branch required; detached index is not attested");
 // Never allow index generation to add an untracked repository artifact.
 if(gitRun(root,["check-ignore","-q",".gitnexus/meta.json"]).status!==0)throw Error("GitNexus index not ignored; owner must configure repository-local Git exclude");
}
function refresh(root){
 const initial=snapshot(root);assertRefreshable(root,initial);
 // Per-worktree Git directory is distinct even when repository objects are shared.
 const lock=join(realpathSync.native(git(root,["rev-parse","--absolute-git-dir"])),"codepilot-gitnexus-refresh.lock");
 try{mkdirSync(lock);}catch(e){if(e?.code==="EEXIST")throw Error("GitNexus refresh already locked; check owner process before clearing a stale lock");throw e;}
 try{
  const before=status(root);assertRefreshable(root,before);
  if(revision(before)!==revision(initial))throw Error("Git revision changed before refresh");
  if(before.eligible_for_graph_probe)return before;
  // Missing and stale metadata use the same upstream incremental operation.
  // No force, embeddings, context-file generation or automatic commit.
  // Analyze is an owner-operated job, not an unbounded terminal stream. Use the existing bounded child capture (4 MiB per stream) and deadline; publish only structured status, not raw source/progress logs.
  const r=run(root,["analyze","--index-only","--workers","4",root],{timeout:600000,stdio:["ignore","pipe","pipe"]});
  if(r.error?.code==="ENOBUFS")throw Error("GITNEXUS_ANALYZE_OUTPUT_LIMIT");
  if(r.error?.code==="ETIMEDOUT")throw Error("GITNEXUS_ANALYZE_TIMEOUT");
  if(r.error||r.status!==0)throw Error("GitNexus update failed; keep graph gated");
  const after=status(root);
  if(!after.eligible_for_graph_probe||revision(after)!==revision(initial))throw Error("Refreshed graph did not pass status gate");
  return after;
 }finally{rmdirSync(lock);}
}
function probe(root,symbol,file){
 const before=status(root);emit(before);
 if(!before.eligible_for_graph_probe)throw Error("Graph is stale or unverified; source fallback required");
 if(!symbol||symbol.length>300||symbol.startsWith("-")||!file||isAbsolute(file)||file.startsWith("-")||file.split(/[\\/]/).some(x=>x===".."||x==="."))throw Error("Invalid probe target");
 const r=run(root,["context",symbol,"--file",file,"--limit","3"],{timeout:15000});
 if(r.status!==0)throw Error("GitNexus read probe unavailable");
 const start=r.stdout.indexOf("{");if(start<0)throw Error("GitNexus read probe invalid");
 const d=JSON.parse(r.stdout.slice(start));
 if(d.status!=="found"||d.symbol?.filePath!==file||d.symbol?.name!==symbol)throw Error("GitNexus read probe unconfirmed");
 const after=status(root);
 if(!after.eligible_for_graph_probe||revision(after)!==revision(before))throw Error("Graph snapshot changed");
 emit({repository:root,read_probe:"pass",provider:"gitnexus_cli",mcp_attested:false});
}
if(mode==="probe"){probe(roots[0],...probeArgs);}
else if(mode==="status"||mode==="refresh"){
 for(const root of roots){
  try{emit(mode==="status"?status(root):refresh(root));}
  catch(e){process.exitCode=1;console.error(JSON.stringify({repository:root,error:e instanceof Error?e.message:"GitNexus lifecycle failed"}));}
 }
}else{
 // Serial, owner-operated watch across explicitly selected repositories.
 // Recheck metadata even if HEAD is unchanged (e.g. local cache cleanup).
 const state=new Map();let stopped=false;
 process.on("SIGINT",()=>{stopped=true;});process.on("SIGTERM",()=>{stopped=true;});
 while(!stopped){
  for(const root of roots){
   if(stopped)break;
   try{
    const rev=snapshot(root),last=state.get(root),now=Date.now();
    if(rev.dirty||rev.branch==="HEAD"){state.delete(root);continue;}
    if(!last||revision(rev)!==last.revision||!metadataExists(root)||now-last.checked>=60000){
     if(last?.retryAfter>now&&revision(rev)===last.revision)continue;
     const result=refresh(root);emit(result);state.set(root,{revision:revision(result),checked:Date.now()});
    }
   }catch(e){
    let key="";try{key=revision(snapshot(root));}catch{}
    state.set(root,{revision:key,checked:0,retryAfter:Date.now()+10000});
    console.error(JSON.stringify({repository:root,error:e instanceof Error?e.message:"refresh failed"}));
   }
  }
  if(!stopped)await sleep(5000);
 }
}
