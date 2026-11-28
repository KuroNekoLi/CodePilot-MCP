import {createHash,randomUUID} from "node:crypto";
import {constants} from "node:fs";
import {mkdir,open,realpath,stat,lstat} from "node:fs/promises";
import {join} from "node:path";
import {getDataDirectory} from "../storage.js";
import {getApprovedProject,getProjectMetadata} from "../workspace/registry.js";
import {centralTrust} from "../trust/manager.js";
import {oracleProfile,type OracleIdentity} from "./profile.js";
import {stampOf} from "../memory/evidence/files.js";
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
async function directory(projectId:string,create=false){
 if(!process.getuid||process.platform==="win32")throw Error("ORACLE_OBSERVATION_PLATFORM_UNSUPPORTED");
 const root=await realpath(getDataDirectory()),info=await stat(root);
 if(info.uid!==process.getuid()||(info.mode&0o077)!==0)throw Error("ORACLE_OBSERVATION_DIRECTORY_UNSAFE");
 const parent=join(root,"oracle-observations"),dir=join(parent,projectId);
 for(const path of [parent,dir]){
  if(create)await mkdir(path,{mode:0o700}).catch(e=>{if(e.code!=="EEXIST")throw e;});
  const s=await lstat(path);if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0||await realpath(path)!==path)throw Error("ORACLE_OBSERVATION_DIRECTORY_UNSAFE");
 }
 return dir;
}
async function readReceiptSnapshot(dir:string,id:string){
 z.string().uuid().parse(id);
 const realFile=join(dir,id+".json");
 const h=await open(realFile,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const s=await h.stat({bigint:true});
  if(!s.isFile()||s.nlink!==1n||s.uid!==BigInt(process.getuid!())||(s.mode&0o077n)!==0n||s.size>8192n)throw Error("ORACLE_OBSERVATION_UNSAFE");
  const stamp=stampOf(s), b=Buffer.alloc(Number(s.size)+1);
  let n=0;
  while(n<b.length){const r=await h.read(b,n,b.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
  if(n!==Number(s.size)||stampOf(await h.stat({bigint:true}))!==stamp||
    await realpath(realFile)!==realFile||stampOf(await lstat(realFile,{bigint:true}))!==stamp)throw Error("ORACLE_OBSERVATION_UNSAFE");
  const bytes=b.subarray(0,n);
  return {receipt:schema.parse(JSON.parse(bytes.toString("utf8"))),
    receiptHash:createHash("sha256").update(bytes).digest("hex"),file:{realFile,stamp}};
 }finally{await h.close();}
}
const readReceipt=async(dir:string,id:string)=>(await readReceiptSnapshot(dir,id)).receipt;
export async function prepareObservation(projectId:string,args:Record<string,unknown>,profileDigest:string,identity:OracleIdentity,revision:number,baselineId?:string){
 const p=await getApprovedProject(projectId),dir=await directory(projectId,true);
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

async function scopedReceipt(projectId:string,id:string,profileDigest:string){
 const p=await getApprovedProject(projectId),revision=centralTrust.state().revision;
 const snapshot=await (async()=>readReceiptSnapshot(await directory(projectId),id))()
  .catch(()=>{throw Error("ORACLE_OBSERVATION_BASELINE_UNAVAILABLE");});
 const r=snapshot.receipt;
 const current=await getApprovedProject(projectId);
 if(r.observation_id!==id||r.project_id!==projectId||r.approval_id!==p.approval_id||r.profile_digest!==profileDigest||current.approval_id!==p.approval_id||current.canonical_root!==p.canonical_root||centralTrust.state().revision!==revision)throw Error("ORACLE_OBSERVATION_BINDING_MISMATCH");
 return snapshot;
}

const publicReceipt=(r:Receipt)=>({observation_id:r.observation_id,baseline_id:r.baseline_id,observed_at:r.observed_at,
 row_count:r.row_count,result_digest:r.result_digest,comparison_method:r.comparison,live_state_verified:false,usable_as_current_fact:false});

export async function getObservation(projectId:string,id:string,profileDigest:string){
 return publicReceipt((await scopedReceipt(projectId,id,profileDigest)).receipt);
}

/** Resolve stored receipts under the existing Oracle read authorization, without a worker or listener. */
export async function observationEvidence(projectId:string,id:string,comparisonId?:string){
 const profile=oracleProfile();
 const scope=await getProjectMetadata(projectId);
 const authorize=()=>centralTrust.decision({project:scope,domain:"oracle",operation:"result_read",effect:"observe",
  oracle:{profile_digest:profile.digest,requires_database:false}});
 const decision=authorize();
 if(decision.decision!=="allow")throw Error("ORACLE_APPROVAL_REQUIRED");
 const baseline=await scopedReceipt(projectId,id,profile.digest);
 const comparison=comparisonId?await scopedReceipt(projectId,comparisonId,profile.digest):undefined;
 const b=baseline.receipt,n=comparison?.receipt;
 if(n&&(n.baseline_id!==id||n.query_digest!==b.query_digest||n.identity_digest!==b.identity_digest||
  Date.parse(n.observed_at)<Date.parse(b.observed_at)))throw Error("ORACLE_OBSERVATION_BINDING_MISMATCH");
 const current=authorize();
 if(current.decision!=="allow"||current.revision!==decision.revision||oracleProfile().digest!==profile.digest||
  (await getProjectMetadata(projectId)).approval_id!==scope.approval_id)throw Error("TRUST_AUTHORIZATION_CHANGED");
 return {observation:publicReceipt(b),receiptHash:baseline.receiptHash,file:baseline.file,
  ...(n?{successor:publicReceipt(n),comparison:n.result_digest===b.result_digest?"unchanged" as const:"changed" as const}:{})};
}
