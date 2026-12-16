import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { deserialize, serialize } from "node:v8";
import type { SkillExecutionInput } from "./bbc-skill-contract.js";
import type { CodexQualificationTransport } from "./codex-staging-provider.js";
import { digest } from "./schedule-policy.js";

const MAX_MESSAGE=40*1024*1024;
const UNAVAILABLE="BBC_STAGING_WORKER_UNAVAILABLE";
type Request=(method:string,value:unknown)=>Promise<unknown>;
type Answer={resolve:(value:unknown)=>void;reject:(error:Error)=>void};
type Message={id:number;method?:string;value?:unknown;error?:string};

export function stagingWorkerAddress(instance:string) {
  if(!/^p41-local-[a-f0-9]{12}$/.test(instance))throw Error(UNAVAILABLE);
  return {host:"127.0.0.1",port:18742};
}

function authenticatedPeer(socket:Socket, credential:string, role:"coordinator"|"worker", handle:Request) {
  if(!/^[A-Za-z0-9_-]{43}$/.test(credential))throw Error(UNAVAILABLE);
  const nonce=randomBytes(32).toString("hex");
  const other=role==="coordinator"?"worker":"coordinator";
  const mac=(side:string,first:string,second:string)=>
    createHmac("sha256",credential).update(["CodePilot P417 worker channel 1",side,first,second].join(":")).digest();
  const pending=new Map<number,Answer>();
  const parts:Buffer[]=[];
  let bytes=0,length:number|undefined,remote:string|undefined,authenticated=false,sequence=0,received=0;
  let ready!:()=>void,failed!:(error:Error)=>void;
  const established=new Promise<void>((resolve,reject)=>{ready=resolve;failed=reject;});
  const aborted=new AbortController();
  const timer=setTimeout(()=>socket.destroy(),5000);
  function send(message:unknown) {
    const payload=serialize(message);
    if(payload.length>MAX_MESSAGE)throw Error(UNAVAILABLE);
    const header=Buffer.alloc(4);header.writeUInt32BE(payload.length);
    socket.cork();
    socket.write(header);
    socket.write(payload);
    socket.uncork();
  }
  function consume(size:number) {
    const block=Buffer.allocUnsafe(size);
    let offset=0;
    while(offset<size){
      const part=parts[0]!;
      const taken=Math.min(part.length,size-offset);
      part.copy(block,offset,0,taken);
      offset+=taken;
      if(taken===part.length)parts.shift();else parts[0]=part.subarray(taken);
    }
    bytes-=size;
    return block;
  }
  function accept(message:Message|string|Buffer) {
    if(remote===undefined){
      if(typeof message!=="string"||!digest(message))throw Error(UNAVAILABLE);
      remote=message;
      send(mac(role,nonce,remote));
      return;
    }
    if(!authenticated){
      if(!Buffer.isBuffer(message)||message.length!==32||!timingSafeEqual(message,mac(other,remote,nonce)))
        throw Error(UNAVAILABLE);
      authenticated=true;
      clearTimeout(timer);
      ready();
      return;
    }
    if(!message||typeof message!=="object"||Buffer.isBuffer(message)||!Number.isSafeInteger(message.id)||message.id<1)
      throw Error(UNAVAILABLE);
    if(message.method!==undefined){
      if(message.id!==++received||typeof message.method!=="string"||message.method.length>32)throw Error(UNAVAILABLE);
      void Promise.resolve().then(()=>handle(message.method!,message.value)).then(
        value=>send({id:message.id,value}),error=>send({id:message.id,error:publicError(error)}),
      ).catch(()=>socket.destroy());
    }else{
      const reply=pending.get(message.id);
      if(!reply)throw Error(UNAVAILABLE);
      pending.delete(message.id);
      if(message.error)reply.reject(Error(publicError(Error(message.error))));else reply.resolve(message.value);
    }
  }
  socket.on("data",(chunk:Buffer)=>{
    try{
      parts.push(chunk);bytes+=chunk.length;
      if(bytes>MAX_MESSAGE+64*1024)throw Error(UNAVAILABLE);
      while(true){
        if(length===undefined){
          if(bytes<4)break;
          length=consume(4).readUInt32BE();
          if(length<1||length>(authenticated?MAX_MESSAGE:128))throw Error(UNAVAILABLE);
        }
        if(bytes<length)break;
        const value=deserialize(consume(length));
        length=undefined;
        accept(value);
      }
    }catch{socket.destroy();}
  });
  socket.on("error",()=>socket.destroy());
  socket.once("close",()=>{
    clearTimeout(timer);
    aborted.abort();
    failed(Error(UNAVAILABLE));
    for(const response of pending.values())response.reject(Error(UNAVAILABLE));
    pending.clear();
  });
  send(nonce);
  return {established,closed:aborted.signal,close:()=>socket.destroy(),
    async call<T>(method:string,value:unknown):Promise<T>{
      await established;
      if(aborted.signal.aborted||pending.size>=4)throw Error(UNAVAILABLE);
      const id=++sequence;
      return new Promise<T>((resolve,reject)=>{
        pending.set(id,{resolve:value=>resolve(value as T),reject});
        try {send({id,method,value});}
        catch(error){pending.delete(id);socket.destroy();reject(error);}
      });
    }};
}

function publicError(error:unknown) {
  const message=error instanceof Error?error.message:"";
  return /^(?:BBC|COORDINATOR|PUBLISHER)_[A-Z0-9_]{4,84}$/.test(message)?message:UNAVAILABLE;
}

export async function openStagingWorkerChannel(instance:string,credential:string,sid:string,address=stagingWorkerAddress(instance)) {
  let current:ReturnType<typeof authenticatedPeer>|undefined;
  let artifact:SkillExecutionInput["readArtifact"]|undefined;
  let allowedHashes:Set<string>|undefined;
  let permission:{intent:string;verify:()=>void|Promise<void>}|undefined;
  let authorized=false;
  let active=false;
  const sockets=new Set<Socket>();
  const server=createServer(socket=>{
    if(sockets.size>=2){socket.destroy();return;}
    sockets.add(socket);
    socket.once("close",()=>sockets.delete(socket));
    let admitted=false;
    const peer=authenticatedPeer(socket,credential,"coordinator",async(method,value)=>{
      if(method==="token"){
        if(admitted||current||value!==sid)throw Error(UNAVAILABLE);
        admitted=true;current=peer;
        return true;
      }
      if(!admitted||current!==peer)throw Error(UNAVAILABLE);
      if(method==="artifact"&&artifact&&typeof value==="string"&&allowedHashes?.has(value))
        return artifact(value);
      if(method==="dispatch"&&permission&&value===permission.intent&&!authorized){
        authorized=true;
        await permission.verify();
        return true;
      }
      throw Error(UNAVAILABLE);
    });
    peer.closed.addEventListener("abort",()=>{if(current===peer)current=undefined;});
    void peer.established.catch(()=>peer.close());
  });
  const listening=once(server,"listening");
  server.listen({...address,exclusive:true});
  await listening;
  async function call<T>(method:string,value:unknown,signal?:AbortSignal):Promise<T>{
    const peer=current;
    if(!peer||active||signal?.aborted)throw Error(UNAVAILABLE);
    active=true;
    const abort=()=>peer.close();
    signal?.addEventListener("abort",abort,{once:true});
    try{return await peer.call<T>(method,value);}
    finally{active=false;signal?.removeEventListener("abort",abort);}
  }
  async function stage<T>(method:string,input:SkillExecutionInput,text?:string):Promise<T>{
    if(active)throw Error(UNAVAILABLE);
    const {readArtifact,...wire}=input;
    artifact=readArtifact;
    allowedHashes=new Set();
    function collect(value:unknown) {
      if(digest(value))allowedHashes!.add(value);
      else if(value&&typeof value==="object")Object.values(value).forEach(collect);
    }
    collect(input.checkpoint);
    try {
      const until=Math.min(input.intent.deadlineMs,input.intent.leaseUntilMs??input.intent.deadlineMs);
      return await call<T>(method,{wire,text},AbortSignal.timeout(Math.max(1,Math.min(300_000,until-Date.now()))));
    } finally {artifact=undefined;allowedHashes=undefined;}
  }
  const transport:CodexQualificationTransport={
    kind:"official-cli",
    readUsage:()=>call("usage",null,AbortSignal.timeout(15_000)),
    async run(input){
      if(active||!input.beforeDispatch)throw Error(UNAVAILABLE);
      const {beforeDispatch,signal,...data}=input;
      permission={intent:input.intentId,verify:beforeDispatch};authorized=false;
      try{return await call("model",data,signal);}
      finally{permission=undefined;}
    },
  };
  const bound=server.address();
  if(!bound||typeof bound==="string")throw Error(UNAVAILABLE);
  return {address:{host:address.host,port:bound.port},ready:()=>!!current,call,stage,transport,close:async()=>{
    if(current&&!active)await call("shutdown",null,AbortSignal.timeout(3000)).catch(()=>{});
    for(const socket of sockets)socket.destroy();
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }};
}

export async function connectStagingWorker(instance:string,credential:string,sid:string,
  handle:(method:string,value:unknown,controls:{signal:AbortSignal;readArtifact:SkillExecutionInput["readArtifact"];dispatch:(intentId:string)=>Promise<void>})=>Promise<unknown>,
  address=stagingWorkerAddress(instance)) {
  const socket=createConnection(address);
  await once(socket,"connect");
  const peer=authenticatedPeer(socket,credential,"worker",(method,value)=>handle(method,value,{
    signal:peer.closed,readArtifact:hash=>peer.call("artifact",hash),
    async dispatch(intentId){if(await peer.call("dispatch",intentId)!==true)throw Error(UNAVAILABLE);},
  }));
  try{
    if(await peer.call("token",sid)!==true)throw Error(UNAVAILABLE);
    return peer;
  }catch(error){peer.close();throw error;}
}
