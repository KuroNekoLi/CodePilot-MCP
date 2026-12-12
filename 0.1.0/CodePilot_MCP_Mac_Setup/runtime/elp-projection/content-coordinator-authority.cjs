'use strict';
const {createHash}=require('node:crypto');
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const fail=()=>{throw Error('CONTENT_AUTHORITY_REJECTED');};
function compare(a,b){return a.publicationGeneration-b.publicationGeneration||a.executionAttempt-b.executionAttempt;}
function pathFor(r){
 if(!id(r.materialId)||r.scope!=='private'||!id(r.ownerId))fail();
 return 'users/'+r.ownerId+'/privateMaterials/'+r.materialId;
}
function validate(r,claim,now){
 pathFor(r);
 if(!id(claim?.publicationId)||!positive(claim.publicationGeneration)||
    !positive(claim.executionAttempt)||!positive(claim.leaseUntilMs)||
    claim.leaseUntilMs<=now||claim.leaseUntilMs>now+120000||
    claim.materialId!==r.materialId||claim.ownerId!==r.ownerId||
    claim.state!=='PUBLISHING')fail();
}
const sameClaim=(a,b)=>a.publicationId===b.publicationId&&compare(a,b)===0;
/**
 * Trusted coordinator-side adapter only. Never expose to workers or accept
 * a caller-supplied claim. The host must supply a fresh claim from SQLite
 * and serialize issue/revoke with that publication's lifecycle. Target
 * revocation must complete BEFORE permitting a replacement claim.
 * No platform rights are inferred from legacy private publication.
 */
async function issueCoordinatorFence(db,ref,claim,bundleDigest,{clock=Date.now}={}){
 validate(ref,claim,clock());
 if(!id(ref.releaseId)||!sha(bundleDigest))fail();
 const head=db.doc(pathFor(ref)),control=head.collection('publicationControl').doc('fence');
 return db.runTransaction(async tx=>{
  const now=clock();
  validate(ref,claim,now);
  const [h,f]=await tx.getAll(head,control);
  const previous=f.exists?f.data():null,prior=h.exists?h.data():{generation:0};
  if(previous&&!previous.coordinatorClaim)fail();
  if(previous){
   const order=compare(claim,previous.coordinatorClaim);
   if(order<0||order>0&&previous.active===true)fail();
   if(order===0){
    if(!sameClaim(claim,previous.coordinatorClaim)||previous.active!==true||
       previous.releaseId!==ref.releaseId||previous.manifestSha256!==bundleDigest||
       previous.expiresAtMs<=now)fail();
    // Do not revive expired or revoked attempts; renewals require explicit
    // lease lifecycle wiring. Exact replay returns the original grant.
    return Object.fromEntries(['epoch','operationId','generation','expectedGeneration','expiresAtMs','action','releaseId','manifestSha256'].map(k=>[k,previous[k]]));
   }
  }
  if(!Number.isSafeInteger(prior.generation)||prior.generation<0||
     prior.generation>=Number.MAX_SAFE_INTEGER||previous?.epoch===Number.MAX_SAFE_INTEGER)fail();
  const fence={epoch:(previous?.epoch??0)+1,
   operationId:createHash('sha256').update(JSON.stringify([claim.publicationId,claim.publicationGeneration,claim.executionAttempt])).digest('hex'),
   expectedGeneration:prior.generation,generation:prior.generation+1,
   expiresAtMs:claim.leaseUntilMs,action:'publish',releaseId:ref.releaseId,manifestSha256:bundleDigest};
  tx.set(control,{...fence,active:true,coordinatorClaim:{publicationId:claim.publicationId,
    publicationGeneration:claim.publicationGeneration,executionAttempt:claim.executionAttempt}});
  return fence;
 });
}
async function revokeCoordinatorFence(db,ref,claim){
 const head=db.doc(pathFor(ref)),control=head.collection('publicationControl').doc('fence');
 await db.runTransaction(async tx=>{
  const f=await tx.get(control),prior=f.exists?f.data():null;
  if(!prior?.coordinatorClaim||!sameClaim(prior.coordinatorClaim,claim))fail();
  if(prior.active===true)tx.update(control,{active:false});
 });
}
async function revokeExpiredPredecessor(db,ref,claim,{clock=Date.now}={}){
 validate(ref,claim,clock());
 const control=db.doc(pathFor(ref)).collection('publicationControl').doc('fence');
 await db.runTransaction(async tx=>{
  const now=clock();validate(ref,claim,now);
  const row=await tx.get(control);
  if(!row.exists)return;
  const prior=row.data();
  if(!prior.coordinatorClaim)fail();
  const order=compare(claim,prior.coordinatorClaim);
  if(order<0||order===0&&!sameClaim(claim,prior.coordinatorClaim))fail();
  if(order>0&&prior.active===true){
   if(!positive(prior.expiresAtMs)||prior.expiresAtMs>now)fail();
   tx.update(control,{active:false});
  }
 });
}
module.exports={issueCoordinatorFence,revokeCoordinatorFence,revokeExpiredPredecessor};
