// Read-only Windows deployment assessment. A plan never grants execution.
import {existsSync, lstatSync, readFileSync, realpathSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {bootstrapPaths, resolveVersionedSupervisor} from "./runtime-supervisor-bootstrap.mjs";
import {fetchApproval, assertNoRecovery} from "./runtime-auto-update.mjs";

const sha=/^[a-f0-9]{40}$/;
const taskStates=new Set(["Ready","Running","Disabled","Absent","Unknown"]);
const fileStates=new Set(["Current","Different","Absent","Unknown"]);
export function assess(o={}) {
 const revision=sha.test(o.revision??"")?o.revision:null;
 const blockers=[], actions=[];
 const updater=taskStates.has(o.updater)?o.updater:"Unknown";
 const muse=taskStates.has(o.muse)?o.muse:"Unknown";
 const bootstrap=fileStates.has(o.bootstrap)?o.bootstrap:"Unknown";
 const listener=["Present","Absent"].includes(o.listener)?o.listener:"Unknown";
 const museFiles=["Present","Absent","Partial"].includes(o.museFiles)?o.museFiles:"Unknown";
 if(!revision||o.verified!==true)blockers.push("RELEASE_UNVERIFIED");
 if(!revision||o.remote!==revision)blockers.push("APPROVAL_MISMATCH");
 if(o.recoveryClear!==true)blockers.push("RECOVERY_NOT_CLEAR");
 if(updater!=="Ready")blockers.push("UPDATER_NOT_QUIESCENT");
 if(bootstrap==="Different"&&updater==="Ready")actions.push("BOOTSTRAP_MIGRATION");
 else if(bootstrap!=="Current")blockers.push("BOOTSTRAP_REVIEW_REQUIRED");
 if(muse==="Absent"&&museFiles==="Absent"){
  if(listener==="Present")actions.push("MUSE_GRACEFUL_HANDOFF_REQUIRED");
  if(listener==="Unknown")blockers.push("LISTENER_UNVERIFIED");
  actions.push("MUSE_SUPERVISOR_INSTALL");
 }else if(["Ready","Running"].includes(muse)&&museFiles==="Present"){
  actions.push("MUSE_SUPERVISOR_VERIFY");
 }else blockers.push("MUSE_INSTALL_REVIEW_REQUIRED");
 return {schema:"runtime-provisioning-preflight-v1",mode:"READ_ONLY",write_authorized:false,
  revision,remote_revision:sha.test(o.remote??"")?o.remote:null,
  state:blockers.length?"BLOCKED":actions.length?"REVIEW_PLAN":"VERIFY_ONLY",
  blockers,actions,observations:{updater,muse,bootstrap,listener,museFiles,recovery_clear:o.recoveryClear===true},
  required_before_execution:["OWNER_AUTHORIZATION","FRESH_CENTRAL_DRAIN","APPROVED_RELEASE_REVALIDATION","POST_INSTALL_READBACK"]};
}
function regularFile(p,max=262144){
 const stat=lstatSync(p);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>max||realpathSync(p)!==resolve(p))throw Error("UNVERIFIED_FILE");
 return readFileSync(p);
}
function observeJson(command){
 const r=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",command],{encoding:"utf8",windowsHide:true,timeout:15000,stdio:["ignore","pipe","ignore"]});
 if(r.error||r.status!==0)throw Error("OBSERVATION_UNAVAILABLE");
 return JSON.parse(r.stdout.trim());
}
function task(name){
 try{const r=observeJson("$ErrorActionPreference='Stop'; $t=Get-ScheduledTask | Where-Object TaskName -eq '"+name+"'; if(@($t).Count -eq 1){$t.State.ToString()|ConvertTo-Json -Compress}else{if(@($t).Count -eq 0){'Absent'|ConvertTo-Json -Compress}else{'Unknown'|ConvertTo-Json -Compress}}");return taskStates.has(r)?r:"Unknown";}catch{return "Unknown";}
}
function observeListener(dir){
 try{const port=JSON.parse(regularFile(join(dir,"muse-local-runtime.json"),16384).toString("utf8")).port;
  if(!Number.isInteger(port)||port<1024||port>65535)return "Unknown";
  const n=observeJson("$ErrorActionPreference='Stop'; @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq "+port+").Count|ConvertTo-Json -Compress");
  return Number.isInteger(n)&&n>=0?(n?"Present":"Absent"):"Unknown";
 }catch{return "Unknown";}
}
function presence(p){try{regularFile(p);return "Present";}catch(e){return e?.code==="ENOENT"?"Absent":"Unknown";}}
export function observeWindows(){
 if(process.platform!=="win32")throw Error("WINDOWS_ONLY");
 const paths=bootstrapPaths(),dir=paths.dir;
 const o={updater:task("CodePilotMCP-AutoRuntimeV2"),muse:task("CodePilotMCP-MuseWindowsSupervisor"),listener:observeListener(dir)};
 const files=["muse-windows-supervisor.mjs","muse-windows-supervisor.vbs","muse-windows-supervisor.json"].map(n=>presence(join(dir,n)));
 o.museFiles=files.every(v=>v==="Absent")?"Absent":files.every(v=>v==="Present")?"Present":"Partial";
 try{o.remote=fetchApproval();}catch{}
 try{assertNoRecovery(dir);o.recoveryClear=!existsSync(join(dir,"automatic-runtime-update.lock"));}catch{}
 try{const selected=resolveVersionedSupervisor({paths});o.revision=selected.revision;o.verified=true;
  const target=join(dir,"runtime-auto-update.mjs"), source=join(selected.root,"scripts","runtime-supervisor-bootstrap.mjs");
  const b=regularFile(source);
  const git=spawnSync("git",["hash-object","--no-filters","scripts/runtime-supervisor-bootstrap.mjs"],{cwd:selected.root,encoding:"utf8",windowsHide:true,timeout:15000});
  const expected=spawnSync("git",["rev-parse","HEAD:0.1.0/CodePilot_MCP_Mac_Setup/scripts/runtime-supervisor-bootstrap.mjs"],{cwd:selected.root,encoding:"utf8",windowsHide:true,timeout:15000});
  if(git.status!==0||expected.status!==0||!sha.test(expected.stdout.trim())||git.stdout.trim()!==expected.stdout.trim())throw Error("SOURCE_UNVERIFIED");
  try{o.bootstrap=regularFile(target).equals(b)?"Current":"Different";}catch(e){o.bootstrap=e?.code==="ENOENT"?"Absent":"Unknown";}
 }catch{o.verified=false;}
 return assess(o);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{if(process.argv.length!==2)throw Error("NO_ARGUMENTS");console.log(JSON.stringify(observeWindows()));}
 catch{console.error("PROVISIONING_PREFLIGHT_UNAVAILABLE");process.exitCode=1;}
}
