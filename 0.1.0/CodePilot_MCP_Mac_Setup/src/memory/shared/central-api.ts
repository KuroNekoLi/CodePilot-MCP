import type { IncomingMessage, ServerResponse } from "node:http";
import { CentralMemoryStore, type Principal, type Claim } from "./central-store.js";

const MAX_BODY=16*1024;
function bad():never{throw Error("MEMORY_INVALID_INPUT");}
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))bad();
  return value as Record<string,unknown>;
}
function exact(value:Record<string,unknown>,keys:string[]){
  if(Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)))bad();
}
function string(value:unknown):string{if(typeof value!=="string")bad();return value;}
function number(value:unknown):number{if(typeof value!=="number"||!Number.isSafeInteger(value))bad();return value;}
function param(query:URLSearchParams,key:string,defaultValue:string){
  const values=query.getAll(key);if(values.length>1)bad();return values[0]??defaultValue;
}
function numeric(value:string){if(!/^(?:0|[1-9][0-9]{0,15})$/.test(value))bad();return number(Number(value));}
async function body(req:IncomingMessage){
  if(req.headers["content-type"]?.split(";")[0]?.trim()!=="application/json")bad();
  if(req.headers["content-length"]&&Number(req.headers["content-length"])>MAX_BODY)throw Error("MEMORY_BODY_TOO_LARGE");
  const chunks:Buffer[]=[];let size=0;
  for await(const part of req){const chunk=Buffer.isBuffer(part)?part:Buffer.from(part);size+=chunk.length;
    if(size>MAX_BODY)throw Error("MEMORY_BODY_TOO_LARGE");chunks.push(chunk);}
  try{return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));}catch{bad();}
}
function reply(res:ServerResponse,status:number,value:unknown){
  const data=JSON.stringify(value);res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});res.end(data);
}
const errors:Record<string,number>={
  MEMORY_INVALID_INPUT:400,MEMORY_INVALID_CLAIM:400,MEMORY_CURSOR_INVALID:400,MEMORY_BODY_TOO_LARGE:413,
  MEMORY_UNAUTHENTICATED:401,MEMORY_ACCESS_DENIED:403,MEMORY_NOT_FOUND:404,
  MEMORY_EPOCH_MISMATCH:409,MEMORY_IDEMPOTENCY_CONFLICT:409,MEMORY_VERSION_CONFLICT:409,MEMORY_INVALID_TRANSITION:409,
};
// Authenticated transport composition is mandatory. No header-to-principal
// implementation, enrollment endpoint, or public server startup is provided.
export function createCentralMemoryHandler(store:CentralMemoryStore,authenticate:(req:IncomingMessage)=>Promise<Principal|null>){
  return async(req:IncomingMessage,res:ServerResponse)=>{
    try{
      const principal=await authenticate(req);if(!principal)throw Error("MEMORY_UNAUTHENTICATED");
      const raw=req.url??"";if(!raw.startsWith("/")||raw.startsWith("//")||raw.length>2048)bad();
      const url=new URL(raw,"http://localhost"),m=/^\/v1\/repositories\/(repo_[a-f0-9]{64})(?:\/(claims|candidates|changes))(?:\/([A-Za-z0-9_-]{1,100}))?(?:\/(review))?$/.exec(url.pathname);
      if(!m?.[1]||!m[2])throw Error("MEMORY_NOT_FOUND");
      const repo=m[1],resource=m[2],id=m[3],action=m[4];
      const method=req.method;
      let result:unknown;
      if(method==="POST"&&resource==="claims"&&!id&&!action&&!url.search){
        const b=await body(req);exact(b,["request_id","claim"]);
        result=store.capture(principal,repo,string(b.request_id),object(b.claim) as unknown as Claim);
      }else if(method==="POST"&&resource==="claims"&&id&&action==="review"&&!url.search){
        const b=await body(req);exact(b,["request_id","expected_version","action"]);
        const a=string(b.action);if(a!=="approve"&&a!=="reject"&&a!=="withdraw")bad();
        result=store.review(principal,repo,id,string(b.request_id),number(b.expected_version),a);
      }else if(method==="GET"&&resource==="claims"&&id&&!action&&!url.search){
        result=store.get(principal,repo,id);
      }else if(method==="GET"&&!id&&!action&&(resource==="changes"||resource==="candidates")){
        for(const k of url.searchParams.keys())if(k!=="after"&&k!=="limit"&&!(resource==="changes"&&k==="epoch"))bad();
        const limit=numeric(param(url.searchParams,"limit","50"));
        result=resource==="changes"?store.changes(principal,repo,numeric(param(url.searchParams,"after","0")),limit,param(url.searchParams,"epoch","")||undefined)
          :store.candidates(principal,repo,param(url.searchParams,"after",""),limit);
      }else throw Error("MEMORY_NOT_FOUND");
      reply(res,200,{ok:true,data:result});
    }catch(e){
      const code=e instanceof Error&&Object.hasOwn(errors,e.message)?e.message:"MEMORY_INTERNAL_ERROR";
      if(!res.headersSent&&!res.destroyed)reply(res,errors[code]??500,{ok:false,error:{code}});
      else res.end();
    }
  };
}
