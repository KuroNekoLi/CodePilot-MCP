import {spawn,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {request as httpRequest} from "node:http";
import {request as httpsRequest} from "node:https";
import {existsSync,readFileSync,lstatSync} from "node:fs";
import {join,isAbsolute,resolve} from "node:path";
import {resolveVersionedSupervisor} from "./runtime-supervisor-bootstrap.mjs";
import {fileURLToPath,pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {loadConfig,platformPaths,runtimeEnvironment,secretCommand} from "./codepilot.mjs";

const fail=code=>{throw Error(code);};
const own=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
const validPort=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
export function validateLocalConfig(value,platform=process.platform){
  if(!["win32","darwin"].includes(platform))fail("MUSE_LOCAL_PLATFORM_REQUIRED");
  const device=platform==="win32"?"windows":"mac";
  if(!own(value,["version","workerId","publicHost","port","relay"])||value.version!==1||
    typeof value.workerId!=="string"||!new RegExp("^muse-local-"+device+"(-[a-z0-9-]{1,40})?$").test(value.workerId)||
    typeof value.publicHost!=="string"||!(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/).test(value.publicHost)||
    !validPort(value.port))fail("MUSE_LOCAL_CONFIG_INVALID");
  if(value.relay!==undefined){
    const x=value.relay;
    if(!own(x,["target","identityFile","remotePort"])||typeof x.target!=="string"||!(/^[a-z_][a-z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/).test(x.target)||
      typeof x.identityFile!=="string"||!(platform==="win32"?/^[A-Za-z]:[\\/]/.test(x.identityFile):isAbsolute(x.identityFile))||/[\r\n\0]/.test(x.identityFile)||!validPort(x.remotePort))fail("MUSE_LOCAL_RELAY_CONFIG_INVALID");
  }
  return value;
}
export function relayArgs(config,platform=process.platform){
  validateLocalConfig(config,platform);
  if(!config.relay)fail("MUSE_LOCAL_RELAY_NOT_CONFIGURED");
  return ["-F",platform==="win32"?"NUL":"/dev/null","-N","-T","-i",config.relay.identityFile,"-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","StrictHostKeyChecking=yes","-o","ExitOnForwardFailure=yes","-o","ServerAliveInterval=20","-o","ServerAliveCountMax=3","-R","127.0.0.1:"+config.relay.remotePort+":127.0.0.1:"+config.port,config.relay.target];
}
export async function superviseRelay({spawnChild=spawn,args,platform=process.platform,wait=delay,stopped=()=>false,log=()=>{},onChild=()=>{}}){
  let backoff=1000;
  while(!stopped()){
    let child;
    try{child=spawnChild(platform==="win32"?"ssh.exe":"/usr/bin/ssh",args,{windowsHide:true,stdio:"ignore"});}
    catch{child=undefined;}
    if(child){
      onChild(child);
      await new Promise(resolve=>{let done=false;const finish=value=>{if(done)return;done=true;resolve(value);};child.once("error",()=>finish("error"));child.once("exit",code=>finish(code??"exit"));});
      onChild(undefined);
      if(stopped())break;
      log("MUSE_LOCAL_RELAY_RECONNECT");
    }
    if(stopped())break;
    await wait(backoff);backoff=Math.min(backoff*2,30000);
  }
}
function loadLocal(paths){
  const file=join(paths.configDir,"muse-local-runtime.json");
  const st=lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.size>4096)fail("MUSE_LOCAL_CONFIG_FILE_INVALID");
  return validateLocalConfig(JSON.parse(readFileSync(file,"utf8")));
}
function loadPrivate(kind){
  const c=secretCommand("load",kind);
  const result=spawnSync(c.command,c.args,{encoding:"utf8",timeout:120000,maxBuffer:4096,windowsHide:true,stdio:["ignore","pipe","ignore"]});
  const value=result.stdout?.trim();
  if(result.status!==0||!(/^[A-Za-z0-9_-]{40,64}$/).test(value??""))fail("MUSE_LOCAL_PRIVATE_SETTING_REQUIRED");
  return value;
}
export function restartAllowed(status){
  const workers=status?.workers;
  return status?.maintenance_protocol===2&&status?.global?.admission==="OPEN"&&Array.isArray(workers)&&workers.length===1&&workers[0].effective_admission==="OPEN"&&workers[0].leases?.drained===true&&workers[0].leases?.live_count===0&&workers[0].leases?.unresolved_publisher===0;
}
function authorizeSupervisor(paths){
  if(process.platform!=="win32"||!process.connected||typeof process.send!=="function")fail("MUSE_LOCAL_SUPERVISOR_REQUIRED");
  const path=join(paths.configDir,"muse-windows-supervisor.json"),st=lstatSync(path);
  if(!st.isFile()||st.isSymbolicLink()||st.size>4096)fail("MUSE_LOCAL_SUPERVISOR_INVALID");
  const policy=JSON.parse(readFileSync(path,"utf8"));
  if(policy.schema!==1||policy.enabled!==true)fail("MUSE_LOCAL_SUPERVISOR_DISABLED");
  const selected=resolveVersionedSupervisor();
  if(resolve(selected.root)!==resolve(fileURLToPath(new URL("../",import.meta.url))))fail("MUSE_LOCAL_SUPERVISOR_RELEASE_MISMATCH");
}
export async function main(args=process.argv.slice(2)){
  if(args.length!==1)fail("MUSE_LOCAL_USAGE: save-worker | save-connector | preflight | start");
  const action=args[0];
  if(action==="save-worker"||action==="save-connector"){
    if(!process.stdin.isTTY)fail("MUSE_LOCAL_OWNER_TERMINAL_REQUIRED");
    const c=secretCommand("save",action==="save-worker"?"muse-local-worker":"muse-local-connector");
    const r=spawnSync(c.command,c.args,{stdio:"inherit",windowsHide:true});
    if(r.status!==0)fail("MUSE_LOCAL_PRIVATE_SAVE_FAILED");
    return;
  }
  if(!["start","preflight","supervised-start","probe"].includes(action))fail("MUSE_LOCAL_USAGE");
  const paths=platformPaths(),config=loadLocal(paths),supervised=action==="supervised-start";
  if(supervised)authorizeSupervisor(paths);
  const env=runtimeEnvironment(loadConfig(paths,false));
  const base=new URL(env.BBC_WORKFLOW_COORDINATOR_URL??"");
  if(base.protocol!=="http:"||base.hostname!=="127.0.0.1"||base.port!=="18092"||base.pathname!=="/"||base.username||base.password||base.search||base.hash)fail("MUSE_LOCAL_PRODUCTION_TUNNEL_REQUIRED");
  const workerCredential=loadPrivate("muse-local-worker"),key=loadPrivate("muse-local-connector");
  const clientKeySha256=createHash("sha256").update(key).digest("hex");
  if(createHash("sha256").update(workerCredential).digest("hex")===clientKeySha256)fail("MUSE_CREDENTIALS_MUST_BE_DISTINCT");
  const {bbcPreflight}=await import("../dist/workflows/bbc-preflight.js");
  const readiness=await bbcPreflight({...env,BBC_WORKFLOW_WORKER_ID:config.workerId,BBC_WORKFLOW_WORKER_TOKEN:workerCredential,BBC_WORKFLOW_REQUIRE_COORDINATOR:"1"});
  console.log(JSON.stringify({status:readiness.status,device:process.platform,worker_id:config.workerId,checks:readiness.checks?.map(c=>({name:c.name,ok:c.ok,optional:c.optional??false}))}));
  if(readiness.status!=="READY")fail("MUSE_LOCAL_PREFLIGHT_BLOCKED");
  if(action==="preflight")return;
  if(action==="probe"){
    const version="2025-03-26";
    for(const [endpoint,url] of [["local","http://127.0.0.1:"+config.port+"/mcp"],["https","https://"+config.publicHost+"/mcp"]]){
      let serial=0;
      const rpc=async(method,params)=>{
        const body=JSON.stringify({jsonrpc:"2.0",id:++serial,method,params});
        const data=await new Promise((resolve,reject)=>{
          const request=url.startsWith("https:")?httpsRequest:httpRequest;
          const req=request(url,{method:"POST",headers:{host:config.publicHost,authorization:"Bearer "+key,accept:"application/json, text/event-stream","content-type":"application/json","content-length":Buffer.byteLength(body),"mcp-protocol-version":version}},res=>{
            if(res.statusCode!==200){res.resume();reject(Error("MUSE_LOCAL_PROBE_HTTP_"+res.statusCode));return;}
            const chunks=[];let size=0;
            res.on("data",chunk=>{size+=chunk.length;if(size>1024*1024){res.destroy();reject(Error("MUSE_LOCAL_PROBE_RESPONSE_TOO_LARGE"));}else chunks.push(chunk);});
            res.on("error",reject);
            res.on("end",()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));}catch{reject(Error("MUSE_LOCAL_PROBE_RESPONSE_INVALID"));}});
          });
          req.setTimeout(10000,()=>req.destroy(Error("MUSE_LOCAL_PROBE_TIMEOUT")));
          req.on("error",reject);req.end(body);
        });
        if(data.error||!data.result||data.result.isError)fail("MUSE_LOCAL_PROBE_RPC_FAILED");
        return data.result;
      };
      const init=await rpc("initialize",{protocolVersion:version,capabilities:{},clientInfo:{name:"codepilot-owner-probe",version:"1"}});
      const list=await rpc("tools/list",{});
      const worker=await rpc("tools/call",{name:"yt_worker_status",arguments:{}});
      if(init.protocolVersion!==version||!list.tools?.some(t=>t.name==="yt_worker_status")||worker.structuredContent?.worker_id!==config.workerId)fail("MUSE_LOCAL_PROBE_IDENTITY_MISMATCH");
      console.log(JSON.stringify({endpoint,status:"PASS",worker_id:config.workerId,tools:list.tools.length,protocol:version}));
    }
    return;
  }
  if(!supervised&&!process.stdin.isTTY)fail("MUSE_LOCAL_OWNER_TERMINAL_REQUIRED");
  // Only trusted launcher configuration, never the old worker credential, is copied into process.env.
  for(const [k,v] of Object.entries(env))if(v!==undefined&&!/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(k))process.env[k]=v;
  const {createMuseGateway}=await import("../dist/muse/gateway.js");
  const gateway=createMuseGateway({coordinatorBase:base.href,workerId:config.workerId,workerCredential,clientKeySha256,allowedHost:config.publicHost,skillRoot:fileURLToPath(new URL("../",import.meta.url)),enableLeaseWrites:true,enablePipelineTools:true,enableExecution:true,enableCompletion:true,localRuntime:true});
  let relay,stopping=false;
  const stop=()=>{if(stopping)return;stopping=true;if(relay&&!relay.killed)relay.kill("SIGTERM");gateway.close(()=>process.exit(process.exitCode??0));};
  process.once("SIGINT",stop);process.once("SIGTERM",stop);
  if(supervised){
    let preparing=false;
    process.once("disconnect",stop);
    process.on("message",async msg=>{
      if(msg?.type!=="prepare-restart"||preparing||stopping)return;
      preparing=true;
      if(!gateway.tryPauseForRestart()){preparing=false;process.send?.({type:"deferred"});return;}
      try{
        const response=await fetch(new URL("/api/v2/maintenance/status",base),{redirect:"error",signal:AbortSignal.timeout(8000),headers:{authorization:"Bearer "+workerCredential,"x-maintenance-protocol":"2"}});
        if(!response.ok||!restartAllowed(await response.json()))throw Error("MUSE_LOCAL_RESTART_NOT_DRAINED");
        process.send?.({type:"drained"});stop();
      }catch{gateway.resumeAfterDeferredRestart();process.send?.({type:"deferred"});}
      finally{preparing=false;}
    });
  }
  await new Promise((resolve,reject)=>{gateway.once("error",reject);gateway.listen(config.port,"127.0.0.1",resolve);});
  if(supervised)process.send?.({type:"ready",worker_id:config.workerId});
  console.log(JSON.stringify({status:"LOCAL_GATEWAY_READY",port:config.port,worker_id:config.workerId,profile:"local-runtime",relay_configured:Boolean(config.relay)}));
  if(config.relay){
    if(!existsSync(config.relay.identityFile)){stop();fail("MUSE_LOCAL_RELAY_IDENTITY_MISSING");}
    void superviseRelay({args:relayArgs(config),stopped:()=>stopping,log:code=>console.error(code),onChild:child=>{relay=child;}});
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(e=>{console.error(/^MUSE_[A-Z0-9_]+$/.test(e?.message??"")?e.message:"MUSE_LOCAL_RUNTIME_FAILED");process.exitCode=1;if(process.connected)process.disconnect();});
