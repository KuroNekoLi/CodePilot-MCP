import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,rm,readFile,chmod,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {X509Certificate} from "node:crypto";
import {CentralMemoryStore,type Grant} from "./central-store.js";
import {resolveRepositoryIdentity} from "./repository-identity.js";
import {certificateAuthenticator,createMemoryTlsServer,createTlsRequest,readPrivateFile} from "./transport-auth.js";
import {createDeltaTransport} from "./delta-client.js";
const repo=resolveRepositoryIdentity("fixture",{host:"github.com",full_name:"owner/repo"},{id:"123",full_name:"owner/repo",can_read:true});
const grant:Grant={tenant_id:"fixture",device_id:"fixture_device",account_id:"42",enrollment_id:"fixture_enrollment",generation:1,repository:repo,access:"read",reviewer:false,expires_at:10000};
test("certificate mapping rejects duplicate bindings and spoofed plain HTTP headers",async()=>{
 const entry={fingerprint_sha256:"a".repeat(64),repository_key:repo.repository_key,principal:grant};
 assert.throws(()=>certificateAuthenticator([entry,entry]),/CONFIGURATION_INVALID/);
 const verify=certificateAuthenticator([entry]);
 assert.equal(await verify({socket:{authorized:true},url:"/v1/repositories/"+repo.repository_key+"/changes",headers:{"x-client-cert":entry.fingerprint_sha256}} as never),null);
});
test("private configuration rejects relative paths and unsafe file permissions",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"shared-config-"));try{
  const path=join(dir,"config.json");await writeFile(path,"{}",{mode:0o600});
  assert.equal(readPrivateFile(path).toString(),"{}");assert.throws(()=>readPrivateFile("relative.json"),/CONFIGURATION_INVALID/);
  if(process.platform!=="win32"){await chmod(path,0o644);assert.throws(()=>readPrivateFile(path),/CONFIGURATION_INVALID/);}
 }finally{await rm(dir,{recursive:true,force:true});}
});
let opensslAvailable=true;try{execFileSync("openssl",["version"],{stdio:"ignore"});}catch{opensslAvailable=false;}
test("real mutual TLS verifies certificate binding, rejects unregistered certificate and revoked grant",{skip:!opensslAvailable},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"memory-tls-"));
 const file=(name:string)=>join(dir,name);
 const ssl=(...args:string[])=>execFileSync("openssl",args,{cwd:dir,stdio:"ignore",timeout:15000});
 const store=new CentralMemoryStore(file("central.db"),()=>1000);
 let server:ReturnType<typeof createMemoryTlsServer>|undefined;
 try{
  // Ephemeral test certificates only. Never persist credentials to the repository.
  ssl("req","-x509","-newkey","rsa:2048","-nodes","-keyout","ca.key","-out","ca.pem","-days","1","-subj","/CN=Fixture CA");
  for(const name of ["server","registered","unregistered"]){
    ssl("req","-newkey","rsa:2048","-nodes","-keyout",name+".key","-out",name+".csr","-subj","/CN="+(name==="server"?"localhost":name));
    await writeFile(file(name+".ext"),name==="server"?"subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n":"extendedKeyUsage=clientAuth\n");
    ssl("x509","-req","-in",name+".csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out",name+".pem","-days","1","-extfile",name+".ext");
    await chmod(file(name+".pem"),0o600);await chmod(file(name+".key"),0o600);
  }
  await chmod(file("ca.pem"),0o600);
  store.installGrant(grant);
  const fingerprint=new X509Certificate(await readFile(file("registered.pem"))).fingerprint256.replace(/:/g,"").toLowerCase();
  server=createMemoryTlsServer(store,{key:await readFile(file("server.key")),cert:await readFile(file("server.pem")),ca:await readFile(file("ca.pem"))},[
    {fingerprint_sha256:fingerprint,repository_key:repo.repository_key,principal:grant}]);
  const listener=server;
  await new Promise<void>((resolve,reject)=>{listener.once("error",reject);listener.listen(0,"127.0.0.1",resolve);});
  const addr=listener.address();assert.ok(addr&&typeof addr==="object");
  const transport=(name:string)=>createDeltaTransport(createTlsRequest({origin:"https://127.0.0.1:"+addr.port,ca_file:file("ca.pem"),cert_file:file(name+".pem"),key_file:file(name+".key")}));
  const request={repository_key:repo.repository_key,after:0,limit:1};
  const page=await transport("registered")(request) as {repository_key:string};assert.equal(page.repository_key,repo.repository_key);
  await assert.rejects(transport("unregistered")(request),/DENIED/);
  store.revokeGrant(grant.enrollment_id);await assert.rejects(transport("registered")(request),/DENIED/);
 }finally{if(server?.listening)await new Promise<void>(resolve=>server!.close(()=>resolve()));store.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
