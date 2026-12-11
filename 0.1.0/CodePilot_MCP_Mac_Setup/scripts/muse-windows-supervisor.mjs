// Stable owner-installed Windows Muse supervisor. No credential access, no development checkout.
import {spawnSync,fork} from "node:child_process";
import {readFileSync,lstatSync,realpathSync,writeFileSync,renameSync,existsSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {homedir} from "node:os";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
const SHA=/^[a-f0-9]{40}$/;
const APP="0.1.0/CodePilot_MCP_Mac_Setup";
const ENTRY="scripts/muse-local-runtime.mjs";
function read(path){const s=lstatSync(path);if(!s.isFile()||s.isSymbolicLink()||s.size>16384)throw Error("MUSE_SUPERVISOR_CONFIG_INVALID");return JSON.parse(readFileSync(path,"utf8"));}
export function selectApproved({dir,home,git}){
 const a=read(join(dir,"approved-windows-release.json")),p=read(join(dir,"runtime-auto-pin.json")),policy=read(join(dir,"muse-windows-supervisor.json"));
 if(policy.schema!==1||policy.enabled!==true)throw Error("MUSE_SUPERVISOR_DISABLED");
 if(p.schema!==1||!SHA.test(a.commit??"")||a.release!==a.commit.slice(0,7)||p.commit!==a.commit||p.release!==a.release)throw Error("MUSE_SUPERVISOR_PIN_MISMATCH");
 const root=join(home,"Documents","CodePilot-Releases",a.release,APP),entry=join(root,ENTRY);
 const st=lstatSync(entry);
 if(!st.isFile()||st.isSymbolicLink()||realpathSync(entry)!==join(realpathSync(root),ENTRY)||realpathSync(root)!==resolve(root))throw Error("MUSE_SUPERVISOR_ENTRY_INVALID");
 if(realpathSync(git(root,["rev-parse","--show-toplevel"]))!==realpathSync(dirname(dirname(root)))||git(root,["rev-parse","HEAD"])!==a.commit||git(root,["status","--porcelain","--untracked-files=no"]))throw Error("MUSE_SUPERVISOR_RELEASE_UNVERIFIED");
 if(git(root,["ls-files","--error-unmatch",ENTRY])!==ENTRY||git(root,["hash-object","--path="+APP+"/"+ENTRY,ENTRY])!==git(root,["rev-parse","HEAD:"+APP+"/"+ENTRY]))throw Error("MUSE_SUPERVISOR_ENTRY_CHANGED");
 if(!readFileSync(entry,"utf8").includes('action==="supervised-start"'))throw Error("MUSE_SUPERVISOR_RELEASE_UNSUPPORTED");
 return {root,entry,revision:a.commit};
}
function nativeGit(root,args){const r=spawnSync("git",args,{cwd:root,encoding:"utf8",windowsHide:true,timeout:15000,stdio:["ignore","pipe","ignore"],env:{...process.env,GIT_TERMINAL_PROMPT:"0",GCM_INTERACTIVE:"never"}});if(r.status!==0)throw Error("MUSE_SUPERVISOR_GIT_FAILED");return r.stdout.trim();}
export function retryDelay(failures){return Math.min(30000,1000*2**Math.min(Math.max(0,failures-1),5));}
export function shouldSwitch(current,next,pending){return !pending&&Boolean(current)&&Boolean(next)&&current!==next;}
function record(dir,data){const path=join(dir,"muse-windows-supervisor-status.json"),tmp=path+"."+randomUUID();writeFileSync(tmp,JSON.stringify({...data,observed_at_ms:Date.now()},null,2)+"\n",{flag:"wx"});renameSync(tmp,path);}
async function main(){
 if(process.platform!=="win32"||process.argv.length!==2)throw Error("MUSE_SUPERVISOR_WINDOWS_ONLY");
 const home=homedir(),dir=join(process.env.APPDATA||join(home,"AppData","Roaming"),"CodePilotMCP");
 if(realpathSync(fileURLToPath(import.meta.url))!==realpathSync(join(dir,"muse-windows-supervisor.mjs")))throw Error("MUSE_SUPERVISOR_INSTALL_REQUIRED");
 let child=null,revision=null,ready=false,pending=false,failures=0,nextAttempt=0,stopping=false;
 const select=()=>selectApproved({dir,home,git:nativeGit});
 const report=(state,code)=>{try{record(dir,{state,revision,supervisor_pid:process.pid,child_pid:child?.pid??null,...(code?{code}:{})});}catch{}};
 const shutdown=()=>{stopping=true;if(child?.connected)child.disconnect();};
 process.once("SIGINT",shutdown);process.once("SIGTERM",shutdown);
 while(!stopping){
   try{
     const target=select();
     if(!child&&Date.now()>=nextAttempt){
       revision=target.revision;ready=false;pending=false;
       const current=fork(target.entry,["supervised-start"],{cwd:target.root,windowsHide:true,stdio:["ignore","ignore","ignore","ipc"],execArgv:[]});
       child=current;report("STARTING");
       current.on("message",m=>{if(child!==current)return;if(m?.type==="ready"){ready=true;failures=0;report("READY");}if(m?.type==="deferred"){pending=false;report("UPDATE_DEFERRED");}if(m?.type==="drained")report("DRAINED");});
       current.on("error",()=>{report("CHILD_ERROR");});
       current.once("exit",(code)=>{if(child!==current)return;child=null;ready=false;pending=false;failures=code===0?0:failures+1;nextAttempt=Date.now()+(code===0?0:retryDelay(failures));report("CHILD_EXIT");});
     }else if(child&&ready&&shouldSwitch(revision,target.revision,pending)){
       pending=true;report("UPDATE_REQUESTED");child.send({type:"prepare-restart"},err=>{if(err)pending=false;});
     }
   }catch(e){report(child?"RELEASE_DEFERRED":"BLOCKED",/^[A-Z0-9_]+$/.test(e?.message??"")?e.message:"MUSE_SUPERVISOR_CHECK_FAILED");}
   await delay(5000);
 }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(()=>{console.error("MUSE_SUPERVISOR_FAILED");process.exitCode=1;});
