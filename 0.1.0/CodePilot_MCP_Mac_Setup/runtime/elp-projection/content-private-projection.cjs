'use strict';
const {preparePrivateMigration,stagePrivateMigration}=require('./content-private-migration.cjs');
const {issueCoordinatorFence,revokeCoordinatorFence,revokeExpiredPredecessor}=require('./content-coordinator-authority.cjs');
const fail=code=>{throw Error(code);};
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sameAttempt=(a,b)=>a.publicationId===b.publicationId&&a.publicationGeneration===b.publicationGeneration&&a.executionAttempt===b.executionAttempt&&a.ownerId===b.ownerId&&a.materialId===b.materialId;
/** Private projection after legacy publisher readback. The only caller is the
 * trusted Publisher or Coordinator server; readClaim must query live central authority.
 * No credential or fence is returned to a worker. */
function createPrivateProjection({db,bucket,project,buildCandidate}){
 if(db.projectId!==project||bucket.name.length===0||typeof buildCandidate!=='function')fail('CONTENT_PROJECTION_CONFIG_INVALID');
 return async ({target,readback,readClaim})=>{
  if(target.project!==project||target.bucket!==bucket.name||typeof readClaim!=='function'||
    !['media','subtitle','learning_content'].every(k=>sha(readback?.[k])))fail('CONTENT_PROJECTION_INPUT_INVALID');
  const claim=await readClaim();
  if(!claim||claim.state!=='PUBLISHING'||!Number.isSafeInteger(claim.leaseUntilMs)||claim.leaseUntilMs<=Date.now()||claim.ownerId!==target.uid||claim.materialId!==target.material_id)fail('CONTENT_PROJECTION_TARGET_INVALID');
  const current=async()=>{const now=await readClaim();if(!now||now.state!=='PUBLISHING'||!sameAttempt(claim,now)||now.leaseUntilMs<=Date.now())fail('CONTENT_PROJECTION_LEASE_LOST');return now;};
  const plan=await preparePrivateMigration(db,bucket,{uid:target.uid,materialId:target.material_id,buildCandidate});
  for(const [kind,key] of [['audio','media'],['transcript','subtitle'],['learning','learning_content']]){
   const artifact=plan.manifest.artifacts.find(x=>x.kind===kind);
   if(artifact?.sha256!==readback[key])fail('CONTENT_PROJECTION_READBACK_MISMATCH');
  }
  const fresh=await current();
  // Recovery is explicit and only for an expired older target grant. A live
  // predecessor cannot be displaced; it needs a confirmed revoke.
  await revokeExpiredPredecessor(db,plan.ref,fresh);
  const fence=await issueCoordinatorFence(db,plan.ref,await current(),plan.bundle.manifestSha256);
  let receipt;
  try{
   receipt=await stagePrivateMigration(db,bucket,plan,{
    targetFence:fence,expectedGeneration:fence.expectedGeneration,generation:fence.generation,
    authorize:async()=>{await current();return true;}
   });
   const head=db.doc('users/'+target.uid+'/privateMaterials/'+target.material_id);
   await db.runTransaction(async tx=>{
    const row=await tx.get(head);
    await plan.sourceGuard(tx);
    if(!row.exists||row.data().generation!==receipt.generation||row.data().releaseId!==receipt.releaseId||
       row.data().manifestSha256!==plan.bundle.manifestSha256)fail('CONTENT_PROJECTION_READBACK_MISMATCH');
   },{readOnly:true});
   await current();
  }finally{
   await revokeCoordinatorFence(db,plan.ref,claim);
  }
  await current();
  return {schema_version:1,scope:'private',materialId:target.material_id,releaseId:receipt.releaseId,
   generation:receipt.generation,manifestSha256:plan.bundle.manifestSha256,pageCount:receipt.pageCount,
   publicationId:claim.publicationId,publicationGeneration:claim.publicationGeneration,executionAttempt:claim.executionAttempt};
 };
}
module.exports={createPrivateProjection};
