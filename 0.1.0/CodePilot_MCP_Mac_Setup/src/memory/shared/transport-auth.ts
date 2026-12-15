import { createServer, request as httpsRequest, type ServerOptions } from "node:https";
import { TLSSocket } from "node:tls";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { IncomingMessage } from "node:http";
import { createCentralMemoryHandler } from "./central-api.js";
import { CentralMemoryStore, type Principal } from "./central-store.js";
import { SyncFailure } from "./memory-cache.js";

const ID=/^[A-Za-z0-9_-]{1,100}$/, KEY=/^repo_[a-f0-9]{64}$/, FP=/^[a-f0-9]{64}$/;
function fail():never{throw Error("SHARED_MEMORY_CONFIGURATION_INVALID");}
export function readPrivateFile(path:string,max=256*1024):Buffer{
  if(typeof path!=="string"||!isAbsolute(path))fail();
  const st=lstatSync(path);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>max||
    (process.platform!=="win32"&&(st.mode&0o077)!==0))fail();
  return readFileSync(path);
}
export type CertificateBinding=Readonly<{fingerprint_sha256:string;repository_key:string;principal:Principal}>;
export function certificateAuthenticator(entries:readonly CertificateBinding[]){
  if(!Array.isArray(entries)||entries.length<1||entries.length>256)fail();
  const bindings=new Map<string,Principal>();
  for(const e of entries){
    const p=e.principal;
    if(!FP.test(e.fingerprint_sha256)||!KEY.test(e.repository_key)||!p||
      ![p.tenant_id,p.device_id,p.account_id,p.enrollment_id].every(v=>typeof v==="string"&&ID.test(v))||
      !Number.isSafeInteger(p.generation)||p.generation<1)fail();
    const k=e.fingerprint_sha256+":"+e.repository_key;
    if(bindings.has(k))fail();
    bindings.set(k,Object.freeze({tenant_id:p.tenant_id,device_id:p.device_id,account_id:p.account_id,enrollment_id:p.enrollment_id,generation:p.generation}));
  }
  return async(req:IncomingMessage):Promise<Principal|null>=>{
    const socket=req.socket;
    if(!(socket instanceof TLSSocket)||!socket.authorized)return null;
    const fingerprint=socket.getPeerCertificate().fingerprint256?.replace(/:/g,"").toLowerCase();
    const repo=/^\/v1\/repositories\/(repo_[a-f0-9]{64})\//.exec(req.url??"")?.[1];
    return fingerprint&&repo?bindings.get(fingerprint+":"+repo)??null:null;
  };
}
export function createMemoryTlsServer(store:CentralMemoryStore,tls:Pick<ServerOptions,"key"|"cert"|"ca">,bindings:readonly CertificateBinding[]){
  return createServer({...tls,requestCert:true,rejectUnauthorized:true,minVersion:"TLSv1.2",
    requestTimeout:15000,headersTimeout:10000,keepAliveTimeout:5000},
    createCentralMemoryHandler(store,certificateAuthenticator(bindings)));
}
export type ClientTlsConfig=Readonly<{origin:string;ca_file:string;cert_file:string;key_file:string}>;
export function createTlsRequest(config:ClientTlsConfig){
  const origin=new URL(config.origin);
  if(origin.protocol!=="https:"||origin.username||origin.password||origin.pathname!=="/"||origin.search||origin.hash)fail();
  const ca=readPrivateFile(config.ca_file),cert=readPrivateFile(config.cert_file),key=readPrivateFile(config.key_file);
  return (relative:string,method:"GET"|"POST"="GET",payload?:unknown):Promise<Response>=>new Promise((resolve,reject)=>{
    if(!/^\/v1\/repositories\/repo_[a-f0-9]{64}\/(?:changes(?:\?[A-Za-z0-9_=&%-]+)?|claims(?:\/[A-Za-z0-9_-]{1,100}(?:\/review)?)?)$/.test(relative)){
      reject(new SyncFailure("invalid"));return;
    }
    const body=payload===undefined?undefined:JSON.stringify(payload);
    if(body!==undefined&&Buffer.byteLength(body)>16384){reject(new SyncFailure("invalid"));return;}
    const req=httpsRequest(new URL(relative,origin),{method,ca,cert,key,rejectUnauthorized:true,minVersion:"TLSv1.2",
      signal:AbortSignal.timeout(10000),agent:false,headers:body===undefined?{}:{"content-type":"application/json","content-length":Buffer.byteLength(body)}},res=>{
      const chunks:Buffer[]=[];let length=0;
      res.on("data",(chunk:Buffer)=>{length+=chunk.length;if(length>4*1024*1024){res.destroy(new Error("SHARED_MEMORY_RESPONSE_TOO_LARGE"));return;}chunks.push(chunk);});
      res.on("error",()=>reject(new SyncFailure("invalid")));
      res.on("end",()=>{const status=res.statusCode??500;
        if(status>=300&&status<400){reject(new SyncFailure("invalid"));return;}
        try{resolve(new Response(Buffer.concat(chunks),{status,headers:{"content-type":"application/json"}}));}
        catch{reject(new SyncFailure("invalid"));}
      });
    });
    req.on("error",(e:NodeJS.ErrnoException)=>{
      reject(new SyncFailure(["ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","ETIMEDOUT","ENOTFOUND","EAI_AGAIN"].includes(e.code??"")?"offline":"invalid"));
    });
    req.end(body);
  });
}
