import {createHash,randomUUID} from "node:crypto";
import {constants} from "node:fs";
import {mkdir,open,realpath,stat,lstat} from "node:fs/promises";
import {join} from "node:path";
import {getDataDirectory} from "../storage.js";
import {getApprovedProject} from "../workspace/registry.js";
import {centralTrust} from "../trust/manager.js";
import type {OracleIdentity} from "./profile.js";
import {z} from "zod";
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
const hex=z.string().regex(/^[a-f0-9]{64}$/);
const schema=z.strictObject({version:z.literal(1),observation_id:z.string().uuid(),baseline_id:z.string().uuid().nullable(),project_id:z.string(),approval_id:z.string(),profile_digest:hex,identity_digest:hex,query_digest:hex,result_digest:hex,observed_at:z.iso.datetime(),row_count:z.number().int().nonnegative(),comparison:z.literal("exact_sqlcl_json_v1")});
type Receipt=z.infer<typeof schema>;
function canonical(value:unknown):string{
 if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
 if(value!==null&&typeof value==="object")return "{"+Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>JSON.stringify(k)+":"+canonical(v)).join(",")+"}";
 return JSON.stringify(value);
}
async function directory(projectId:string){
 if(!process.getuid||process.platform==="win32")throw Error("ORACLE_OBSERVATION_PLATFORM_UNSUPPORTED");
 const root=await realpath(getDataDirectory()),info=await stat(root);
 if(info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error("ORACLE_OBSERVATION_DIRECTORY_UNSAFE");
 const parent=join(root,"oracle-observations"),dir=join(parent,projectId);
 for(const path of [parent,dir]){
  await mkdir(path,{mode:0o700}).catch(e=>{if(e.code!=="EEXIST")throw e;});
  const s=await lstat(path);if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0||await realpath(path)!==path)throw Error("ORACLE_OBSERVATION_DIRECTORY_UNSAFE");
 }
 return dir;
}
async function readReceipt(dir:string,id:string){
 z.string().uuid().parse(id);
 const h=await open(join(dir,id+".json"),constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{const s=await h.stat();if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid!()||(s.mode&0o077)!==0||s.size>8192)throw Error("ORACLE_OBSERVATION_UNSAFE");
 const b=Buffer.alloc(s.size+1);const {bytesRead}=await h.read(b,0,b.length,0);const end=await h.stat();if(bytesRead!==s.size||end.size!==s.size||end.mtimeMs!==s.mtimeMs||end.ctimeMs!==s.ctimeMs)throw Error("ORACLE_OBSERVATION_UNSAFE");
 return schema.parse(JSON.parse(b.subarray(0,bytesRead).toString("utf8")));}finally{await h.close();}
}
export async function prepareObservation(projectId:string,args:Record<string,unknown>,profileDigest:string,identity:OracleIdentity,revision:number,baselineId?:string){
 const p=await getApprovedProject(projectId),dir=await directory(projectId);
 const binding={project_id:projectId,approval_id:p.approval_id,profile_digest:profileDigest,identity_digest:hash(canonical(identity)),query_digest:hash(canonical(args))};
 let baseline:Receipt|undefined;
 if(baselineId){
  baseline=await readReceipt(dir,baselineId).catch(()=>{throw Error("ORACLE_OBSERVATION_BASELINE_UNAVAILABLE");});
  if(baseline.observation_id!==baselineId||Object.entries(binding).some(([k,v])=>baseline![k as keyof Receipt]!==v))throw Error("ORACLE_OBSERVATION_BINDING_MISMATCH");
 }
 return async(data:unknown)=>{
  const value=data as {output?:unknown;exit_code?:unknown};
  if(value.exit_code!==0||typeof value.output!=="string"||Buffer.byteLength(value.output)>8*1024*1024)throw Error("ORACLE_OBSERVATION_RESULT_UNSUPPORTED");
  const parsed=JSON.parse(value.output) as {results?:{items?:unknown[]}[]};
  if(!Array.isArray(parsed.results)||parsed.results.length!==1||!Array.isArray(parsed.results[0]?.items))throw Error("ORACLE_OBSERVATION_RESULT_UNSUPPORTED");
  const rows=parsed.results[0].items;if(rows.length>50000||rows.some(r=>!r||typeof r!=="object"||Array.isArray(r)))throw Error("ORACLE_OBSERVATION_RESULT_UNSUPPORTED");
  const receipt=schema.parse({version:1,observation_id:randomUUID(),baseline_id:baselineId??null,...binding,result_digest:hash(value.output),observed_at:new Date().toISOString(),row_count:rows.length,comparison:"exact_sqlcl_json_v1"});
  const latest=await getApprovedProject(projectId);
  if(latest.approval_id!==p.approval_id||latest.canonical_root!==p.canonical_root||centralTrust.state().revision!==revision||await realpath(dir)!==dir)throw Error("TRUST_AUTHORIZATION_CHANGED");
  const handle=await open(join(dir,receipt.observation_id+".json"),"wx",0o600);
  try{await handle.writeFile(JSON.stringify(receipt)+"\n");}finally{await handle.close();}
  return {observation_id:receipt.observation_id,baseline_id:baselineId??null,result_digest:receipt.result_digest,observed_at:receipt.observed_at,row_count:receipt.row_count,comparison:baseline?(baseline.result_digest===receipt.result_digest?"unchanged":"changed"):"captured",comparison_method:receipt.comparison,identity_verified_in_query_session:true,usable_as_current_fact:false,automatic_memory_mutation:false,note:"Explicit live observation; comparison is exact SQLcl JSON, including row order and metadata. Use deterministic ORDER BY for multirow results. Does not validate business semantics or promote historical memory."};
 };
}

export async function getObservation(projectId:string,id:string,profileDigest:string){
 const p=await getApprovedProject(projectId),revision=centralTrust.state().revision;
 const dir=await directory(projectId),r=await readReceipt(dir,id).catch(()=>{throw Error("ORACLE_OBSERVATION_BASELINE_UNAVAILABLE");});
 const current=await getApprovedProject(projectId);
 if(r.observation_id!==id||r.project_id!==projectId||r.approval_id!==p.approval_id||r.profile_digest!==profileDigest||current.approval_id!==p.approval_id||current.canonical_root!==p.canonical_root||centralTrust.state().revision!==revision)throw Error("ORACLE_OBSERVATION_BINDING_MISMATCH");
 return {observation_id:r.observation_id,baseline_id:r.baseline_id,observed_at:r.observed_at,row_count:r.row_count,result_digest:r.result_digest,comparison_method:r.comparison,live_state_verified:false,usable_as_current_fact:false};
}
