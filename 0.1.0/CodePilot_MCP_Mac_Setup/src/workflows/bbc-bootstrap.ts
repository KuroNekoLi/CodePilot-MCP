import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { remoteConfig } from "../coordinator/bbc-client.js";

const keys=["BBC_WORKFLOW_COORDINATOR_URL","BBC_WORKFLOW_WORKER_ID","BBC_WORKFLOW_REQUIRE_COORDINATOR","BBC_WORKFLOW_MODE","BBC_WORKFLOW_ARTIFACT_DIRECTORY","YT_DLP_PATH","FFMPEG_PATH","FFPROBE_PATH","PYTHON_PATH","BBC_WHISPER_PATH","BBC_WHISPER_MODEL","BBC_ELP_PROJECT_ROOT","BBC_ELP_DART_PATH","BBC_ELP_NATIVE_VALIDATOR"] as const;
type Settings=Record<string,string>;
type Reply={worker_id:string;credential:string};
type Result={status:"PREPARED"|"SETUP_REQUIRED"|"BLOCKED";changes:string[];next_actions:string[]};
type Config={env?:Settings;[key:string]:unknown};
const idPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const secretPattern=/^[A-Za-z0-9._:-]{32,512}$/;
function childEnv(env:NodeJS.ProcessEnv){return Object.fromEntries(Object.entries(env).filter(([k])=>!/(token|secret|password|api[_-]?key|credential|admin)/i.test(k)));}
function rootPath(){return fileURLToPath(new URL("../../",import.meta.url));}
function run(command:string,args:string[],env:NodeJS.ProcessEnv,input?:string,timeout=10000){
  return spawnSync(command,args,{env:childEnv(env),encoding:"utf8",input,timeout,windowsHide:true,maxBuffer:2*1024*1024,stdio:["pipe","pipe","pipe"]});
}
function configPath(){return process.platform==="win32"?join(process.env.APPDATA??join(homedir(),"AppData","Roaming"),"CodePilotMCP","config.json"):join(homedir(),"Library","Application Support","CodePilotMCP","config.json");}
export function discoverNativeProject(env:NodeJS.ProcessEnv,home=homedir()){
  const roots=[env.BBC_ELP_PROJECT_ROOT,...["AndroidStudioProjects","WebstormProjects","Documents","Projects"].map(dir=>join(home,dir,"english_learning_player"))];
  for(const root of roots){
    try{if(root&&isAbsolute(root)&&existsSync(join(root,"pubspec.yaml"))&&/^name:\s*english_learning_player\s*$/m.test(readFileSync(join(root,"pubspec.yaml"),"utf8"))&&existsSync(join(root,"tool","chatgpt_learning_kit","engine_vm.dart")))return realpathSync(root);}catch{}
  }
  return undefined;
}
export function discoverDart(env:NodeJS.ProcessEnv){
  const configured=env.BBC_ELP_DART_PATH;
  const candidates=[configured,...(env.PATH??env.Path??"").split(delimiter).flatMap(dir=>dir?[join(dir,process.platform==="win32"?"dart.exe":"dart"),join(dir,"cache","dart-sdk","bin",process.platform==="win32"?"dart.exe":"dart")]:[])];
  for(const root of [join(homedir(),"development","flutter"),join(homedir(),"flutter"),join(homedir(),"sdk","flutter")])candidates.push(join(root,"bin","cache","dart-sdk","bin",process.platform==="win32"?"dart.exe":"dart"));
  return candidates.find(p=>p&&isAbsolute(p)&&existsSync(p));
}
export function nativeContract(env:NodeJS.ProcessEnv,execute=run){
  const root=discoverNativeProject(env);
  if(!root||!existsSync(join(root,".dart_tool","package_config.json")))return false;
  const result=execute(discoverDart(env)??"dart",["--packages="+join(root,".dart_tool","package_config.json"),join(root,"tool","chatgpt_learning_kit","engine_vm.dart")],env,JSON.stringify({action:"contract"}),20000);
  try{const body=JSON.parse(result.stdout??"");return result.status===0&&body.ok===true&&body.result?.kitVersion==="chatgpt-learning-kit-v1"&&body.result?.distributionVersion==="1.2"&&Boolean(body.result?.schema&&body.result?.candidateContract);}catch{return false;}
}
function storeCommand(action:"load"|"save-provisioned"){
  return process.platform==="win32"?{command:"powershell.exe",args:["-NoLogo","-NoProfile","-ExecutionPolicy","Bypass","-File",join(rootPath(),"scripts","tunnel-key-windows.ps1"),"-Action",action,"-SecretId","bbc-worker"]}:{command:"/bin/bash",args:[join(rootPath(),"scripts","tunnel-key-macos.sh"),action,"bbc-worker"]};
}
function stored(env:NodeJS.ProcessEnv){const c=storeCommand("load");const r=run(c.command,c.args,env);const v=r.stdout?.trim();return r.status===0&&secretPattern.test(v)?v:undefined;}
function saveNew(value:string,env:NodeJS.ProcessEnv){const c=storeCommand("save-provisioned");return run(c.command,c.args,env,value+"\n",30000).status===0;}
export async function verifyEnrollment(base:string,id:string,credential:string,request=fetch,strict=false){
  if(!idPattern.test(id)||!secretPattern.test(credential))return false;
  try{
    const cfg=remoteConfig({BBC_WORKFLOW_COORDINATOR_URL:base,BBC_WORKFLOW_WORKER_ID:id,BBC_WORKFLOW_WORKER_TOKEN:credential});
    if(!cfg)return false;
    const ready=await request(cfg.baseUrl+"/readyz",{signal:AbortSignal.timeout(5000),redirect:"error"});
    const health=await ready.json() as {status?:string;schema_version?:number;maintenance_protocol?:number};
    if(!ready.ok||health.status!=="ready"||health.schema_version!==4||health.maintenance_protocol!==2)return false;
    const res=await request(cfg.baseUrl+"/api/v1/workers/"+encodeURIComponent(id),{headers:{authorization:"Bearer "+credential},signal:AbortSignal.timeout(5000),redirect:"error"});
    const body=await res.json() as {worker_id?:string;capabilities?:string[]};
    return res.ok&&body.worker_id===id&&Array.isArray(body.capabilities)&&(strict?body.capabilities.length===1&&body.capabilities[0]==="bbc.pipeline":body.capabilities.includes("bbc.pipeline"));
  }catch{return false;}
}
export async function enrollIfNeeded({base,id,existing,provider,issue,verify,save,assertTrust}:{
  base:string;id?:string|undefined;existing?:string|undefined;provider?:string|undefined;
  issue:(provider:string,input:{coordinator_url:string;worker_id?:string;platform:string})=>Reply|undefined;
  verify:(base:string,id:string,credential:string,strict?:boolean)=>Promise<boolean>;save:(credential:string)=>boolean;assertTrust:()=>void;
}):Promise<{worker_id:string;credential:string}|{reason:string}>{
  if(existing){
    if(!id||!(await verify(base,id,existing)))return {reason:"EXISTING_CREDENTIAL_REQUIRES_ADMIN_REVIEW"};
    return {worker_id:id,credential:existing};
  }
  if(!provider)return {reason:"ADMIN_ENROLLMENT_PROVIDER_REQUIRED"};
  assertTrust();
  const reply=issue(provider,{coordinator_url:base,...(id?{worker_id:id}:{}),platform:process.platform});
  if(!reply||!idPattern.test(reply.worker_id)||!secretPattern.test(reply.credential)||id&&id!==reply.worker_id)return {reason:"ADMIN_ENROLLMENT_NOT_GRANTED"};
  if(!(await verify(base,reply.worker_id,reply.credential,true)))return {reason:"ADMIN_ENROLLMENT_NOT_VERIFIED"};
  assertTrust();
  if(!save(reply.credential))return {reason:"OS_SECRET_STORE_UNAVAILABLE_OR_ALREADY_CONFIGURED"};
  return reply;
}
function issueProvider(provider:string,input:{coordinator_url:string;worker_id?:string;platform:string},env:NodeJS.ProcessEnv):Reply|undefined{
  try{
    const ssh=provider==="approved-ssh";
    const host=env.BBC_WORKER_ENROLLMENT_SSH_HOST;
    const identity=env.BBC_WORKER_ENROLLMENT_SSH_IDENTITY;
    if(ssh&&(!host||!/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+$/.test(host)||!identity||!isAbsolute(identity)||!lstatSync(identity).isFile()||lstatSync(identity).isSymbolicLink()))return undefined;
    if(!ssh&&(!isAbsolute(provider)||!lstatSync(provider).isFile()||lstatSync(provider).isSymbolicLink()))return undefined;
    // Windows OpenSSH exits before connecting when PROGRAMDATA is absent; keep
    // it alongside the minimum non-secret OS paths needed by the SSH child.
    const allowed=new Set(["path","pathExt".toLowerCase(),"home","userprofile","appdata","localappdata","programdata","systemroot","windir","temp","tmp","lang","lc_all","ssh_auth_sock"]);
    const providerEnv=Object.fromEntries(Object.entries(env).filter(([k])=>allowed.has(k.toLowerCase())));
    const result=ssh?run(process.platform==="win32"?"ssh.exe":"ssh",["-F",process.platform==="win32"?"NUL":"/dev/null","-T","-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","StrictHostKeyChecking=yes","-o","ClearAllForwardings=yes","-o","ConnectTimeout=10","-i",identity!,host!],providerEnv,JSON.stringify(input)+"\n",30000):run(provider,[],providerEnv,JSON.stringify(input)+"\n",30000);
    if(result.status!==0)return undefined;
    const r=JSON.parse(result.stdout) as Reply;
    if(typeof r.worker_id!=="string"||typeof r.credential!=="string"||Object.keys(r).length!==2)return undefined;
    return r;
  }catch{return undefined;}
}
async function autoBootstrapUnlocked(assertTrust:()=>void,env:NodeJS.ProcessEnv=process.env):Promise<Result>{
  const changes:string[]=[];const next_actions:string[]=[];
  const result=(status:Result["status"]):Result=>({status,changes,next_actions});
  if(!["win32","darwin"].includes(process.platform))return {status:"SETUP_REQUIRED",changes,next_actions:["Use a supported Windows or Mac Launcher."]};
  assertTrust();
  const file=configPath();
  let original:string,config:Config;
  try{if(!lstatSync(file).isFile()||lstatSync(file).isSymbolicLink())throw Error();original=readFileSync(file,"utf8");config=JSON.parse(original);if(!config||typeof config!=="object"||Array.isArray(config))throw Error();}catch{return {status:"SETUP_REQUIRED",changes,next_actions:["Complete the official CodePilot Launcher setup first."]};}
  if(config.env&&(!Object.values(config.env).every(x=>typeof x==="string")||Array.isArray(config.env)))return {status:"BLOCKED",changes,next_actions:["Review invalid Launcher configuration."]};
  const settings={...config.env};
  const effective={...settings,...env};
  if(effective.BBC_WORKFLOW_MODE==="legacy")return {status:"BLOCKED",changes,next_actions:["Explicit Legacy mode is enabled; do not convert it automatically."]};
  const set=(key:string,value:string)=>{if(settings[key]!==value){settings[key]=value;changes.push(key);}effective[key]=value;};
  const native=discoverNativeProject(effective);
  if(native){set("BBC_ELP_PROJECT_ROOT",native);const dart=discoverDart(effective);if(dart)set("BBC_ELP_DART_PATH",dart);if(!nativeContract(effective))next_actions.push("Run the ELP repository's documented dependency setup and configure the actual Dart VM executable; no native validation receipt is created by Bootstrap.");}
  else if(!effective.BBC_ELP_NATIVE_VALIDATOR)next_actions.push("Locate or clone the authorized ELP repository, then run Bootstrap again. Do not substitute Kit validation.");
  const base=effective.BBC_WORKFLOW_COORDINATOR_URL;
  let enrollment:Awaited<ReturnType<typeof enrollIfNeeded>>|undefined;
  if(base){
    set("BBC_WORKFLOW_COORDINATOR_URL",base);set("BBC_WORKFLOW_REQUIRE_COORDINATOR","1");set("BBC_WORKFLOW_MODE","coordinator");
    if(!effective.BBC_WORKFLOW_ARTIFACT_DIRECTORY)set("BBC_WORKFLOW_ARTIFACT_DIRECTORY",join(homedir(),".codepilot-mcp","bbc-artifacts"));
    const existing=env.BBC_WORKFLOW_WORKER_TOKEN??stored(effective);
    const encryptedFile=process.platform==="win32"?join(effective.LOCALAPPDATA??join(homedir(),"AppData","Local"),"CodePilotMCP","secrets","bbc-worker.xml"):undefined;
    if(!existing&&encryptedFile&&existsSync(encryptedFile))return {status:"BLOCKED",changes:[],next_actions:["Existing Worker credential cannot be opened; restore the original Windows user/DPAPI context. No new Worker was registered."]};
    // Never invoke enrollment without a healthy, compatible central service.
    let healthy=false;
    try{const cfg=remoteConfig({BBC_WORKFLOW_COORDINATOR_URL:base,BBC_WORKFLOW_WORKER_ID:"bootstrap-probe",BBC_WORKFLOW_WORKER_TOKEN:"probe-not-a-credential"});if(cfg){const r=await fetch(cfg.baseUrl+"/readyz",{redirect:"error",signal:AbortSignal.timeout(5000)});const v=await r.json() as {status?:string;schema_version?:number;maintenance_protocol?:number};healthy=r.ok&&v.status==="ready"&&v.schema_version===4&&v.maintenance_protocol===2;}}catch{}
    if(healthy){
      // Provider is an explicitly configured local executable. No admin secret is passed or discovered.
      enrollment=await enrollIfNeeded({base,id:effective.BBC_WORKFLOW_WORKER_ID,existing,provider:settings.BBC_WORKER_ENROLLMENT_PROVIDER??(settings.BBC_WORKER_ENROLLMENT_SSH_HOST&&settings.BBC_WORKER_ENROLLMENT_SSH_IDENTITY?"approved-ssh":undefined),issue:(p,i)=>issueProvider(p,i,{...effective,BBC_WORKER_ENROLLMENT_SSH_HOST:settings.BBC_WORKER_ENROLLMENT_SSH_HOST,BBC_WORKER_ENROLLMENT_SSH_IDENTITY:settings.BBC_WORKER_ENROLLMENT_SSH_IDENTITY}),verify:(b,i,c,strict)=>verifyEnrollment(b,i,c,fetch,strict),save:v=>saveNew(v,effective),assertTrust});
      if("reason" in enrollment)next_actions.push(enrollment.reason==="ADMIN_ENROLLMENT_PROVIDER_REQUIRED"?"ADMIN_ENROLLMENT_PROVIDER_REQUIRED: an authorized administrator must delegate a scoped BBC Worker enrollment provider or provision the independent Worker credential once.":enrollment.reason);
      else set("BBC_WORKFLOW_WORKER_ID",enrollment.worker_id);
    }else next_actions.push("Restore the configured Coordinator connection and verify schema 3 before enrollment.");
  }else next_actions.push("Configure the approved Coordinator URL and SSH tunnel using the platform guide.");
  // Preserve unrelated fields and refuse concurrent edits; no config writes with secrets.
  if(changes.length){
    assertTrust();
    if(readFileSync(file,"utf8")!==original)return {status:"BLOCKED",changes:[],next_actions:["Launcher configuration changed concurrently; inspect and rerun. Existing credential is not overwritten."]};
    const tmp=file+"."+randomUUID()+".tmp";
    try{writeFileSync(tmp,JSON.stringify({...config,env:settings},null,2)+"\n",{flag:"wx",mode:0o600});renameSync(tmp,file);}finally{try{unlinkSync(tmp);}catch{}}
  }
  for(const key of keys)if(settings[key]!==undefined)env[key]=settings[key];
  if(enrollment&&!("reason" in enrollment))env.BBC_WORKFLOW_WORKER_TOKEN=enrollment.credential;
  return result(next_actions.length?"SETUP_REQUIRED":"PREPARED");
}


// Serialize local initialization: multiple chats must not issue competing Workers.
export async function autoBootstrap(assertTrust:()=>void,env:NodeJS.ProcessEnv=process.env):Promise<Result>{
  assertTrust();
  const lock=configPath()+".bbc-bootstrap.lock";
  let fd:number;
  try{fd=openSync(lock,"wx",0o600);}catch{return {status:"BLOCKED",changes:[],next_actions:["Bootstrap lock unavailable. Check whether another initialization is running; inspect a stale lock locally before removal."]};}
  try{return await autoBootstrapUnlocked(assertTrust,env);}
  catch{return {status:"BLOCKED",changes:[],next_actions:["Bootstrap did not complete; inspect the local configuration and OS secret store through the approved setup guide. Do not retry enrollment blindly."]};}
  finally{closeSync(fd);try{unlinkSync(lock);}catch{}}
}

// Actual ELP VM validation, not the bundled JS/Python Kit. No server writes here.
export function validateNativeArtifacts(env:NodeJS.ProcessEnv,subtitle:string,learning:string){
  const root=discoverNativeProject(env),dart=discoverDart(env);
  if(!root||!dart||!existsSync(join(root,".dart_tool","package_config.json")))throw Error("BBC_ELP_NATIVE_ENGINE_NOT_READY");
  const srt=readFileSync(subtitle),doc=readFileSync(learning);
  if(srt.length>16*1024*1024||doc.length>16*1024*1024)throw Error("BBC_NATIVE_INPUT_LIMIT");
  const output=run(dart,["--packages="+join(root,".dart_tool","package_config.json"),join(root,"tool","chatgpt_learning_kit","engine_vm.dart")],env,JSON.stringify({action:"validate",srtBase64:srt.toString("base64"),documentBase64:doc.toString("base64")}),120000);
  let report;
  try{report=JSON.parse(output.stdout??"");}catch{throw Error("BBC_ELP_NATIVE_VALIDATION_FAILED");}
  const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
  if(output.status!==0||report.ok!==true||report.result?.kitVersion!=="chatgpt-learning-kit-v1"||report.result?.sha256!==sha(doc)||report.result?.source?.originalBytesHash!==sha(srt))throw Error("BBC_ELP_NATIVE_VALIDATION_FAILED");
  return {status:"PASSED",engine:"ELP Dart VM",subtitle_sha256:sha(srt),learning_content_sha256:sha(doc),report:report.result};
}
