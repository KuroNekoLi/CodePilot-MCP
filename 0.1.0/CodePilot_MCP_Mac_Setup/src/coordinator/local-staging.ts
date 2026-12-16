import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { BBC_SKILL_CONTRACT } from "./bbc-skill-contract.js";
import { commandDigest } from "./schedule-policy.js";
import { createCoordinatorServer } from "./server.js";
import { p41Scope, P41_BASE, P41_COORDINATOR_PORT } from "./staging-scope.js";

export function localStagingManifest(instanceId:string) {
  const scope=p41Scope(instanceId);
  return {version:1,instanceId,queue:instanceId+"-queue",volume:instanceId+"-volume",
    endpoint:"http://127.0.0.1:"+P41_COORDINATOR_PORT,workerRuntime:instanceId+"-windows-worker",
    database:"coordinator.sqlite3",artifacts:"artifacts",privateStaging:"private-staging",codexHome:"codex-home",
    scope,wake:"08:00 Asia/Taipei",targetCount:1,remotePublisher:"disabled",liveProvider:"awaiting-owner",
  } as const;
}

export function localStagingRoot(instanceId:string,initialize=false) {
  const {scope}=localStagingManifest(instanceId);
  return {scope,epoch:instanceId,initialize,contract:{repositoryRevision:P41_BASE,contractDigest:commandDigest(localStagingManifest(instanceId)),
    schemaVersion:6,workerContract:"p41-local-windows",publisherContract:"p41-disabled",catalogProtocol:3 as const,
    qualityPolicyDigest:commandDigest("bbc-quality-v3"),validatorDigest:commandDigest("elp-kit-portable-qualification"),
    kitDigest:BBC_SKILL_CONTRACT.kitManifestSha256}};
}

/** Dedicated entry point. No environment-derived URL, database, credentials, or publisher. */
export function createLocalStagingCoordinator(manifest:ReturnType<typeof localStagingManifest>,directory:string,adminToken:string) {
  if(commandDigest(manifest)!==commandDigest(localStagingManifest(manifest.instanceId))||
    !isAbsolute(directory)||basename(directory)!==manifest.instanceId||realpathSync(directory)!==resolve(directory)||
    !/^[A-Za-z0-9_-]{43,128}$/.test(adminToken))
    throw Error("STAGING_SCOPE_MISMATCH");
  const artifactDirectory=join(directory,manifest.artifacts);
  mkdirSync(artifactDirectory,{mode:0o700,recursive:true});
  if(realpathSync(artifactDirectory)!==artifactDirectory)throw Error("STAGING_SCOPE_MISMATCH");
  const databasePath=join(directory,manifest.database);
  for(const path of [databasePath,databasePath+"-wal",databasePath+"-shm",databasePath+"-journal"]) {
    const info=lstatSync(path,{throwIfNoEntry:false});
    if(info&&(!info.isFile()||info.nlink!==1||realpathSync(path)!==path))throw Error("STAGING_SCOPE_MISMATCH");
  }
  const server=createCoordinatorServer({databasePath,artifactDirectory,adminToken,schedulerRoot:localStagingRoot(manifest.instanceId,true)});
  return {server,listen:()=>server.listen(P41_COORDINATOR_PORT,"127.0.0.1")};
}
