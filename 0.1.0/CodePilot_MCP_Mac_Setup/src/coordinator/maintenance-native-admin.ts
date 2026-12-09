import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
type NativeRequest={method:"GET"|"POST";path:string;key?:string;body?:unknown};
const sessionPath=/^\/api\/v2\/maintenance\/sessions\/[0-9a-f-]{36}(?:\/(heartbeat|transition|takeover))?$/;
export function validateNativeRequest(value:unknown):NativeRequest{
 if(!value||typeof value!=="object"||Array.isArray(value))throw Error("NATIVE_ADMIN_INVALID_REQUEST");
 const r=value as NativeRequest;
 if(Object.keys(r).some(k=>!["method","path","key","body"].includes(k)))throw Error("NATIVE_ADMIN_INVALID_REQUEST");
 const allowed=r.method==="GET"&&(r.path==="/api/v2/maintenance/status"||/^\/api\/v2\/maintenance\/operations\/[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(r.path)||sessionPath.test(r.path)&&!r.path.endsWith("/heartbeat")&&!r.path.endsWith("/transition")&&!r.path.endsWith("/takeover"))||
 r.method==="POST"&&(r.path==="/api/v2/maintenance/sessions"||r.path==="/api/v2/maintenance/emergency/revoke"||sessionPath.test(r.path)&&(/\/(heartbeat|transition|takeover)$/.test(r.path)));
 if(!allowed||r.method==="POST"&&(!r.key||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(r.key))||r.method==="GET"&&(r.body!==undefined||r.key!==undefined))throw Error("NATIVE_ADMIN_INVALID_REQUEST");
 if(r.method==="POST"&&(!r.body||typeof r.body!=="object"||Array.isArray(r.body)))throw Error("NATIVE_ADMIN_INVALID_REQUEST");
 return r;
}
export async function nativeAdminRequest(value:unknown,credential:string,request:typeof fetch=fetch){
 const r=validateNativeRequest(value);
 if(!credential)throw Error("NATIVE_ADMIN_UNAVAILABLE");
 const response=await request("http://127.0.0.1:8090"+r.path,{method:r.method,redirect:"error",signal:AbortSignal.timeout(15000),headers:{"x-coordinator-admin-token":credential,...(r.method==="POST"?{"content-type":"application/json","idempotency-key":r.key!}:{})},...(r.method==="POST"?{body:JSON.stringify(r.body)}:{})});
 const body=await response.json() as {error?:{code?:string}};
 if(!response.ok){const code=body.error?.code;throw Error(typeof code==="string"&&/^[A-Z0-9_]{1,100}$/.test(code)?code:"NATIVE_ADMIN_REQUEST_FAILED");}
 return body;
}
async function main(){
 const raw=readFileSync(0);
 if(raw.length>65536)throw Error("NATIVE_ADMIN_REQUEST_TOO_LARGE");
 const result=await nativeAdminRequest(JSON.parse(raw.toString("utf8")),process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN??"");
 process.stdout.write(JSON.stringify(result)+"\n");
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e instanceof Error&&/^[A-Z0-9_]{1,100}$/.test(e.message)?e.message:"NATIVE_ADMIN_FAILED");process.exitCode=1;});
