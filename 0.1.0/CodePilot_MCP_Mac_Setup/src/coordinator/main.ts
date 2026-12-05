import { resolve } from "node:path";
import { createCoordinatorServer } from "./server.js";

const dataDirectory=resolve(process.env.WORKFLOW_COORDINATOR_DATA_DIR??".workflow-coordinator-data");
const adminToken=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN??"";
if(adminToken.length<32)throw new Error("WORKFLOW_COORDINATOR_ADMIN_TOKEN_MISSING_OR_TOO_SHORT");
const port=Number(process.env.WORKFLOW_COORDINATOR_PORT??8080);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error("WORKFLOW_COORDINATOR_PORT_INVALID");
const server=createCoordinatorServer({databasePath:resolve(dataDirectory,"coordinator.sqlite3"),artifactDirectory:resolve(dataDirectory,"artifacts"),adminToken,
  ...(process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN?{dashboardToken:process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN}:{}),
  maxArtifactBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_BYTES??20*1024*1024),
  maxArtifactStorageBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES??1024*1024*1024)});
server.listen(port,"0.0.0.0",()=>console.log(JSON.stringify({event:"coordinator_started",port,schema_version:2})));
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>server.close(()=>process.exit(0)));
