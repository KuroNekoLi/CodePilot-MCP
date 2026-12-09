import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeContract } from "./bbc-bootstrap.js";
import { remoteConfig } from "../coordinator/bbc-client.js";

type Check = { name:string; ok:boolean; remediation:string; optional?:boolean };
const setupGuide = "docs/WINDOWS_BBC_SYNC_GUIDE.md";
const macGuide = "docs/BBC_COORDINATOR_TUNNEL.md";
const legacy = (env:NodeJS.ProcessEnv) => env.BBC_WORKFLOW_MODE==="legacy" && !env.BBC_WORKFLOW_COORDINATOR_URL && env.BBC_WORKFLOW_REQUIRE_COORDINATOR!=="1";
export async function bbcPreflight(env:NodeJS.ProcessEnv=process.env, platform=process.platform, probe=(command:string,args:string[])=>spawnSync(command,args,{env,timeout:4000,windowsHide:true,stdio:"ignore"}).status===0, request=fetch) {
  const checks:Check[]=[];
  const add=(name:string,ok:boolean,remediation:string,optional=false)=>checks.push({name,ok,remediation,optional});
  const guide=platform==="win32"?setupGuide:macGuide;
  const result=(status:"READY"|"SETUP_REQUIRED"|"UPDATE_REQUIRED"|"BLOCKED",extra:Record<string,unknown>={})=>({status,platform,authority:"vps-coordinator",runtime_protocol:4,maintenance_protocol:2,runtime_root:fileURLToPath(new URL("../../",import.meta.url)),guide,checks,next_actions:checks.filter(x=>!x.ok).map(x=>x.remediation),...extra});
  if(legacy(env))return {...result("READY"),authority:"legacy-explicit"};
  if(Number(process.versions.node.split(".")[0])<22){add("node",false,"Update Node.js to 22+ using the official installer.");return result("UPDATE_REQUIRED");}
  if(!["darwin","win32","linux"].includes(platform)){add("platform",false,"Use a supported Mac or Windows Runtime.");return result("BLOCKED");}
  const tool=(name:string,command:string,args:string[],hint:string,optional=false)=>add(name,probe(command,args),hint,optional);
  tool("yt-dlp",env.YT_DLP_PATH??"yt-dlp",["--version"],"Install yt-dlp from its official releases or official package instructions.");
  tool("ffmpeg",env.FFMPEG_PATH??"ffmpeg",["-version"],"Install FFmpeg from an official linked build and make it available to Gateway.");
  tool("ffprobe",env.FFPROBE_PATH??"ffprobe",["-version"],"Install ffprobe together with FFmpeg.");
  const python=env.PYTHON_PATH??(platform==="win32"?"python":"python3");
  tool("python",python,["--version"],"Install Python from python.org.");
  const kit=fileURLToPath(new URL("../../skills/learning-content/chatgpt-learning-kit/learning_kit.py",import.meta.url));
  add("elp_kit",probe(python,[kit,"--help"]),"Repair the bundled ELP Kit and its Node/Python prerequisites.");
  const whisper=env.BBC_WHISPER_PATH??"whisper-cli";
  tool("whisper",whisper,["--help"],"Install a supported Whisper runtime; configure BBC_WHISPER_PATH if not on PATH.",true);
  const model=env.BBC_WHISPER_MODEL??(platform==="darwin"?join(homedir(),"Library","Caches","whispercpp_models"):undefined);
  let modelOk=false;
  try{if(model){const st=lstatSync(model);modelOk=st.isFile()?st.size>0:st.isDirectory()&&readdirSync(model).some(n=>/\.bin$/i.test(n)&&lstatSync(join(model,n)).size>0);}}catch{}
  add("whisper_model",modelOk,"Configure BBC_WHISPER_MODEL to a verified locally installed compatible model; inspect official model provenance.",true);
  const validator=env.BBC_ELP_NATIVE_VALIDATOR;
  add("elp_native_validator",Boolean((env.BBC_ELP_PROJECT_ROOT&&nativeContract(env))||(validator&&probe(validator,["--help"]))),"Run bootstrap to discover the real ELP Dart VM engine. Configure BBC_ELP_PROJECT_ROOT and Dart dependencies or an existing native validator. Tool detection is not job acceptance.",true);
  let rootOk=false,free=0;
  try{const root=env.BBC_WORKFLOW_ARTIFACT_DIRECTORY;if(root&&isAbsolute(root)){let existing=resolve(root);while(true){try{const st=lstatSync(existing);if(!st.isDirectory()||st.isSymbolicLink())break;accessSync(existing,constants.W_OK);const fs=statfsSync(existing);free=fs.bavail*fs.bsize;rootOk=free>=256*1024*1024;break;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")break;const parent=dirname(existing);if(parent===existing)break;existing=parent;}}}}catch{}
  add("artifact_storage",rootOk,"Configure an absolute writable BBC_WORKFLOW_ARTIFACT_DIRECTORY with adequate free space.");
  let config;
  try{config=remoteConfig(env);}catch(error){const code=error instanceof Error?error.message:"BBC_CONFIGURATION_INVALID";add("coordinator_configuration",false,"Read "+guide+"; configure the approved SSH forward, independent Worker ID and protected credential. Set BBC_WORKFLOW_REQUIRE_COORDINATOR=1. Never request secrets in chat.");return result(code==="BBC_COORDINATOR_CONFIGURATION_REQUIRED"||code==="BBC_COORDINATOR_WORKER_CREDENTIALS_REQUIRED"?"SETUP_REQUIRED":"BLOCKED",{code});}
  if(!config)return result("SETUP_REQUIRED");
  add("coordinator_configuration",true,"");
  let schema:number;
  try{
    const response=await request(config.baseUrl+"/readyz",{signal:AbortSignal.timeout(4000),redirect:"error"});
    if(!response.ok)throw Error();
    const ready=await response.json() as {status?:string;schema_version?:number;maintenance_protocol?:number};
    if(ready.status!=="ready"||!Number.isInteger(ready.schema_version))throw Error();
    schema=ready.schema_version!;
    if(ready.maintenance_protocol!==2){add("schema_compatibility",false,"Update Coordinator and Worker through coordinated V2 cutover.");return result("UPDATE_REQUIRED",{schema_version:schema});}
  }catch{add("coordinator_readiness",false,"Restore the approved SSH tunnel using "+guide+"; do not fall back to Legacy.");return result("BLOCKED");}
  add("coordinator_readiness",true,"");
  if(schema!==4){add("schema_compatibility",false,"Verify supported Coordinator schema and update the older component through the approved release process.");return result("UPDATE_REQUIRED",{schema_version:schema});}
  try{
    const response=await request(config.baseUrl+"/api/v1/workers/"+encodeURIComponent(config.workerId),{headers:{authorization:"Bearer "+config.token},signal:AbortSignal.timeout(4000),redirect:"error"});
    if(!response.ok)throw Error();
    const own=await response.json() as {worker_id:string;capabilities:string[];tool_capabilities?:string[]};
    if(own.worker_id!==config.workerId||!Array.isArray(own.capabilities))throw Error();
    // This DTO contains public capability names and a grant decision, never credentials.
    const worker_access={worker_id:own.worker_id,capabilities:own.capabilities,tool_capabilities:own.tool_capabilities??[],workflow_authorized:own.capabilities.includes("bbc.pipeline")};
    if(!worker_access.workflow_authorized){
      add("worker_authorization",false,"Missing central bbc.pipeline grant. Ask the authorized enrollment provider or Coordinator administrator to reconcile this Worker; do not self-escalate.");
      return result("BLOCKED",{schema_version:schema,worker_access,code:"BBC_PIPELINE_GRANT_REQUIRED"});
    }
    if(!Array.isArray(own.tool_capabilities))throw Error();
    add("worker_authorization",true,"");
    return result(checks.some(c=>!c.ok&&!c.optional)?"SETUP_REQUIRED":"READY",{schema_version:schema,worker_access,artifact_free_bytes:free,stage_tool_gaps:checks.filter(c=>c.optional&&!c.ok).map(c=>c.name),note:"Tool detection is not validation. Check job-stage tools before working; preserve checkpoint and release if unavailable."});
  }catch{add("worker_authorization",false,"Ask the authorized Coordinator administrator to verify this independent BBC Worker registration/credential; store only the Worker token locally via DPAPI/Keychain.");return result("BLOCKED",{schema_version:schema});}
}
