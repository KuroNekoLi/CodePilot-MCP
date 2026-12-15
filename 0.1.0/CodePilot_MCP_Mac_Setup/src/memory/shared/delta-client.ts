import { SyncFailure, type DeltaTransport } from "./memory-cache.js";
const MAX_BYTES=4*1024*1024;
// The host supplies an already authenticated request function bound to a
// trusted service origin. No credential, endpoint or header accepted from MCP.
export function createDeltaTransport(request:(relativePath:string)=>Promise<Response>):DeltaTransport{
  return async ({repository_key,after,limit,epoch})=>{
    if(!/^repo_[a-f0-9]{64}$/.test(repository_key)||!Number.isSafeInteger(after)||after<0||
      !Number.isInteger(limit)||limit<1||limit>100||(epoch!==undefined&&!/^[A-Za-z0-9_-]{1,100}$/.test(epoch)))throw new SyncFailure("invalid");
    const params=new URLSearchParams({after:String(after),limit:String(limit),...(epoch?{epoch}:{})});
    let response:Response;
    try{response=await request("/v1/repositories/"+repository_key+"/changes?"+params);}catch(e){throw e instanceof SyncFailure?e:new SyncFailure("invalid");}
    if(response.redirected){void response.body?.cancel().catch(()=>{});throw new SyncFailure("invalid");}
    if(!response.ok){
      void response.body?.cancel().catch(()=>{});
      if([401,403,404].includes(response.status))throw new SyncFailure("denied");
      if([400,409].includes(response.status))throw new SyncFailure("reset_required");
      // Do not extend or fall back to cached access on arbitrary server errors.
      throw new SyncFailure("invalid");
    }
    if(!response.body)throw new SyncFailure("invalid");
    const reader=response.body.getReader();const chunks:Uint8Array[]=[];let bytes=0;
    try{
      for(;;){const {done,value}=await reader.read();if(done)break;
        bytes+=value.byteLength;if(bytes>MAX_BYTES)throw new SyncFailure("invalid");chunks.push(value);}
      const envelope=JSON.parse(Buffer.concat(chunks).toString("utf8")) as {ok?:unknown;data?:unknown};
      if(!envelope||envelope.ok!==true||!Object.hasOwn(envelope,"data"))throw new SyncFailure("invalid");
      return envelope.data;
    }catch{throw new SyncFailure("invalid");}finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
  };
}
