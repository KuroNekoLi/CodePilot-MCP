import { resolve } from "node:path";
import { createCoordinatorServer } from "./server.js";
import { createFirebaseServiceAccountTokenProvider } from "./firebase-service-account.js";
import type { BbcFirebaseTarget } from "../workflows/bbc-firebase-sync.js";

const dataDirectory=resolve(process.env.WORKFLOW_COORDINATOR_DATA_DIR??".workflow-coordinator-data");
const adminToken=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN??"";
if(adminToken.length<32)throw new Error("WORKFLOW_COORDINATOR_ADMIN_TOKEN_MISSING_OR_TOO_SHORT");
const port=Number(process.env.WORKFLOW_COORDINATOR_PORT??8080);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error("WORKFLOW_COORDINATOR_PORT_INVALID");
const targetVars=[process.env.COORDINATOR_FIREBASE_PROJECT,process.env.COORDINATOR_FIREBASE_BUCKET,process.env.COORDINATOR_FIREBASE_OWNER_UID];
const publisherConfigured=targetVars.every(value=>typeof value==="string"&&value.length>0);
const serviceAccountFile=process.env.COORDINATOR_FIREBASE_SERVICE_ACCOUNT_FILE;
const serviceAccountToken=publisherConfigured&&serviceAccountFile?createFirebaseServiceAccountTokenProvider({credentialFile:resolve(serviceAccountFile),expectedProject:targetVars[0]!}):undefined;
const firebaseTarget:BbcFirebaseTarget|undefined=publisherConfigured?{project:targetVars[0]!,bucket:targetVars[1]!,uid:targetVars[2]!,
  ...(process.env.COORDINATOR_FIREBASE_FIRESTORE_BASE?{firestoreBase:process.env.COORDINATOR_FIREBASE_FIRESTORE_BASE}:{}),
  ...(process.env.COORDINATOR_FIREBASE_STORAGE_BASE?{storageBase:process.env.COORDINATOR_FIREBASE_STORAGE_BASE}:{}),
  ...(process.env.COORDINATOR_FIREBASE_STORAGE_API_BASE?{storageApiBase:process.env.COORDINATOR_FIREBASE_STORAGE_API_BASE}:{}),
  ...(process.env.COORDINATOR_FIREBASE_STORAGE_UPLOAD_BASE?{storageUploadBase:process.env.COORDINATOR_FIREBASE_STORAGE_UPLOAD_BASE}:{})}:undefined;
const elpSyncProtocolRaw=process.env.COORDINATOR_ELP_SYNC_PROTOCOL??"2";
if(elpSyncProtocolRaw!=="2"&&elpSyncProtocolRaw!=="3")throw new Error("Invalid COORDINATOR_ELP_SYNC_PROTOCOL");
const elpSyncProtocol:2|3=elpSyncProtocolRaw==="3"?3:2;
const nativeEnv=["MUSE_NATIVE_PYTHON","MUSE_NATIVE_WRAPPER","MUSE_NATIVE_BUNDLE","MUSE_NATIVE_MANIFEST_SHA256","MUSE_NATIVE_DART"].map(name=>process.env[name]);
if(nativeEnv.some(Boolean)&&!nativeEnv.every(Boolean))throw Error("COORDINATOR_NATIVE_CONFIG_INCOMPLETE");
const server=createCoordinatorServer({
  ...(nativeEnv.every(Boolean)?{museNativeValidator:{python:nativeEnv[0]!,wrapper:nativeEnv[1]!,bundle:nativeEnv[2]!,manifestSha256:nativeEnv[3]!,dart:nativeEnv[4]!}}:{}),databasePath:resolve(dataDirectory,"coordinator.sqlite3"),artifactDirectory:resolve(dataDirectory,"artifacts"),adminToken,
  ...(process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN?{dashboardToken:process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN}:{}),
  ...(process.env.WORKFLOW_COORDINATOR_MIGRATION_TOKEN?{migrationToken:process.env.WORKFLOW_COORDINATOR_MIGRATION_TOKEN}:{}),
  maxArtifactBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_BYTES??256*1024*1024),
  maxArtifactStorageBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES??8*1024*1024*1024),
  maxConcurrentUploads:Number(process.env.WORKFLOW_COORDINATOR_MAX_CONCURRENT_UPLOADS??4),
  ...(firebaseTarget?{firebasePublisher:{target:firebaseTarget,catalogProtocol:elpSyncProtocol,publisherId:process.env.COORDINATOR_FIREBASE_PUBLISHER_ID??"coordinator-server",credentialProvider:()=>{
    if(serviceAccountToken)return serviceAccountToken();
    const token=process.env.COORDINATOR_FIREBASE_ACCESS_TOKEN;if(!token||/\s/.test(token))throw new Error("COORDINATOR_SERVER_PUBLISHER_CREDENTIAL_UNAVAILABLE");return token;
  }}}:{})});
server.listen(port,"0.0.0.0",()=>console.log(JSON.stringify({event:"coordinator_started",port,schema_version:4,maintenance_protocol:2})));
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>server.close(()=>process.exit(0)));
