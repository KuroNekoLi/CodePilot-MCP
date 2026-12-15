import { createHash, randomBytes } from "node:crypto";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON, type WebAuthnCredential } from "@simplewebauthn/server";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planOwnerBootstrap, initializeOwnerBootstrap, type BootstrapInput, type VerifyOwner } from "./owner-bootstrap.js";
import { readPrivateFile } from "./transport-auth.js";

const ID=/^[A-Za-z0-9_-]{1,100}$/, SHA=/^[a-f0-9]{64}$/, NUM=/^[1-9][0-9]{0,19}$/;
const FULL_NAME=/^[a-z0-9][a-z0-9_.-]{0,99}\/[a-z0-9][a-z0-9_.-]{0,99}$/;
const TTL=5*60*1000;
const OP="shared-memory.initialize.v1" as const;
type Scope=Readonly<{repository:string;repository_id:string;device_id:string;access:"read"|"write";reviewer:boolean}>;
export type DelegationPolicy=Readonly<{
  // Provisioned by a separate trusted owner mechanism, never from a request.
  audience:string;image_digest:string;account_id:string;tenant_id:string;
  origin:string;rp_id:string;owner_credential:WebAuthnCredential;owner_user_handle:string;scope:readonly Scope[];
}>;
type GrantPreview=Scope & {enrollment_id:string;generation:number;expires_at:number;certificate_sha256:string};
export type OwnerChallenge=Readonly<{
  schema:1;operation:typeof OP;audience:string;image_digest:string;account_id:string;tenant_id:string;
  nonce:string;issued_at:number;expires_at:number;plan_sha256:string;port:number;
  origin:string;rp_id:string;credential_sha256:string;
  grants:readonly GrantPreview[];
}>;
export type OwnerApproval=Readonly<{challenge_sha256:string;assertion:AuthenticationResponseJSON}>;
type BootstrapPlan=Awaited<ReturnType<typeof planOwnerBootstrap>>;
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function fail(code="DELEGATED_OWNER_INVALID"):never{throw Error(code);}
const B64=/^[A-Za-z0-9_-]+$/;
function b64(s:unknown,max:number):s is string{
  return typeof s==="string"&&s.length>0&&s.length<=max&&B64.test(s)&&Buffer.from(s,"base64url").toString("base64url")===s;
}
function credentialHash(p:DelegationPolicy){
  return digest([p.owner_credential.id,Buffer.from(p.owner_credential.publicKey).toString("base64url"),p.owner_user_handle,p.owner_credential.counter]);
}
function checkedPolicy(policy:DelegationPolicy){
  if(!policy||!ID.test(policy.audience)||!NUM.test(policy.account_id)||!ID.test(policy.tenant_id)||
    !/^sha256:[a-f0-9]{64}$/.test(policy.image_digest)||
    !policy.owner_credential||!b64(policy.owner_credential.id,2048)||!b64(policy.owner_user_handle,86)||
    !(policy.owner_credential.publicKey instanceof Uint8Array)||policy.owner_credential.publicKey.length<1||policy.owner_credential.publicKey.length>4096||
    !Number.isInteger(policy.owner_credential.counter)||policy.owner_credential.counter<0||policy.owner_credential.counter>0xffffffff||
    !Array.isArray(policy.scope)||policy.scope.length<1||policy.scope.length>32)fail();
  let url:URL;try{url=new URL(policy.origin);}catch{fail();}
  // A fixed HTTPS origin and exact host RP ID; do not accept caller-selected origins.
  if(url.protocol!=="https:"||url.origin!==policy.origin||url.hostname!==policy.rp_id||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(policy.rp_id))fail();
  const slots=new Set<string>(),repos=new Map<string,string>();
  for(const x of policy.scope){
    if(!FULL_NAME.test(x.repository)||!NUM.test(x.repository_id)||!ID.test(x.device_id)||
      !["read","write"].includes(x.access)||typeof x.reviewer!=="boolean"||(x.reviewer&&x.access!=="write"))fail();
    const slot=x.repository_id+":"+x.device_id;
    if(slots.has(slot)||repos.has(x.repository)&&repos.get(x.repository)!==x.repository_id)fail();
    slots.add(slot);repos.set(x.repository,x.repository_id);
  }
}
function preview(policy:DelegationPolicy,plan:BootstrapPlan):GrantPreview[]{
  const rows=plan.grants.map(g=>{
    const binding=plan.config.bindings.find(b=>b.principal.enrollment_id===g.enrollment_id);
    if(!binding)fail();
    return {repository:g.repository.full_name,repository_id:g.repository.repository_id,device_id:g.device_id,
      access:g.access,reviewer:g.reviewer,enrollment_id:g.enrollment_id,generation:g.generation,
      expires_at:g.expires_at,certificate_sha256:binding.fingerprint_sha256};
  });
  if(rows.length!==policy.scope.length||rows.some(g=>g.expires_at<=0||
    !policy.scope.some(s=>s.repository===g.repository&&s.repository_id===g.repository_id&&s.device_id===g.device_id&&s.access===g.access&&s.reviewer===g.reviewer)))fail("DELEGATED_OWNER_SCOPE_DENIED");
  return rows;
}
async function planned(home:string,input:BootstrapInput,policy:DelegationPolicy,verify:VerifyOwner,now:number){
  checkedPolicy(policy);
  if(input.account_id!==policy.account_id||input.tenant_id!==policy.tenant_id)fail("DELEGATED_OWNER_SCOPE_DENIED");
  const plan=await planOwnerBootstrap(home,input,verify,now);
  return {plan,grants:preview(policy,plan)};
}
function challengeShape(c:OwnerChallenge){
  if(!c||c.schema!==1||c.operation!==OP||!ID.test(c.audience)||!NUM.test(c.account_id)||!ID.test(c.tenant_id)||
    !/^sha256:[a-f0-9]{64}$/.test(c.image_digest)||!SHA.test(c.nonce)||!SHA.test(c.plan_sha256)||
    !Number.isSafeInteger(c.issued_at)||!Number.isSafeInteger(c.expires_at)||c.expires_at-c.issued_at!==TTL||
    !Number.isInteger(c.port)||c.port<1024||c.port>65535||typeof c.origin!=="string"||typeof c.rp_id!=="string"||!SHA.test(c.credential_sha256)||!Array.isArray(c.grants)||c.grants.length<1||c.grants.length>32)fail();
  const keys=["schema","operation","audience","image_digest","account_id","tenant_id","nonce","issued_at","expires_at","plan_sha256","port","origin","rp_id","credential_sha256","grants"];
  if(Object.keys(c).length!==keys.length||keys.some(k=>!Object.hasOwn(c,k)))fail();
  for(const g of c.grants){
    const keys=["repository","repository_id","device_id","access","reviewer","enrollment_id","generation","expires_at","certificate_sha256"];
    if(!g||Object.keys(g).length!==keys.length||keys.some(k=>!Object.hasOwn(g,k))||
      !FULL_NAME.test(g.repository)||!NUM.test(g.repository_id)||!ID.test(g.device_id)||!ID.test(g.enrollment_id)||
      !["read","write"].includes(g.access)||typeof g.reviewer!=="boolean"||(g.reviewer&&g.access!=="write")||
      g.generation!==1||!Number.isSafeInteger(g.expires_at)||!SHA.test(g.certificate_sha256))fail();
  }
}
// Domain-separated bytes bind a unique host challenge to the full deployment.
// A WebAuthn ceremony authenticates the enrolled owner, not a trusted display:
// a separately protected top-level Owner Portal must show and confirm the plan.
export function ownerApprovalBytes(c:OwnerChallenge):Buffer{
  challengeShape(c);
  return Buffer.from(JSON.stringify([OP,c.schema,c.audience,c.image_digest,c.account_id,c.tenant_id,c.nonce,c.issued_at,c.expires_at,c.plan_sha256,c.port,c.origin,c.rp_id,c.credential_sha256,
    c.grants.map(g=>[g.repository,g.repository_id,g.device_id,g.access,g.reviewer,g.enrollment_id,g.generation,g.expires_at,g.certificate_sha256])]));
}
function challengeHash(c:OwnerChallenge){return createHash("sha256").update(ownerApprovalBytes(c)).digest("hex");}
function checkTime(c:OwnerChallenge,now:number){
  if(!Number.isSafeInteger(now)||now<c.issued_at||now>=c.expires_at||c.grants.some(g=>g.expires_at<=now))fail("DELEGATED_OWNER_EXPIRED");
}
function directory(home:string){
  const dir=join(home,"delegated-owner");
  try{mkdirSync(dir,{mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
  const st=lstatSync(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||(process.platform!=="win32"&&((st.mode&0o077)!==0||st.uid!==process.getuid?.())))fail();
  return dir;
}
// Host-only contract. Provider callback is a trusted server dependency, never
// a caller-supplied identity assertion. No self-enrollment or remote trust root.
export async function issueOwnerChallenge(home:string,input:BootstrapInput,policy:DelegationPolicy,verify:VerifyOwner,now?:number):Promise<OwnerChallenge>{
  const clock=()=>now??Date.now();
  const {plan,grants}=await planned(home,input,policy,verify,clock());
  const issued=clock();
  const c:OwnerChallenge={schema:1,operation:OP,audience:policy.audience,image_digest:policy.image_digest,
    account_id:policy.account_id,tenant_id:policy.tenant_id,nonce:randomBytes(32).toString("hex"),
    issued_at:issued,expires_at:issued+TTL,plan_sha256:plan.plan_sha256,port:plan.config.port,
    origin:policy.origin,rp_id:policy.rp_id,credential_sha256:credentialHash(policy),grants};
  challengeShape(c);checkTime(c,issued);
  const dir=directory(home);
  writeFileSync(join(dir,"challenge.json"),JSON.stringify(c)+"\n",{mode:0o600,flag:"wx"});
  return c;
}
function storedChallenge(home:string,policy:DelegationPolicy,now:number){
  checkedPolicy(policy);
  const dir=directory(home);
  const c=JSON.parse(readPrivateFile(join(dir,"challenge.json"),65536).toString("utf8")) as OwnerChallenge;
  challengeShape(c);checkTime(c,now);
  if(c.audience!==policy.audience||c.image_digest!==policy.image_digest||c.account_id!==policy.account_id||c.tenant_id!==policy.tenant_id||
    c.origin!==policy.origin||c.rp_id!==policy.rp_id||c.credential_sha256!==credentialHash(policy))
    fail("DELEGATED_OWNER_AUDIENCE_DENIED");
  const used=join(dir,"consumed-"+c.nonce+".json");
  if(existsSync(used))fail("DELEGATED_OWNER_REPLAY");
  return {c,used};
}
export async function prepareOwnerAuthentication(home:string,policy:DelegationPolicy,now=Date.now()){
  const {c}=storedChallenge(home,policy,now);
  const options=await generateAuthenticationOptions({
    rpID:policy.rp_id,allowCredentials:[{id:policy.owner_credential.id}],
    challenge:Buffer.from(challengeHash(c),"hex"),userVerification:"required",timeout:c.expires_at-now,
  });
  return {challenge:structuredClone(c),challenge_sha256:challengeHash(c),options};
}
// Use the maintained WebAuthn implementation, require UP and UV, and reject
// embedded/cross-origin ceremonies. No boolean "owner authenticated" input.
export async function acceptOwnerApproval(home:string,input:BootstrapInput,policy:DelegationPolicy,verify:VerifyOwner,approval:OwnerApproval,now?:number){
  const clock=()=>now??Date.now();
  const {c,used}=storedChallenge(home,policy,clock());
  if(!approval||Object.keys(approval).length!==2||approval.challenge_sha256!==challengeHash(c)||
    !approval.assertion||Buffer.byteLength(JSON.stringify(approval))>65536)fail("DELEGATED_OWNER_ASSERTION_DENIED");
  const response=approval.assertion;
  if(response.id!==policy.owner_credential.id||response.rawId!==policy.owner_credential.id||
    response.type!=="public-key"||!response.response||
    !b64(response.response.clientDataJSON,8192)||!b64(response.response.authenticatorData,16384)||!b64(response.response.signature,16384)||
    (response.response.userHandle!==undefined&&response.response.userHandle!==null&&response.response.userHandle!==policy.owner_user_handle))
    fail("DELEGATED_OWNER_ASSERTION_DENIED");
  let newCounter:number;
  try{
    const data=JSON.parse(Buffer.from(response.response.clientDataJSON,"base64url").toString("utf8"));
    if(data.crossOrigin!==undefined&&data.crossOrigin!==false||data.topOrigin!==undefined)fail();
    const result=await verifyAuthenticationResponse({response,expectedChallenge:Buffer.from(challengeHash(c),"hex").toString("base64url"),
      expectedOrigin:policy.origin,expectedRPID:policy.rp_id,expectedType:"webauthn.get",
      credential:policy.owner_credential,requireUserVerification:true});
    if(!result.verified||!result.authenticationInfo.userVerified||result.authenticationInfo.credentialID!==policy.owner_credential.id)fail();
    newCounter=result.authenticationInfo.newCounter;
  }catch{fail("DELEGATED_OWNER_ASSERTION_DENIED");}
  const {plan,grants}=await planned(home,input,policy,verify,clock());
  if(plan.plan_sha256!==c.plan_sha256||plan.config.port!==c.port||digest(grants)!==digest(c.grants))
    fail("DELEGATED_OWNER_PLAN_CHANGED");
  // First initialization is one-shot. Persist the updated counter with the
  // exclusive consumption receipt before any grant is written. Future
  // ceremonies require independently persisted credential state and recovery.
  const consumed=clock();checkTime(c,consumed);
  writeFileSync(used,JSON.stringify({challenge_sha256:challengeHash(c),plan_sha256:c.plan_sha256,consumed_at:consumed,new_counter:newCounter})+"\n",{mode:0o600,flag:"wx"});
  return initializeOwnerBootstrap(home,input,verify,c.plan_sha256,consumed);
}
