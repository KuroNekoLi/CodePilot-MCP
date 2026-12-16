import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { once } from "node:events";

const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const HEX=/^[a-f0-9]{64}$/;
async function physicalBytes(file,reason){
  const stat=await lstat(file);
  if(!stat.isFile()||stat.nlink!==1||await realpath(file)!==resolve(file))throw Error(reason);
  return readFile(file);
}

async function loadTrust(directory,args){
  const reason="BBC_STAGING_ACTIVATION_TRUST_REQUIRED";
  const grantPath=join(directory,"credentials","p415-live-grant.json");
  const grant=await lstat(grantPath).catch(error=>{if(error.code!=="ENOENT")throw error;});
  if(!args.length){if(grant)throw Error(reason);return;}
  if(process.execArgv.length||process.env.NODE_OPTIONS||process.env.NODE_PATH)throw Error(reason);
  const [flag,path,expected]=args;
  if(args.length!==3||flag!=="--activation-trust"||!isAbsolute(path)||!HEX.test(expected))throw Error(reason);
  const rel=relative(directory,path);
  if(!isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+sep))throw Error(reason);
  const bytes=await physicalBytes(path,reason);
  if(sha(bytes)!==expected)throw Error(reason);
  const trust=JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/,""));
  const root=dirname(dirname(fileURLToPath(import.meta.url)));
  const verifier=join(root,"scripts","p416-runtime-integrity.mjs");
  if(!HEX.test(trust.runtimeVerifierSha256)||sha(await physicalBytes(verifier,reason))!==trust.runtimeVerifierSha256)
    throw Error(reason);
  const {verifyRuntimeManifest}=await import(pathToFileURL(verifier).href);
  await verifyRuntimeManifest(root,await physicalBytes(join(directory,"native","Runtime-Manifest.json"),reason),
    trust.runtimeManifestSha256,trust.candidateCommit);
  return trust;
}

async function main(){
  const [directory,...args]=process.argv.slice(2);
  const supervised=args[0]==="--supervised";
  if(supervised)args.shift();
  if(!directory||!isAbsolute(directory)||await realpath(directory)!==resolve(directory))throw Error("STAGING_SCOPE_MISMATCH");
  const trust=await loadTrust(directory,args);
  const {createLocalStagingCoordinator}=await import("../dist/coordinator/local-staging.js");
  const {startP41LiveWorker}=await import("../dist/coordinator/p41-live-worker.js");
  const reason="STAGING_SCOPE_MISMATCH";
  const manifest=JSON.parse((await physicalBytes(join(directory,"scope.json"),reason)).toString("utf8").replace(/^\uFEFF/,""));
  const token=(await physicalBytes(join(directory,"credentials","coordinator-admin.token"),reason)).toString("utf8").trim();
  const {server,listen}=createLocalStagingCoordinator(manifest,directory,token);
  let stop,closing;
  function shutdown(){
    closing??=Promise.all([
      Promise.resolve().then(()=>stop?.()),
      new Promise((resolve,reject)=>server.close(error=>error&&error.code!=="ERR_SERVER_NOT_RUNNING"?reject(error):resolve())),
    ]).then(()=>{if(supervised)process.stdin.pause();});
    return closing;
  }
  try{
    const listening=once(server,"listening");
    listen();
    await listening;
    stop=await startP41LiveWorker(manifest,directory,state=>console.log(JSON.stringify({kind:"staging-worker",state})),trust);
  }catch(error){await shutdown();throw error;}
  console.log(JSON.stringify({instanceId:manifest.instanceId,endpoint:manifest.endpoint,provider:stop?"grant-bound":"disabled",publisher:"disabled"}));
  const requestStop=()=>void shutdown().catch(error=>{console.error(error.code??"STAGING_SHUTDOWN_FAILED");process.exitCode=1;});
  for(const signal of ["SIGINT","SIGTERM"])process.once(signal,requestStop);
  if(supervised){process.stdin.once("end",requestStop);process.stdin.resume();}
}

main().catch(error=>{
  const code=error instanceof Error&&/^[A-Z_]{5,80}$/.test(error.message)?error.message:"STAGING_STARTUP_FAILED";
  console.error(code);
  process.exitCode=1;
});
