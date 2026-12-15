import { createHash, randomBytes, verify as verifySignature, type KeyObject } from "node:crypto";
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
  issuer_public_key:KeyObject;scope:readonly Scope[];
}>;
type GrantPreview=Scope & {enrollment_id:string;generation:number;expires_at:number;certificate_sha256:string};
export type OwnerChallenge=Readonly<{
  schema:1;operation:typeof OP;audience:string;image_digest:string;account_id:string;tenant_id:string;
  nonce:string;issued_at:number;expires_at:number;plan_sha256:string;port:number;
  grants:readonly GrantPreview[];
}>;
export type OwnerApproval=Readonly<{challenge_sha256:string;signature:string}>;
type BootstrapPlan=Awaited<ReturnType<typeof planOwnerBootstrap>>;
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
function fail(code="DELEGATED_OWNER_INVALID"):never{throw Error(code);}
function checkedPolicy(policy:DelegationPolicy){
  if(!policy||!ID.test(policy.audience)||!NUM.test(policy.account_id)||!ID.test(policy.tenant_id)||
    !/^sha256:[a-f0-9]{64}$/.test(policy.image_digest)||
    policy.issuer_public_key?.type!=="public"||policy.issuer_public_key.asymmetricKeyType!=="ec"||
    policy.issuer_public_key.asymmetricKeyDetails?.namedCurve!=="prime256v1"||
    !Array.isArray(policy.scope)||policy.scope.length<1||policy.scope.length>32)fail();
  const slots=new Set<string>(),repos=new Map<string,string>();
  for(const x of policy.scope){
    if(!FULL_NAME.test(x.repository)||!NUM.test(x.repository_id)||!ID.test(x.device_id)||
      !["read","write"].includes(x.access)||typeof x.reviewer!=="boolean"||(x.reviewer&&x.access!=="write"))fail();
    const slot=x.repository_id+":"+x.device_id;
    if(slots.has(slot)||repos.has(x.repository)&&repos.get(x.repository)!==x.repository_id)fail();
    slots.add(slot);repos.set(x.repository,x.repository_id);
  }
}
// This is only a prospective plan from trusted policy, NOT a live GitHub
// identity check. No grant may be created with this callback alone.
function policyVerifier(policy:DelegationPolicy):VerifyOwner{
  return async full_name=>{
    const scope=policy.scope.find(s=>s.repository===full_name);
    if(!scope)fail("DELEGATED_OWNER_SCOPE_DENIED");
    return {account_id:policy.account_id,repository_id:scope.repository_id,full_name,admin:true};
  };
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
async function planned(home:string,input:BootstrapInput,policy:DelegationPolicy,now:number){
  checkedPolicy(policy);
  if(input.account_id!==policy.account_id||input.tenant_id!==policy.tenant_id)fail("DELEGATED_OWNER_SCOPE_DENIED");
  const plan=await planOwnerBootstrap(home,input,policyVerifier(policy),now);
  return {plan,grants:preview(policy,plan)};
}
function challengeShape(c:OwnerChallenge){
  if(!c||c.schema!==1||c.operation!==OP||!ID.test(c.audience)||!NUM.test(c.account_id)||!ID.test(c.tenant_id)||
    !/^sha256:[a-f0-9]{64}$/.test(c.image_digest)||!SHA.test(c.nonce)||!SHA.test(c.plan_sha256)||
    !Number.isSafeInteger(c.issued_at)||!Number.isSafeInteger(c.expires_at)||c.expires_at-c.issued_at!==TTL||
    !Number.isInteger(c.port)||c.port<1024||c.port>65535||!Array.isArray(c.grants)||c.grants.length<1||c.grants.length>32)fail();
  const keys=["schema","operation","audience","image_digest","account_id","tenant_id","nonce","issued_at","expires_at","plan_sha256","port","grants"];
  if(Object.keys(c).length!==keys.length||keys.some(k=>!Object.hasOwn(c,k)))fail();
  for(const g of c.grants){
    const keys=["repository","repository_id","device_id","access","reviewer","enrollment_id","generation","expires_at","certificate_sha256"];
    if(!g||Object.keys(g).length!==keys.length||keys.some(k=>!Object.hasOwn(g,k))||
      !FULL_NAME.test(g.repository)||!NUM.test(g.repository_id)||!ID.test(g.device_id)||!ID.test(g.enrollment_id)||
      !["read","write"].includes(g.access)||typeof g.reviewer!=="boolean"||(g.reviewer&&g.access!=="write")||
      g.generation!==1||!Number.isSafeInteger(g.expires_at)||!SHA.test(g.certificate_sha256))fail();
  }
}
// Domain-separated bytes for a native owner signer. The signer must show the
// complete challenge and require actual user presence; it is NOT implemented
// as an MCP signing endpoint or an ordinary PEM private key loader.
export function ownerApprovalBytes(c:OwnerChallenge):Buffer{
  challengeShape(c);
  return Buffer.from(JSON.stringify([OP,c.schema,c.audience,c.image_digest,c.account_id,c.tenant_id,c.nonce,c.issued_at,c.expires_at,c.plan_sha256,c.port,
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
// Trusted host only. A single outstanding challenge per first initialization.
// No network listener and no remote provisioning of trust anchors.
export async function issueOwnerChallenge(home:string,input:BootstrapInput,policy:DelegationPolicy,now=Date.now()):Promise<OwnerChallenge>{
  const {plan,grants}=await planned(home,input,policy,now);
  const c:OwnerChallenge={schema:1,operation:OP,audience:policy.audience,image_digest:policy.image_digest,
    account_id:policy.account_id,tenant_id:policy.tenant_id,nonce:randomBytes(32).toString("hex"),
    issued_at:now,expires_at:now+TTL,plan_sha256:plan.plan_sha256,port:plan.config.port,grants};
  challengeShape(c);
  const dir=directory(home);
  writeFileSync(join(dir,"challenge.json"),JSON.stringify(c)+"\n",{mode:0o600,flag:"wx"});
  return c;
}
// Owner-side preparation: check GitHub using the actual native provider
// adapter, before presenting the complete challenge in the owner UI.
// Returning bytes does not confer authority; only an independent, pinned
// native signer can produce a valid approval.
export async function verifyOwnerChallengeForApproval(c:OwnerChallenge,verify:VerifyOwner,now=Date.now()){
  challengeShape(c);checkTime(c,now);
  for(const repo of new Map(c.grants.map(g=>[g.repository,g.repository_id]))){
    const v=await verify(repo[0]);
    if(v.account_id!==c.account_id||v.repository_id!==repo[1]||v.full_name.toLowerCase()!==repo[0]||v.admin!==true)
      fail("DELEGATED_OWNER_PROVIDER_DENIED");
  }
  return {challenge_sha256:challengeHash(c),bytes:ownerApprovalBytes(c),challenge:structuredClone(c)};
}
// This verifier trusts a separately enrolled, user-presence-protected
// signing identity to attest the exact plan and fresh provider check.
// LocalOwnerProof and caller-supplied keys are not accepted.
export async function acceptOwnerApproval(home:string,input:BootstrapInput,policy:DelegationPolicy,approval:OwnerApproval,now=Date.now()){
  checkedPolicy(policy);
  const dir=directory(home);
  const c=JSON.parse(readPrivateFile(join(dir,"challenge.json"),65536).toString("utf8")) as OwnerChallenge;
  challengeShape(c);checkTime(c,now);
  if(c.audience!==policy.audience||c.image_digest!==policy.image_digest||c.account_id!==policy.account_id||c.tenant_id!==policy.tenant_id)
    fail("DELEGATED_OWNER_AUDIENCE_DENIED");
  if(!approval||Object.keys(approval).length!==2||approval.challenge_sha256!==challengeHash(c)||
    typeof approval.signature!=="string"||!(/^[A-Za-z0-9+/]{80,104}={0,2}$/.test(approval.signature)))
    fail("DELEGATED_OWNER_SIGNATURE_DENIED");
  if(!verifySignature("sha256",ownerApprovalBytes(c),policy.issuer_public_key,Buffer.from(approval.signature,"base64")))
    fail("DELEGATED_OWNER_SIGNATURE_DENIED");
  const used=join(dir,"consumed-"+c.nonce+".json");
  if(existsSync(used))fail("DELEGATED_OWNER_REPLAY");
  const {plan,grants}=await planned(home,input,policy,now);
  if(plan.plan_sha256!==c.plan_sha256||plan.config.port!==c.port||digest(grants)!==digest(c.grants))
    fail("DELEGATED_OWNER_PLAN_CHANGED");
  // Consume before side effect; an interrupted or failed attempt cannot
  // replay the signed approval. Recovery needs a new independently reviewed
  // challenge; no automatic grant or state overwrite.
  writeFileSync(used,JSON.stringify({challenge_sha256:challengeHash(c),plan_sha256:c.plan_sha256,consumed_at:now})+"\n",{mode:0o600,flag:"wx"});
  return initializeOwnerBootstrap(home,input,policyVerifier(policy),c.plan_sha256,now);
}
