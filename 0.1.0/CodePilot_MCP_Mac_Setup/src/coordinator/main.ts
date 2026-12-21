import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createCoordinatorServer } from "./server.js";
import type { BbcFirebaseTarget } from "../publisher/contract.js";

const dataDirectory=resolve(process.env.WORKFLOW_COORDINATOR_DATA_DIR??".workflow-coordinator-data");
const adminToken=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN??"";
if(adminToken.length<32)throw new Error("WORKFLOW_COORDINATOR_ADMIN_TOKEN_MISSING_OR_TOO_SHORT");
const port=Number(process.env.WORKFLOW_COORDINATOR_PORT??8080);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error("WORKFLOW_COORDINATOR_PORT_INVALID");
const targetVars=[process.env.COORDINATOR_PUBLISHER_PROJECT??process.env.COORDINATOR_FIREBASE_PROJECT,process.env.COORDINATOR_PUBLISHER_BUCKET??process.env.COORDINATOR_FIREBASE_BUCKET,process.env.COORDINATOR_PUBLISHER_OWNER_UID??process.env.COORDINATOR_FIREBASE_OWNER_UID];
const publisherConfigured=targetVars.every(value=>typeof value==="string"&&value.length>0);
const publisherTarget:BbcFirebaseTarget|undefined=publisherConfigured?{project:targetVars[0]!,bucket:targetVars[1]!,uid:targetVars[2]!,
  ...(process.env.PUBLISHER_FIREBASE_FIRESTORE_BASE?{firestoreBase:process.env.PUBLISHER_FIREBASE_FIRESTORE_BASE}:{}),
  ...(process.env.PUBLISHER_FIREBASE_STORAGE_BASE?{storageBase:process.env.PUBLISHER_FIREBASE_STORAGE_BASE}:{}),
  ...(process.env.PUBLISHER_FIREBASE_STORAGE_API_BASE?{storageApiBase:process.env.PUBLISHER_FIREBASE_STORAGE_API_BASE}:{}),
  ...(process.env.PUBLISHER_FIREBASE_STORAGE_UPLOAD_BASE?{storageUploadBase:process.env.PUBLISHER_FIREBASE_STORAGE_UPLOAD_BASE}:{})}:undefined;
const publisherTokenFile=process.env.WORKFLOW_COORDINATOR_PUBLISHER_TOKEN_FILE;
const publisherTokenInline=process.env.WORKFLOW_COORDINATOR_PUBLISHER_TOKEN;
if(publisherTokenInline&&publisherTokenFile)throw Error("COORDINATOR_PUBLISHER_TOKEN_CONFIG_CONFLICT");
const publisherToken=publisherTokenFile?readFileSync(resolve(publisherTokenFile),"utf8").trim():publisherTokenInline;
const nativeEnv=["MUSE_NATIVE_PYTHON","MUSE_NATIVE_WRAPPER","MUSE_NATIVE_BUNDLE","MUSE_NATIVE_MANIFEST_SHA256","MUSE_NATIVE_DART"].map(name=>process.env[name]);
if(nativeEnv.some(Boolean)&&!nativeEnv.every(Boolean))throw Error("COORDINATOR_NATIVE_CONFIG_INCOMPLETE");
const publisherProjectionRequiredRaw=process.env.ELP_PUBLISHER_PROJECTION_REQUIRED??"false";
if(!["true","false"].includes(publisherProjectionRequiredRaw))throw Error("CONTENT_PROJECTION_CONFIG_INVALID");
const publisherProjectionRequired=publisherProjectionRequiredRaw==="true";
const publisherProjectionCanaryMaterialId=process.env.ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID||undefined;
if((process.env.ELP_PRIVATE_PROJECTION_MODE??"off")!=="off"||(publisherProjectionRequired&&!publisherConfigured))throw Error("CONTENT_PROJECTION_AUTHORITY_CONFLICT");
const contentSourceFile=process.env.COORDINATOR_AUTHENTIC_SOURCE_CONFIG_FILE;
const server=createCoordinatorServer({
  originalGenerationEnabled:process.env.COORDINATOR_ORIGINAL_GENERATION_ENABLED==="true",
  originalTextReserveCents:Number(process.env.COORDINATOR_ORIGINAL_TEXT_RESERVE_CENTS??0),
  ...(process.env.COORDINATOR_ORIGINAL_PRODUCTION_WORKER_ID?{originalProductionWorkerId:process.env.COORDINATOR_ORIGINAL_PRODUCTION_WORKER_ID}:{}),
  ...(contentSourceFile?{authenticSources:JSON.parse(readFileSync(resolve(contentSourceFile),"utf8"))}:{}),
  contentPublicationEnabled:process.env.COORDINATOR_CONTENT_PUBLICATION_ENABLED!=="false",
  publisherProjectionRequired,
  ...(process.env.COORDINATOR_UNIFIED_CONTENT_CANARY_MATERIAL_ID?{unifiedContentCanaryMaterialId:process.env.COORDINATOR_UNIFIED_CONTENT_CANARY_MATERIAL_ID}:{}),
  ...(publisherProjectionCanaryMaterialId?{publisherProjectionCanaryMaterialId}:{}),
  ...(nativeEnv.every(Boolean)?{museNativeValidator:{python:nativeEnv[0]!,wrapper:nativeEnv[1]!,bundle:nativeEnv[2]!,manifestSha256:nativeEnv[3]!,dart:nativeEnv[4]!}}:{}),databasePath:resolve(dataDirectory,"coordinator.sqlite3"),artifactDirectory:resolve(dataDirectory,"artifacts"),adminToken,
  ...(process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN?{dashboardToken:process.env.WORKFLOW_COORDINATOR_DASHBOARD_TOKEN}:{}),
  ...(process.env.WORKFLOW_COORDINATOR_MIGRATION_TOKEN?{migrationToken:process.env.WORKFLOW_COORDINATOR_MIGRATION_TOKEN}:{}),
  ...(publisherTarget?{publisherTarget}:{}),
  ...(publisherToken?{publisherToken}:{}),
  ...(process.env.WORKFLOW_FIREBASE_PUBLISHER_URL?{publisherBaseUrl:process.env.WORKFLOW_FIREBASE_PUBLISHER_URL}:{}),
  autonomousAutoPublishEnabled:process.env.COORDINATOR_AUTONOMOUS_PUBLISH_ENABLED==="true",
  ...(process.env.WORKFLOW_COORDINATOR_AUTONOMOUS_TIMER_MS!==undefined?{autonomousTimerIntervalMs:Number(process.env.WORKFLOW_COORDINATOR_AUTONOMOUS_TIMER_MS)}:{}),
  maxArtifactBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_BYTES??256*1024*1024),
  maxArtifactStorageBytes:Number(process.env.WORKFLOW_COORDINATOR_MAX_ARTIFACT_STORAGE_BYTES??8*1024*1024*1024),
  maxConcurrentUploads:Number(process.env.WORKFLOW_COORDINATOR_MAX_CONCURRENT_UPLOADS??4),
});
server.listen(port,"0.0.0.0",()=>console.log(JSON.stringify({event:"coordinator_started",port,schema_version:5,api_schema_version:4,maintenance_protocol:2,private_projection_mode:"off",publisher_projection_required:publisherProjectionRequired})));
for(const signal of ["SIGINT","SIGTERM"] as const)process.on(signal,()=>server.close(()=>process.exit(0)));
