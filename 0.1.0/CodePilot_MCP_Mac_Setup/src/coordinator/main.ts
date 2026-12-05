import { resolve } from "node:path";
import { createCoordinatorServer } from "./server.js";
import { createEmulatorBbcPublisher,createProductionBbcPublisher } from "./bbc-emulator-publisher.js";

const dataDirectory=resolve(process.env.WORKFLOW_COORDINATOR_DATA_DIR??".workflow-coordinator-data");
const adminToken=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN??"";
if(adminToken.length<32)throw new Error("WORKFLOW_COORDINATOR_ADMIN_TOKEN_MISSING_OR_TOO_SHORT");
const port=Number(process.env.WORKFLOW_COORDINATOR_PORT??8080);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error("WORKFLOW_COORDINATOR_PORT_INVALID");
// Default off; modes cannot overlap. Production requires an explicit owner
// and a deliberate acknowledgement of the ELP reader/writer cutover.
const production=process.env.WORKFLOW_COORDINATOR_PRODUCTION_PUBLISHER==="1";
if(production&&process.env.WORKFLOW_COORDINATOR_EMULATOR_PUBLISHER==="1")throw new Error("COORDINATOR_BBC_PUBLISHER_MODE_CONFLICT");
if(production&&process.env.WORKFLOW_COORDINATOR_ELP_IMMUTABLE_CUTOVER!=="confirmed")throw new Error("COORDINATOR_BBC_ELP_CUTOVER_REQUIRED");
const bbcPublisher=process.env.WORKFLOW_COORDINATOR_EMULATOR_PUBLISHER==="1"?createEmulatorBbcPublisher({
  target:{project:process.env.WORKFLOW_COORDINATOR_EMULATOR_PROJECT??"",bucket:process.env.WORKFLOW_COORDINATOR_EMULATOR_BUCKET??"",uid:process.env.WORKFLOW_COORDINATOR_EMULATOR_UID??""},
  firestore:process.env.WORKFLOW_COORDINATOR_EMULATOR_FIRESTORE_URL??"",storage:process.env.WORKFLOW_COORDINATOR_EMULATOR_STORAGE_URL??"",
}):production?createProductionBbcPublisher({
  enabled:true,target:{project:"english-learning-player-auth",bucket:"english-learning-player-auth.firebasestorage.app",uid:process.env.WORKFLOW_COORDINATOR_PRODUCTION_OWNER_UID??""},
}):undefined;
const server=createCoordinatorServer({databasePath:resolve(dataDirectory,"coordinator.sqlite3"),artifactDirectory:resolve(dataDirectory,"artifacts"),adminToken,
  ...(process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN?{dashboardToken:process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN}:{}),
  ...(bbcPublisher?{bbcPublisher}:{}),
  maxArtifactBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_BYTES??20*1024*1024),
  maxConcurrentUploads:Number(process.env.WORKFLOW_COORDINATOR_MAX_CONCURRENT_UPLOADS??4),
  maxArtifactStorageBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES??1024*1024*1024)});
server.listen(port,"0.0.0.0",()=>console.log(JSON.stringify({event:"coordinator_started",port,schema_version:2})));
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>server.close(()=>process.exit(0)));
