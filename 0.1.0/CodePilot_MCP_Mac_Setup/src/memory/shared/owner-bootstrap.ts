import { createHash, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { CentralMemoryStore, type Grant } from "./central-store.js";
import { parseGitHubOrigin, resolveRepositoryIdentity } from "./repository-identity.js";
import { certificateAuthenticator, readPrivateFile, type CertificateBinding } from "./transport-auth.js";

const ID=/^[A-Za-z0-9_-]{1,100}$/;
const HASH=/^[a-f0-9]{64}$/;
const MAX_GRANT=365*24*60*60*1000;
type Device={device_id:string;enrollment_id:string;generation:number;certificate_file:string;
  repository:string;repository_id:string;access:"read"|"write";reviewer:boolean;expires_at:number};
export type BootstrapInput={tenant_id:string;account_id:string;port:number;devices:Device[]};
type OwnerVerification={account_id:string;repository_id:string;full_name:string;admin:boolean};
export type VerifyOwner=(fullName:string)=>Promise<OwnerVerification>;
type ServerConfig={database:string;host:"127.0.0.1";port:number;ca_file:string;cert_file:string;key_file:string;bindings:CertificateBinding[]};
type BootstrapPlan={schema:1;home:string;config:ServerConfig;grants:Grant[];tls_digest:string;plan_sha256:string};
function fail():never{throw Error("SHARED_MEMORY_BOOTSTRAP_INVALID");}
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function id(v:unknown):asserts v is string{if(typeof v!=="string"||!ID.test(v))fail();}
function shape(v:unknown,keys:string[]){
  if(!v||typeof v!=="object"||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k)))fail();
}
function checkHome(home:string){
  if(!isAbsolute(home)||realpathSync(home)!==home)fail();
  const s=lstatSync(home);if(!s.isDirectory()||s.isSymbolicLink()||(process.platform!=="win32"&&((s.mode&0o077)!==0||s.uid!==process.getuid?.())))fail();
  return home;
}
function checkTlsDirectory(home:string){
  const dir=join(home,"tls"),s=lstatSync(dir);
  if(!s.isDirectory()||s.isSymbolicLink()||(process.platform!=="win32"&&((s.mode&0o077)!==0||s.uid!==process.getuid?.())))fail();
}
function assertAbsent(path:string){
  try{lstatSync(path);}catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return;throw e;}
  throw Error("SHARED_MEMORY_BOOTSTRAP_ALREADY_INITIALIZED");
}
function checkCert(cert:X509Certificate,ca:X509Certificate,now:number,purpose:string){
  const start=Date.parse(cert.validFrom),end=Date.parse(cert.validTo);
  if(cert.ca||!Number.isFinite(start)||!Number.isFinite(end)||now<start||now>=end||
    !cert.checkIssued(ca)||!cert.verify(ca.publicKey)||!cert.keyUsage?.includes(purpose))fail();
  return end;
}
// Planning reads only trusted native files and provider metadata; never fetches
// credentials or creates the state directory. Initial deployment is restricted
// to a single explicit GitHub account with repository admin permission.
export async function planOwnerBootstrap(home:string,input:BootstrapInput,verify:VerifyOwner,now=Date.now()):Promise<BootstrapPlan>{
  checkHome(home);checkTlsDirectory(home);assertAbsent(join(home,"state"));
  shape(input,["tenant_id","account_id","port","devices"]);id(input.tenant_id);id(input.account_id);
  if(!Number.isSafeInteger(input.port)||input.port<1024||input.port>65535||
     !Array.isArray(input.devices)||input.devices.length<1||input.devices.length>32)fail();
  const tls=join(home,"tls"),ca_file=join(tls,"ca.pem"),cert_file=join(tls,"server.pem"),key_file=join(tls,"server.key");
  const caBytes=readPrivateFile(ca_file),serverBytes=readPrivateFile(cert_file),keyBytes=readPrivateFile(key_file);
  const ca=new X509Certificate(caBytes),server=new X509Certificate(serverBytes);
  if(!ca.ca||now<Date.parse(ca.validFrom)||now>=Date.parse(ca.validTo))fail();
  checkCert(server,ca,now,"1.3.6.1.5.5.7.3.1");
  if(!server.checkIP("127.0.0.1"))fail();
  createSecureContext({ca:caBytes,cert:serverBytes,key:keyBytes,minVersion:"TLSv1.2"});
  const grants:Grant[]=[],bindings:CertificateBinding[]=[];
  const seen=new Set<string>(),enrollments=new Set<string>(),certificateOwners=new Map<string,string>();
  const verified=new Map<string,OwnerVerification>();
  for(const d of input.devices){
    shape(d,["device_id","enrollment_id","generation","certificate_file","repository","repository_id","access","reviewer","expires_at"]);
    id(d.device_id);id(d.enrollment_id);
    if(enrollments.has(d.enrollment_id)||!Number.isSafeInteger(d.generation)||d.generation!==1||
      !["read","write"].includes(d.access)||typeof d.reviewer!=="boolean"||(d.reviewer&&d.access!=="write")||
      !Number.isSafeInteger(d.expires_at)||d.expires_at<=now||d.expires_at>now+MAX_GRANT||
      typeof d.certificate_file!=="string"||!/^device-[A-Za-z0-9_-]{1,80}\.pem$/.test(d.certificate_file)||
      typeof d.repository!=="string")fail();
    const locator=parseGitHubOrigin("https://github.com/"+d.repository);
    let v=verified.get(locator.full_name);
    if(!v){v=await verify(locator.full_name);verified.set(locator.full_name,v);}
    if(v.account_id!==input.account_id||v.repository_id!==d.repository_id||v.admin!==true)fail();
    const repository=resolveRepositoryIdentity(input.tenant_id,locator,{id:v.repository_id,full_name:v.full_name,can_read:true});
    const slot=repository.repository_key+":"+d.device_id;if(seen.has(slot))fail();
    seen.add(slot);enrollments.add(d.enrollment_id);
    const cert=new X509Certificate(readPrivateFile(join(tls,d.certificate_file)));
    const end=checkCert(cert,ca,now,"1.3.6.1.5.5.7.3.2");
    if(d.expires_at>end||d.expires_at>Date.parse(ca.validTo))fail();
    const fp=cert.fingerprint256.replace(/:/g,"").toLowerCase(),prior=certificateOwners.get(fp);
    if(prior&&prior!==d.device_id)fail();certificateOwners.set(fp,d.device_id);
    const principal={tenant_id:input.tenant_id,device_id:d.device_id,account_id:input.account_id,enrollment_id:d.enrollment_id,generation:d.generation};
    grants.push({...principal,repository,access:d.access,reviewer:d.reviewer,expires_at:d.expires_at});
    bindings.push({fingerprint_sha256:fp,repository_key:repository.repository_key,principal});
  }
  certificateAuthenticator(bindings);
  const config:ServerConfig={database:join(home,"state","memory.sqlite3"),host:"127.0.0.1",port:input.port,ca_file,cert_file,key_file,bindings};
  const body={schema:1 as const,home,config,grants,tls_digest:digest([ca.fingerprint256,server.fingerprint256])};
  return {...body,plan_sha256:digest(body)};
}
// Only the owner-native CLI calls this after an explicit terminal confirmation.
// Recompute plan from live files/provider before writing. A fresh private staging
// directory is renamed into place only after all grants and readbacks pass.
export async function initializeOwnerBootstrap(home:string,input:BootstrapInput,verify:VerifyOwner,approvedHash:string,now=Date.now()){
  if(!HASH.test(approvedHash))fail();
  const plan=await planOwnerBootstrap(home,input,verify,now);
  if(plan.plan_sha256!==approvedHash)throw Error("SHARED_MEMORY_BOOTSTRAP_PLAN_CHANGED");
  const target=dirname(plan.config.database);assertAbsent(target);
  // Exclusive lock prevents two supported bootstrap processes from racing.
  const lock=join(home,".bootstrap-lock");mkdirSync(lock,{mode:0o700});
  let staging:string|undefined;
  try{
    assertAbsent(target);staging=mkdtempSync(join(home,".memory-bootstrap-"));
    const store=new CentralMemoryStore(join(staging,"memory.sqlite3"),()=>now);
    try{
      for(const g of plan.grants)store.installGrant(g);
      for(const g of plan.grants){
        const page=store.changes(g,g.repository.repository_key);
        if(page.high_water!==0||page.events.length!==0)fail();
      }
    }finally{store.close();}
    writeFileSync(join(staging,"server.json"),JSON.stringify(plan.config,null,2)+"\n",{mode:0o600,flag:"wx"});
    writeFileSync(join(staging,"bootstrap-receipt.json"),JSON.stringify({schema:1,plan_sha256:plan.plan_sha256,grants:plan.grants.length,initialized_at:new Date(now).toISOString()},null,2)+"\n",{mode:0o600,flag:"wx"});
    assertAbsent(target);renameSync(staging,target);staging=undefined;
    return {status:"INITIALIZED",plan_sha256:plan.plan_sha256,grants:plan.grants.length,service_started:false};
  }finally{
    if(staging)rmSync(staging,{recursive:true,force:true});
    rmdirSync(lock);
  }
}
