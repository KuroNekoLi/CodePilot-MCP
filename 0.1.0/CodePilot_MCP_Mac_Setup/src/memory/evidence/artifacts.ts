import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open,lstat,realpath,stat} from "node:fs/promises";
import {isAbsolute,join,basename,extname,dirname} from "node:path";
import {z} from "zod";
import {getDataDirectory} from "../../storage.js";
import {getApprovedProject} from "../../workspace/registry.js";
import {archiveMemberFingerprint} from "./archive.js";
import {stampOf} from "./files.js";
import {scrubMemoryText} from "../retrieval/redaction.js";

export const artifactIdSchema=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/);
const registrySchema=z.strictObject({version:z.literal(1),artifacts:z.array(z.strictObject({
 artifact_id:artifactIdSchema,project_id:z.string().min(1).max(100),approval_id:z.string().min(1).max(100),
 path:z.string().min(1).max(4096),sha256:z.string().regex(/^[a-f0-9]{64}$/)
})).max(128)});
const MAX_REGISTRY=256*1024,MAX_ARTIFACT=512*1024*1024;
const cache=new Map<string,string>();
const memberCache=new Map<string,string>();
async function readRegistry(){
 // This is a local owner-maintained authority, not an MCP-controlled path.
 // No Windows ACL attestation is implemented: fail closed there.
 if(process.platform==="win32"||!process.getuid)throw Error("ARTIFACT_REGISTRY_PLATFORM_UNSUPPORTED");
 const dir=await realpath(getDataDirectory()),dirInfo=await stat(dir);
 if(dirInfo.uid!==process.getuid()||(dirInfo.mode&0o077)!==0)throw Error("ARTIFACT_REGISTRY_UNSAFE");
 const path=join(dir,"artifact-registry.json");
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const before=await handle.stat({bigint:true});
  if(!before.isFile()||before.nlink!==1n||before.uid!==BigInt(process.getuid())||(before.mode&0o077n)!==0n||before.size>BigInt(MAX_REGISTRY))throw Error("ARTIFACT_REGISTRY_UNSAFE");
  const buffer=Buffer.alloc(Number(before.size)+1);let n=0;
  while(n<buffer.length){const r=await handle.read(buffer,n,buffer.length-n,null);if(!r.bytesRead)break;n+=r.bytesRead;}
  if(n!==Number(before.size)||stampOf(before)!==stampOf(await handle.stat({bigint:true}))||stampOf(before)!==stampOf(await lstat(path,{bigint:true})))throw Error("ARTIFACT_REGISTRY_CHANGED");
  const data=registrySchema.parse(JSON.parse(buffer.subarray(0,n).toString("utf8")));
  if(new Set(data.artifacts.map(a=>JSON.stringify([a.project_id,a.artifact_id]))).size!==data.artifacts.length)throw Error("ARTIFACT_REGISTRY_DUPLICATE");
  return {data,path,stamp:stampOf(before)};
 }finally{await handle.close();}
}
export async function fingerprintExternalArtifact(projectId:string,id:string,signal?:AbortSignal,entries?:string[]){
 artifactIdSchema.parse(id);signal?.throwIfAborted();
 const project=await getApprovedProject(projectId);
 const registry=await readRegistry().catch(()=>{throw Error("ARTIFACT_REGISTRY_UNAVAILABLE");});
 const entry=registry.data.artifacts.find(a=>a.project_id===projectId&&a.artifact_id===id&&a.approval_id===project.approval_id);
 if(!entry)throw Error("ARTIFACT_NOT_AUTHORIZED");
 const path=entry.path;
 if(!isAbsolute(path)||scrubMemoryText(path)!==path||await realpath(path)!==path)throw Error("ARTIFACT_PATH_UNSAFE");
 const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const before=await handle.stat({bigint:true});
  if(!before.isFile()||before.nlink!==1n||before.size>BigInt(MAX_ARTIFACT))throw Error("ARTIFACT_FILE_UNSAFE");
  const stamp=stampOf(before),key=createHash("sha256").update(JSON.stringify([projectId,project.approval_id,id,path,stamp,registry.stamp])).digest("hex");
  let hash=cache.get(key);
  if(!hash){
   const digest=createHash("sha256"),buf=Buffer.allocUnsafe(256*1024);let n=0;
   while(n<=MAX_ARTIFACT){signal?.throwIfAborted();const r=await handle.read(buf,0,Math.min(buf.length,MAX_ARTIFACT+1-n),null);if(!r.bytesRead)break;n+=r.bytesRead;if(n>MAX_ARTIFACT)throw Error("ARTIFACT_FILE_UNSAFE");digest.update(buf.subarray(0,r.bytesRead));}
   if(n!==Number(before.size))throw Error("ARTIFACT_CHANGED_DURING_CHECK");
   hash=digest.digest("hex");
  }
  let memberHash:string|undefined,memberKey:string|undefined;
  if(entries&&hash===entry.sha256){
    memberKey=createHash("sha256").update(JSON.stringify([key,entries])).digest("hex");
    memberHash=memberCache.get(memberKey)??await archiveMemberFingerprint(handle,Number(before.size),entries,signal);

  }
  const latest=await getApprovedProject(projectId);
  if(latest.approval_id!==project.approval_id||latest.canonical_root!==project.canonical_root||stampOf(await handle.stat({bigint:true}))!==stamp||await realpath(path)!==path||stampOf(await lstat(path,{bigint:true}))!==stamp||stampOf(await lstat(registry.path,{bigint:true}))!==registry.stamp)throw Error("ARTIFACT_CHANGED_DURING_CHECK");
  signal?.throwIfAborted();if(memberKey&&memberHash){memberCache.set(memberKey,memberHash);while(memberCache.size>32)memberCache.delete(memberCache.keys().next().value!);}
  cache.set(key,hash);while(cache.size>32)cache.delete(cache.keys().next().value!);
  return {hash,memberHash,expected:entry.sha256,realFile:path,stamp,registryFile:registry.path,registryStamp:registry.stamp};
 }finally{await handle.close();}
}


// A content reader is deliberately narrower than the generic artifact
// fingerprint API: owner-private, registered UTF-8 Markdown only.
export const MAX_KNOWLEDGE_FILE_BYTES=512*1024;
export async function withRegisteredMarkdown<T>(projectId:string,signal:AbortSignal,run:(scope:{
 ids:string[];
 read:(id:string)=>Promise<{artifact_id:string;file:string;sha256:string;bytes:Buffer}>;
})=>Promise<T>):Promise<T>{
 signal.throwIfAborted();
 const project=await getApprovedProject(projectId);
 const registry=await readRegistry().catch(()=>{throw Error("ARTIFACT_REGISTRY_UNAVAILABLE");});
 const entries=registry.data.artifacts.filter(a=>a.project_id===projectId&&a.approval_id===project.approval_id&&extname(a.path).toLowerCase()===".md");
 const checked=new Map<string,string>();
 const result=await run({ids:entries.map(e=>e.artifact_id).sort(),read:async(id)=>{
  signal.throwIfAborted();artifactIdSchema.parse(id);
  const e=entries.find(x=>x.artifact_id===id);
  if(!e)throw Error("KNOWLEDGE_ARTIFACT_NOT_AUTHORIZED");
  const path=e.path;
  if(!isAbsolute(path)||scrubMemoryText(path)!==path||await realpath(path)!==path)throw Error("KNOWLEDGE_PATH_UNSAFE");
  const parent=await stat(dirname(path));
  if(parent.uid!==process.getuid!()||(parent.mode&0o077)!==0)throw Error("KNOWLEDGE_PATH_UNSAFE");
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
   const before=await handle.stat({bigint:true});
   if(!before.isFile()||before.nlink!==1n||before.uid!==BigInt(process.getuid!())||(before.mode&0o077n)!==0n)throw Error("KNOWLEDGE_PATH_UNSAFE");
   if(before.size>BigInt(MAX_KNOWLEDGE_FILE_BYTES))throw Error("KNOWLEDGE_FILE_TOO_LARGE");
   const bytes=Buffer.alloc(Number(before.size)+1);let n=0;
   while(n<bytes.length){signal.throwIfAborted();const r=await handle.read(bytes,n,bytes.length-n,null);if(!r.bytesRead)break;n+=r.bytesRead;}
   const stamp=stampOf(before);
   if(n!==Number(before.size)||stampOf(await handle.stat({bigint:true}))!==stamp||await realpath(path)!==path||stampOf(await lstat(path,{bigint:true}))!==stamp)throw Error("KNOWLEDGE_ARTIFACT_CHANGED");
   const content=bytes.subarray(0,n),hash=createHash("sha256").update(content).digest("hex");
   if(hash!==e.sha256)throw Error("KNOWLEDGE_ARTIFACT_CHANGED");
   checked.set(path,stamp);
   return {artifact_id:id,file:scrubMemoryText(basename(path)),sha256:hash,bytes:content};
  }finally{await handle.close();}
 }});
 const latest=await getApprovedProject(projectId);
 if(latest.approval_id!==project.approval_id||latest.canonical_root!==project.canonical_root||latest.access_mode!==project.access_mode||stampOf(await lstat(registry.path,{bigint:true}))!==registry.stamp)throw Error("KNOWLEDGE_SCOPE_CHANGED");
 for(const [path,stamp] of checked){signal.throwIfAborted();if(await realpath(path)!==path||stampOf(await lstat(path,{bigint:true}))!==stamp)throw Error("KNOWLEDGE_ARTIFACT_CHANGED");}
 const finalProject=await getApprovedProject(projectId);
 if(finalProject.approval_id!==project.approval_id||finalProject.canonical_root!==project.canonical_root||finalProject.access_mode!==project.access_mode||stampOf(await lstat(registry.path,{bigint:true}))!==registry.stamp)throw Error("KNOWLEDGE_SCOPE_CHANGED");
 signal.throwIfAborted();
 return result;
}
