import { readFileSync } from "node:fs";
import { createMuseGateway } from "./gateway.js";

function required(name:string){const value=process.env[name]?.trim();if(!value)throw Error("MUSE_REQUIRED_SETTING_"+name);return value;}
const port=Number(process.env.MUSE_GATEWAY_PORT??8091);
if(!Number.isInteger(port)||port<1024||port>65535)throw Error("MUSE_GATEWAY_PORT_INVALID");
const writes=process.env.MUSE_ENABLE_LEASE_WRITES??"0";
if(writes!=="0"&&writes!=="1")throw Error("MUSE_GATEWAY_WRITES_INVALID");
const semantic=process.env.MUSE_SEMANTIC_ONLY??"0";
if(semantic!=="0"&&semantic!=="1")throw Error("MUSE_SEMANTIC_PROFILE_INVALID");
const gateway=createMuseGateway({
  coordinatorBase:required("MUSE_COORDINATOR_BASE"),
  workerId:required("MUSE_WORKER_ID"),
  workerCredential:readFileSync(required("MUSE_WORKER_CREDENTIAL_FILE"),"utf8").trim(),
  clientKeySha256:readFileSync(required("MUSE_CLIENT_KEY_SHA256_FILE"),"utf8").trim(),
  allowedHost:required("MUSE_ALLOWED_HOST"),
  enableLeaseWrites:writes==="1",
  enablePipelineTools:process.env.MUSE_ENABLE_PIPELINE_TOOLS==="1",
  enableNativeValidation:process.env.MUSE_ENABLE_NATIVE_VALIDATION==="1",
  enablePublication:process.env.MUSE_ENABLE_PUBLICATION==="1",
  enableExecution:process.env.MUSE_ENABLE_EXECUTION==="1",
  enableCompletion:process.env.MUSE_ENABLE_COMPLETION==="1",
  semanticOnly:semantic==="1",
  ...(process.env.MUSE_SKILL_ROOT?{skillRoot:process.env.MUSE_SKILL_ROOT}:{}),
});
gateway.listen(port,process.env.MUSE_BIND_HOST??"127.0.0.1",()=>console.log(JSON.stringify({event:"muse_gateway_started",port,lease_writes_enabled:writes==="1"})));
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>gateway.close(()=>process.exit(0)));
