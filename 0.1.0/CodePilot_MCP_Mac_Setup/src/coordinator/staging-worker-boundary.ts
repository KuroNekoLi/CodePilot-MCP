import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digest } from "./schedule-policy.js";

export const WORKER_BOUNDARY_REQUIRED="BBC_STAGING_WINDOWS_PRINCIPAL_REQUIRED";
const NOMINAL_LOCAL_SID=/^S-1-5-21-(?:[0-9]+-){3}[0-9]+$/;

export type WorkerBinding={
  instanceId:string; coordinatorSid:string; workerSid:string;
  credentialPath:string; codexHome:string; scratch:string; trustPath:string;
  trustSha256:string; manifestPath:string; python:string; pythonSha256:string; nodeSha256:string;
};

export function pinnedBytes(path:string,sha?:string):Buffer {
  if(!isAbsolute(path)||realpathSync(path)!==resolve(path))throw Error(WORKER_BOUNDARY_REQUIRED);
  const info=lstatSync(path);
  if(!info.isFile()||info.nlink!==1)throw Error(WORKER_BOUNDARY_REQUIRED);
  const bytes=readFileSync(path);
  if(sha!==undefined&&createHash("sha256").update(bytes).digest("hex")!==sha)
    throw Error("BBC_STAGING_FILE_PIN_MISMATCH");
  return bytes;
}

export function readWorkerBinding(path:string,sha:unknown,instance?:string):WorkerBinding {
  if(!digest(sha))throw Error(WORKER_BOUNDARY_REQUIRED);
  const v=JSON.parse(pinnedBytes(path,sha).toString("utf8").replace(/^\uFEFF/,"")) as WorkerBinding;
  if(!/^p41-local-[a-f0-9]{12}$/.test(v.instanceId)||instance&&v.instanceId!==instance||
    !NOMINAL_LOCAL_SID.test(v.coordinatorSid)||!NOMINAL_LOCAL_SID.test(v.workerSid)||
    v.coordinatorSid===v.workerSid||!digest(v.trustSha256)||!digest(v.pythonSha256)||!digest(v.nodeSha256)||
    ![v.credentialPath,v.codexHome,v.scratch,v.trustPath,v.manifestPath,v.python].every(p=>typeof p==="string"&&isAbsolute(p))||
    basename(v.codexHome)!=="codex-home"||basename(dirname(v.codexHome))!==v.instanceId)
    throw Error(WORKER_BOUNDARY_REQUIRED);
  return v;
}

export function readWindowsToken(python:string,paths?:Record<string,{path:string;rights:string[]}>) {
  if(process.platform!=="win32")throw Error(WORKER_BOUNDARY_REQUIRED);
  const helper=fileURLToPath(new URL("../../scripts/p417-windows-token.py",import.meta.url));
  return JSON.parse(execFileSync(python,["-I","-B",helper],{
    input:JSON.stringify({paths}),encoding:"utf8",timeout:10_000,maxBuffer:128*1024,windowsHide:true,
  })) as {pid:number;sid:string;administratorGroup:boolean;elevated:boolean;logonType:number;sessionId:number;
    access?:Record<string,Record<string,{allowed:boolean;error:number}>>};
}

export function requireWindowsWorker(binding:WorkerBinding,paths?:Record<string,{path:string;rights:string[]}>) {
  pinnedBytes(binding.python,binding.pythonSha256);
  pinnedBytes(process.execPath,binding.nodeSha256);
  const token=readWindowsToken(binding.python,paths);
  if(token.pid!==process.pid||token.sid!==binding.workerSid||token.sid===binding.coordinatorSid||
    token.administratorGroup||token.elevated||![4,5].includes(token.logonType))
    throw Error(WORKER_BOUNDARY_REQUIRED);
  return token;
}

export function workerCredential(binding:WorkerBinding){
  const token=pinnedBytes(binding.credentialPath).toString("utf8").trim();
  if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error(WORKER_BOUNDARY_REQUIRED);
  return token;
}

export function assertWorkerParents(runtime:string,controlPaths:string[]) {
  for(const path of [runtime,...controlPaths]){
    const info=lstatSync(path);
    if(info.isSymbolicLink()||realpathSync(path)!==resolve(path))throw Error(WORKER_BOUNDARY_REQUIRED);
  }
}
