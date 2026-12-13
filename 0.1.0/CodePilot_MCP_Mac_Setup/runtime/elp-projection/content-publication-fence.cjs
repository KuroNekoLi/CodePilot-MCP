'use strict';
const {createHash}=require('node:crypto');
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const fail=()=>{throw Error('CONTENT_FENCE_REJECTED');};
function refPath(ref){
  if(!id(ref.materialId))fail();
  if(ref.scope==='platform'&&ref.ownerId===null)return 'platformMaterials/'+ref.materialId;
  if(ref.scope==='private'&&id(ref.ownerId))return 'users/'+ref.ownerId+'/privateMaterials/'+ref.materialId;
  fail();
}
function fenceRef(db,ref){return db.doc(refPath(ref)+'/publicationControl/fence');}
function validateFence(f){
  if(!f||!positive(f.epoch)||!id(f.operationId)||!positive(f.generation)||
     !Number.isSafeInteger(f.expectedGeneration)||f.expectedGeneration<0||
     f.generation<=f.expectedGeneration||!positive(f.expiresAtMs)||
     !['publish','remove'].includes(f.action)||
     !(f.action==='publish'?id(f.releaseId)&&sha(f.manifestSha256):f.releaseId===null&&f.manifestSha256===null))fail();
}
const fields=['epoch','operationId','generation','expectedGeneration','expiresAtMs','action','releaseId','manifestSha256'];
function same(a,b){return fields.every(k=>a[k]===b[k]);}
/** Internal authority adapter only. Caller must be an independently trusted
 * coordinator/admin; do not expose as a worker callable. Epoch is monotonic
 * per target, and revoke cannot be reversed by replaying an equal epoch. */
async function installFence(db,ref,fence){
  validateFence(fence);
  const target=fenceRef(db,ref);
  await db.runTransaction(async tx=>{
    const snap=await tx.get(target),prior=snap.exists?snap.data():null;
    if(prior&&prior.epoch>fence.epoch)fail();
    if(prior&&prior.epoch===fence.epoch){
      if(prior.active!==true||!same(prior,fence))fail();
      return;
    }
    tx.set(target,{...Object.fromEntries(fields.map(k=>[k,fence[k]])),active:true});
  });
}
async function revokeFence(db,ref,epoch){
  if(!positive(epoch))fail();
  const target=fenceRef(db,ref);
  await db.runTransaction(async tx=>{
    const snap=await tx.get(target),prior=snap.exists?snap.data():null;
    if(prior&&prior.epoch>epoch)fail();
    tx.set(target,{epoch,active:false});
  });
}
async function assertFence(tx,db,ref,expected,now=Date.now){
  validateFence(expected);
  const snap=await tx.get(fenceRef(db,ref)),current=snap.exists?snap.data():null;
  if(!current||current.active!==true||!same(current,expected)||current.expiresAtMs<=now())fail();
}
function bindFence(f,action,m,manifestSha256,expectedGeneration,generation){
  validateFence(f);
  if(f.action!==action||f.expectedGeneration!==expectedGeneration||f.generation!==generation||
    f.releaseId!==(action==='publish'?m.releaseId:null)||f.manifestSha256!==manifestSha256)fail();
}
/** Verifies bytes as a stream with a hard bound; loader must pin the object
 * generation and only resolve canonical scoped, content-addressed paths. */
async function verifyArtifacts(manifest,bundle,loadArtifact){
  if(typeof loadArtifact!=='function')throw Error('CONTENT_ARTIFACT_VERIFIER_REQUIRED');
  let total=0;
  const verified=[];
  for(const a of manifest.artifacts){
    if(a.byteLength>210*1024*1024||(total+=a.byteLength)>512*1024*1024)throw Error('CONTENT_ARTIFACT_LIMIT');
    const path=(manifest.scope==='platform'?'platform-content/'+manifest.materialId:
      'users/'+manifest.ownerId+'/contentArtifacts/'+manifest.materialId)+(manifest.scope==='platform'?'/artifacts/':'/')+a.sha256;
    const {generation,stream}=await loadArtifact(path,a.byteLength);
    if(typeof generation!=='string'||! /^[1-9][0-9]{0,29}$/.test(generation)||!stream)throw Error('CONTENT_ARTIFACT_GENERATION_REQUIRED');
    const h=createHash('sha256');let n=0;
    for await(const chunk of stream){
      if(!Buffer.isBuffer(chunk)&&!(chunk instanceof Uint8Array))throw Error('CONTENT_ARTIFACT_INVALID');
      n+=chunk.byteLength;if(n>a.byteLength)throw Error('CONTENT_ARTIFACT_MISMATCH');
      h.update(chunk);
    }
    if(n!==a.byteLength||h.digest('hex')!==a.sha256)throw Error('CONTENT_ARTIFACT_MISMATCH');
    verified.push({slot:a.slot,sha256:a.sha256,generation,byteLength:n});
  }
  return verified.sort((a,b)=>a.slot<b.slot?-1:a.slot>b.slot?1:0);
}
module.exports={installFence,revokeFence,assertFence,bindFence,verifyArtifacts};
