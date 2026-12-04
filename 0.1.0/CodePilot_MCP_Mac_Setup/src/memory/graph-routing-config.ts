import {constants} from "node:fs";
import {open,realpath,lstat} from "node:fs/promises";
import {createHash} from "node:crypto";
import {isAbsolute,join} from "node:path";
import {z} from "zod";
import {getDataDirectory} from "../storage.js";
import {stampOf} from "./evidence/files.js";

const id=z.string().regex(/^[\w-]{1,100}$/);
const absolute=z.string().max(4096).refine(isAbsolute);
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const member=z.strictObject({project_id:id,root:absolute,branch:z.string().min(1).max(255),parent_jar:z.strictObject({path:absolute,sha256:digest,snapshot_head:z.string().regex(/^[a-f0-9]{40,64}$/)}).optional()});
const schema=z.strictObject({
 version:z.literal(1),
 runtime:z.strictObject({node:absolute,cli:absolute,cli_sha256:digest}),
 groups:z.array(z.strictObject({name:id,members:z.array(member).min(2).max(5)})).max(20)
}).superRefine((v,ctx)=>{
 const ids=v.groups.flatMap(g=>g.members.map(m=>m.project_id));
 if(new Set(ids).size!==ids.length)ctx.addIssue({code:"custom",message:"Duplicate graph group membership"});
});
export type GraphRoutingConfig=z.infer<typeof schema>;
export type GraphMember=z.infer<typeof member>;
/** Owner-local configuration; never loaded from source, retrieved text, or MCP args. */
export async function readGraphRoutingConfig(){
 const path=join(getDataDirectory(),"graph-routing.json");
 try{
  const info=await lstat(path);
  if(await realpath(path)!==path||!info.isFile()||info.nlink!==1||info.size>65536||process.platform!=="win32"&&(info.uid!==process.getuid?.()||(info.mode&0o077)!==0))throw Error("GRAPH_ROUTING_CONFIG_UNSAFE");
  const f=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
   const before=await f.stat({bigint:true});
   if(!before.isFile()||before.nlink!==1n||stampOf(before)!==stampOf(await lstat(path,{bigint:true})))throw Error("GRAPH_ROUTING_CONFIG_UNSAFE");
   const b=Buffer.alloc(Number(before.size)+1);if(b.length>65537)throw Error("GRAPH_ROUTING_CONFIG_UNSAFE");
   let n=0;while(n<b.length){const r=await f.read(b,n,b.length-n,null);if(!r.bytesRead)break;n+=r.bytesRead;}
   if(n!==Number(before.size)||stampOf(before)!==stampOf(await f.stat({bigint:true}))||stampOf(before)!==stampOf(await lstat(path,{bigint:true})))throw Error("GRAPH_ROUTING_CONFIG_CHANGED");
   const raw=b.subarray(0,n);
   return {state:"configured" as const,config:schema.parse(JSON.parse(raw.toString("utf8"))),fingerprint:createHash("sha256").update(raw).digest("hex")};
  }finally{await f.close();}
 }catch(e){return {state:(e as NodeJS.ErrnoException).code==="ENOENT"?"not_configured" as const:"invalid" as const,config:null,fingerprint:null};}
}
export function graphGroup(config:GraphRoutingConfig|null,id:string){
 return config?.groups.find(g=>g.members.some(m=>m.project_id===id))??null;
}
