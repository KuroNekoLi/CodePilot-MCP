import {createHash} from "node:crypto";
import {inflateRaw} from "node:zlib";
import {promisify} from "node:util";
import type {FileHandle} from "node:fs/promises";
import {z} from "zod";
import {scrubMemoryText} from "../retrieval/redaction.js";
const inflate=promisify(inflateRaw);
const MAX_DIRECTORY=8*1024*1024,MAX_MEMBER=64*1024*1024;
export const archiveEntriesSchema=z.array(z.string().min(1).max(512).refine(v=>/^[\x20-\x7e]+$/.test(v)&&!v.includes("\\")&&!v.startsWith("/")&&!v.includes(":")&&scrubMemoryText(v)===v&&v.split("/").every(p=>p&&p!=="."&&p!==".."))).min(1).max(3);
type Reader={size:number;read:(offset:number,length:number)=>Promise<Buffer>};
const fail=()=>{throw Error("ARTIFACT_ARCHIVE_UNSUPPORTED");};
function bounded(reader:Reader,offset:number,length:number){
 if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<0||length<0||offset+length>reader.size)fail();
 return reader.read(offset,length);
}
async function member(reader:Reader,name:string,signal?:AbortSignal){
 signal?.throwIfAborted();
 const tailLength=Math.min(reader.size,65557),tail=await bounded(reader,reader.size-tailLength,tailLength);
 let e=-1;
 for(let i=tail.length-22;i>=0;i--)if(tail.readUInt32LE(i)===0x06054b50&&i+22+tail.readUInt16LE(i+20)===tail.length){e=i;break;}
 if(e<0) return fail();
 const count=tail.readUInt16LE(e+10),size=tail.readUInt32LE(e+12),offset=tail.readUInt32LE(e+16);
 if(tail.readUInt16LE(e+4)||tail.readUInt16LE(e+6)||tail.readUInt16LE(e+8)!==count||count===65535||count>50000||size>MAX_DIRECTORY||offset+size!==reader.size-tailLength+e)return fail();
 const central=await bounded(reader,offset,size),needle=Buffer.from(name,"ascii");
 let p=0,found:{flags:number;method:number;compressed:number;size:number;local:number}|undefined;
 for(let i=0;i<count;i++){
  signal?.throwIfAborted();
  if(p+46>central.length||central.readUInt32LE(p)!==0x02014b50)return fail();
  const n=central.readUInt16LE(p+28),extra=central.readUInt16LE(p+30),comment=central.readUInt16LE(p+32),end=p+46+n+extra+comment;
  if(end>central.length)return fail();
  if(central.subarray(p+46,p+46+n).equals(needle)){
   if(found)return fail();
   const flags=central.readUInt16LE(p+8),method=central.readUInt16LE(p+10),compressed=central.readUInt32LE(p+20),size=central.readUInt32LE(p+24),local=central.readUInt32LE(p+42);
   const unixType=(central.readUInt32LE(p+38)>>>16)&0xf000;
   if(flags&0x2041||![0,8].includes(method)||compressed>MAX_MEMBER||size>MAX_MEMBER||central.readUInt16LE(p+34)!==0||unixType===0xa000||unixType===0x4000)return fail();
   found={flags,method,compressed,size,local};
  }
  p=end;
 }
 if(p!==central.length)return fail();
 if(!found)throw Error("ARTIFACT_ARCHIVE_MEMBER_MISSING");
 const f=found,header=await bounded(reader,f.local,30);
 if(header.readUInt32LE(0)!==0x04034b50||header.readUInt16LE(6)!==f.flags||header.readUInt16LE(8)!==f.method)return fail();
 const nameLen=header.readUInt16LE(26),extra=header.readUInt16LE(28),start=f.local+30+nameLen+extra;
 if(start+f.compressed>offset||!(await bounded(reader,f.local+30,nameLen)).equals(needle))return fail();
 const compressed=await bounded(reader,start,f.compressed);
 const bytes=f.method===0?compressed:await inflate(compressed,{maxOutputLength:Math.max(1,f.size)});
 signal?.throwIfAborted();
 if(bytes.length!==f.size)return fail();
 return bytes;
}
export async function archiveMemberFingerprint(handle:FileHandle,size:number,entries:string[],signal?:AbortSignal){
 archiveEntriesSchema.parse(entries);
 let reader:Reader={size,read:async(offset,length)=>{
  const buf=Buffer.alloc(length);let n=0;
  while(n<length){signal?.throwIfAborted();const r=await handle.read(buf,n,length-n,offset+n);if(!r.bytesRead)return fail();n+=r.bytesRead;}return buf;
 }};
 let bytes:Buffer=Buffer.alloc(0);
 for(const entry of entries){
  bytes=await member(reader,entry,signal);
  const archive=bytes;reader={size:archive.length,read:async(offset,length)=>archive.subarray(offset,offset+length)};
 }
 return createHash("sha256").update(bytes).digest("hex");
}
