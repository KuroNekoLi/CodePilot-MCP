import {createHash} from "node:crypto";
import {createReadStream,lstatSync} from "node:fs";
import {open} from "node:fs/promises";
export const DEFAULT_ARTIFACT_BYTES=20*1024*1024;
export const HARD_ARTIFACT_BYTES=128*1024*1024;
export function checkedArtifactLimit(value:number):number {
  if(!Number.isSafeInteger(value)||value<1||value>HARD_ARTIFACT_BYTES)throw new Error("COORDINATOR_ARTIFACT_LIMIT_INVALID");
  return value;
}
export async function digestChunks(source:AsyncIterable<Uint8Array>,limit:number,output?:string){
  const hash=createHash("sha256");let size=0;
  const fd=output?await open(output,"wx",0o600):undefined;
  try{
    for await(const chunk of source){
      size+=chunk.byteLength;
      if(size>limit)throw new Error("COORDINATOR_ARTIFACT_TOO_LARGE");
      hash.update(chunk);
      if(fd){
        let offset=0;
        while(offset<chunk.byteLength){
          const result=await fd.write(chunk,offset,chunk.byteLength-offset,null);
          if(result.bytesWritten===0)throw new Error("COORDINATOR_ARTIFACT_WRITE_FAILED");
          offset+=result.bytesWritten;
        }
      }
    }
    if(fd)await fd.sync();
    return {sha256:hash.digest("hex"),size_bytes:size};
  }finally{if(fd)await fd.close();}
}
export async function digestFile(path:string,limit:number){
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>limit)throw new Error("COORDINATOR_ARTIFACT_FILE_INVALID");
  const value=await digestChunks(createReadStream(path),limit);
  if(value.size_bytes!==stat.size)throw new Error("COORDINATOR_ARTIFACT_SIZE_MISMATCH");
  return value;
}
export async function* responseChunks(response:Response):AsyncGenerator<Uint8Array>{
  if(!response.body)throw new Error("COORDINATOR_ARTIFACT_BODY_REQUIRED");
  const reader=response.body.getReader();
  try{for(;;){const {done,value}=await reader.read();if(done)break;yield value;}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
