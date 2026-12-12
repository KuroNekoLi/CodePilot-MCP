'use strict';
const {createHash}=require('node:crypto');
const {assertFence,bindFence,verifyArtifacts}=require('./content-publication-fence.cjs');
const hash=v=>createHash('sha256').update(v).digest('hex');
const id=/^[A-Za-z0-9_-]{1,128}$/;
const validId=v=>typeof v==="string"&&id.test(v);
const word=/^[a-z]+(?:'[a-z]+)*$/;
const digest=/^[a-f0-9]{64}$/;
const PAGE=50, BATCH=80;
function fail(code){throw Error(code);}
function verifyBundle(bundle){
  if(typeof bundle?.manifestJson!=='string'||typeof bundle.indexJson!=='string'||
     Buffer.byteLength(bundle.manifestJson)>128*1024||Buffer.byteLength(bundle.indexJson)>12*1024*1024||
     hash(bundle.manifestJson)!==bundle.manifestSha256||hash(bundle.indexJson)!==bundle.indexSha256)fail('CONTENT_BUNDLE_DIGEST');
  const m=JSON.parse(bundle.manifestJson),idx=JSON.parse(bundle.indexJson);
  if(m.schemaVersion!==1||!validId(m.materialId)||!validId(m.releaseId)||
    !(m.scope==='platform'&&m.ownerId===null||m.scope==='private'&&typeof m.ownerId==='string'&&validId(m.ownerId))||
    typeof m.title!=='string'||!m.title.trim()||m.title.length>1024||
    !Array.isArray(m.artifacts)||m.artifacts.length<1||m.artifacts.length>128)fail('CONTENT_MANIFEST_INVALID');
  const slots=new Set();
  for(const a of m.artifacts){
    if(!/^[a-z][a-z0-9_-]{0,63}$/.test(a.slot)||! /^[a-z][a-z0-9_-]{0,63}$/.test(a.kind)||
      !digest.test(a.sha256)||!Number.isSafeInteger(a.byteLength)||a.byteLength<1||
      !Number.isSafeInteger(a.schemaVersion)||a.schemaVersion<1||
      !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(a.mediaType)||slots.has(a.slot))fail('CONTENT_ARTIFACT_INVALID');
    slots.add(a.slot);
  }
  const artifact=m.artifacts.find(a=>a.slot==='occurrence-en'&&a.kind==='occurrence');
  const transcript=m.artifacts.find(a=>a.slot==='transcript-en'&&a.kind==='transcript');
  if(!artifact||artifact.sha256!==bundle.indexSha256||artifact.byteLength!==Buffer.byteLength(bundle.indexJson)||
    !transcript||idx.transcriptSha256!==transcript.sha256||idx.schemaVersion!==1||idx.algorithm!=='english-token-v1'||
    !digest.test(idx.aliasSha256)||!Array.isArray(idx.postings)||idx.postings.length>100000)fail('CONTENT_INDEX_INVALID');
  const terms=new Map(),seen=new Set();
  for(const p of idx.postings){
    if(typeof p.lemma!=='string'||p.lemma.length>128||!word.test(p.lemma)||!validId(p.segmentId)||
      !Number.isSafeInteger(p.startMs)||!Number.isSafeInteger(p.endMs)||p.startMs<0||p.endMs<=p.startMs)fail('CONTENT_POSTING_INVALID');
    const k=JSON.stringify([p.lemma,p.segmentId]);
    if(seen.has(k))fail('CONTENT_POSTING_DUPLICATE');seen.add(k);
    if(!terms.has(p.lemma))terms.set(p.lemma,[]);
    terms.get(p.lemma).push({segmentId:p.segmentId,startMs:p.startMs,endMs:p.endMs});
  }
  return {m,idx,terms};
}
function headPath(ref){
  if(!validId(ref.materialId))fail('CONTENT_REF_INVALID');
  if(ref.scope==='platform'&&ref.ownerId===null)return 'platformMaterials/'+ref.materialId;
  if(ref.scope==='private'&&typeof ref.ownerId==='string'&&validId(ref.ownerId))return 'users/'+ref.ownerId+'/privateMaterials/'+ref.materialId;
  fail('CONTENT_REF_INVALID');
}
function pageId(lemma,page){return hash(lemma)+'-'+page;}
function searchScope(ref){return ref.scope==='platform'?'platform':'private:'+ref.ownerId;}
function searchKey(ref,page){return hash(JSON.stringify([headPath(ref),ref.releaseId]))+'-'+String(page).padStart(4,'0');}
function immutablePayload(value){const payloadJson=JSON.stringify(value);return {payloadJson,sha256:hash(payloadJson)};}
function same(a,b){return a?.sha256===b.sha256&&a?.payloadJson===b.payloadJson;}
/** Staging never changes visibility. All clients are denied direct access.
 * The injected publisher policy must authorize scope and verify actual artifact
 * bytes/rights before writing. This candidate is not exported as a callable. */
async function publishCandidate(db,bundle,{expectedGeneration,generation,authorizeAndVerify,targetFence,activationGuard,verifiedArtifacts,legacySourceVersions}){
  const {m,idx,terms}=verifyBundle(bundle);
  if(!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||!Number.isSafeInteger(generation)||generation<=expectedGeneration)fail('CONTENT_GENERATION_INVALID');
  if(typeof authorizeAndVerify!=='function'||await authorizeAndVerify(m,bundle)!==true)fail('CONTENT_PUBLICATION_DENIED');
  if(targetFence)bindFence(targetFence,'publish',m,bundle.manifestSha256,expectedGeneration,generation);
  const head=db.doc(headPath(m)),release=head.collection('releases').doc(m.releaseId);
  const pages=[];
  for(const [lemma,items] of terms){
    const total=Math.ceil(items.length/PAGE);
    for(let i=0;i<total;i++){
      const content={scope:m.scope,ownerId:m.ownerId,materialId:m.materialId,releaseId:m.releaseId};
      const value={...immutablePayload({lemma,page:i,nextPage:i+1<total?i+1:null,
        content,title:m.title,manifestSha256:bundle.manifestSha256,
        transcriptSha256:idx.transcriptSha256,postings:items.slice(i*PAGE,(i+1)*PAGE)}),
        searchScope:searchScope(content),lemma,sortKey:searchKey(content,i)};
      pages.push([release.collection('occurrencePages').doc(pageId(lemma,i)),value]);
    }
  }
  const releaseValue=immutablePayload({manifestJson:bundle.manifestJson,manifestSha256:bundle.manifestSha256,indexSha256:bundle.indexSha256,pageCount:pages.length});
  // Reserve the immutable release identity before staging pages. A concurrent
  // candidate with the same ID but different bytes cannot mix its pages.
  await db.runTransaction(async tx=>{
    const existing=await tx.get(release);
    if(existing.exists){if(!same(existing.data(),releaseValue))fail('CONTENT_RELEASE_IMMUTABLE');}
    else tx.create(release,releaseValue);
  });
  for(let i=0;i<pages.length;i+=BATCH){
    const batch=pages.slice(i,i+BATCH);
    await db.runTransaction(async tx=>{
      const reads=await tx.getAll(...batch.map(([r])=>r));
      for(let j=0;j<batch.length;j++){
        const [ref,value]=batch[j],snap=reads[j];
        if(snap.exists){const prior=snap.data();if(!same(prior,value)||prior.searchScope!==value.searchScope||prior.lemma!==value.lemma||prior.sortKey!==value.sortKey)fail('CONTENT_PAGE_IMMUTABLE');}
        else tx.create(ref,value);
      }
    });
  }
  // Re-check the caller's authority before the final CAS. Not a distributed
  // fence: the live authority/lease must be fenced at the target before cutover.
  if(await authorizeAndVerify(m,bundle)!==true)fail('CONTENT_PUBLICATION_DENIED');
  await db.runTransaction(async tx=>{
    const [current,staged]=await tx.getAll(head,release);
    if(targetFence)await assertFence(tx,db,m,targetFence);
    if(activationGuard)await activationGuard(tx);
    if(!staged.exists||!same(staged.data(),releaseValue))fail('CONTENT_STAGE_INVALID');
    const prior=current.exists?current.data():{generation:0,releaseId:null};
    if(prior.generation===generation&&prior.releaseId===m.releaseId&&prior.manifestSha256===bundle.manifestSha256){
      if(verifiedArtifacts&&(!Array.isArray(prior.verifiedArtifacts)||prior.verifiedArtifacts.length!==verifiedArtifacts.length||verifiedArtifacts.some((a,i)=>!['slot','sha256','generation','byteLength'].every(k=>a[k]===prior.verifiedArtifacts[i]?.[k]))))fail('CONTENT_ARTIFACT_GENERATION_CHANGED');
      if(legacySourceVersions&&(!Array.isArray(prior.legacySourceVersions)||prior.legacySourceVersions.length!==legacySourceVersions.length||legacySourceVersions.some((v,i)=>!['path','seconds','nanoseconds'].every(k=>v[k]===prior.legacySourceVersions[i]?.[k]))))fail('MIGRATION_SOURCE_CHANGED');
      return;
    }
    if(prior.generation!==expectedGeneration)fail('CONTENT_STALE_GENERATION');
    tx.set(head,{generation,releaseId:m.releaseId,manifestSha256:bundle.manifestSha256,...(verifiedArtifacts?{verifiedArtifacts}:{}),...(legacySourceVersions?{legacySourceVersions}:{})});
  });
  return {generation,releaseId:m.releaseId,pageCount:pages.length};
}
async function removeCandidate(db,ref,{expectedGeneration,generation,authorize,targetFence}){
  if(!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||!Number.isSafeInteger(generation)||generation<=expectedGeneration)fail('CONTENT_GENERATION_INVALID');
  if(typeof authorize!=='function'||await authorize(ref)!==true)fail('CONTENT_PUBLICATION_DENIED');
  if(targetFence)bindFence(targetFence,'remove',ref,null,expectedGeneration,generation);
  const head=db.doc(headPath(ref));
  await db.runTransaction(async tx=>{
    const snap=await tx.get(head),prior=snap.exists?snap.data():{generation:0};
    if(targetFence)await assertFence(tx,db,ref,targetFence);
    if(prior.generation===generation&&prior.releaseId===null)return;
    if(prior.generation!==expectedGeneration)fail('CONTENT_STALE_GENERATION');
    tx.set(head,{generation,releaseId:null,manifestSha256:null});
  });
}
/** Bounded lookup for one material, current release only. Auth is the verified
 * callable context, NOT request data. Platform grants are server-owned docs.
 * Cross-material search and lease/entitlement lifecycle are future work. */
async function lookupCandidate(db,auth,ref,lemma,{page=0}={}){
  if(!auth||typeof auth.uid!=='string'||!validId(auth.uid)||auth.token?.elpReadOnlyOwnerUid)fail('CONTENT_ACCESS_DENIED');
  if(!validId(ref.releaseId)||typeof lemma!=='string'||lemma.length>128||!word.test(lemma)||!Number.isSafeInteger(page)||page<0||page>2000)fail('CONTENT_QUERY_INVALID');
  if(ref.scope==='private'&&ref.ownerId!==auth.uid)fail('CONTENT_ACCESS_DENIED');
  const head=db.doc(headPath(ref));
  return db.runTransaction(async tx=>{
    const current=await tx.get(head);
    if(!current.exists||current.data().releaseId!==ref.releaseId)fail('CONTENT_NOT_CURRENT');
    if(ref.scope==='platform'){
      const grant=await tx.get(db.doc('users/'+auth.uid+'/platformContentGrants/'+ref.materialId));
      if(!grant.exists||grant.data().releaseId!==ref.releaseId||grant.data().allowed!==true)fail('CONTENT_ACCESS_DENIED');
    }
    const doc=await tx.get(head.collection('releases').doc(ref.releaseId).collection('occurrencePages').doc(pageId(lemma,page)));
    if(!doc.exists)return {postings:[],nextPage:null};
    const data=doc.data();
    if(hash(data.payloadJson)!==data.sha256)fail('CONTENT_PAGE_CORRUPT');
    const value=JSON.parse(data.payloadJson);
    if(value.lemma!==lemma||value.page!==page||value.postings.length>PAGE)fail('CONTENT_PAGE_CORRUPT');
    return value;
  });
}
// Production-intended entry points require an installed target fence AND
// actual bytes verification; legacy candidate helpers are fixture-only.
async function publishFencedCandidate(db,bundle,options){
  const {m}=verifyBundle(bundle);
  const {targetFence,expectedGeneration,generation,authorize,loadArtifact}=options;
  bindFence(targetFence,'publish',m,bundle.manifestSha256,expectedGeneration,generation);
  if(typeof authorize!=='function'||await authorize(m)!==true)fail('CONTENT_PUBLICATION_DENIED');
  const verifiedArtifacts=await verifyArtifacts(m,bundle,loadArtifact);
  return publishCandidate(db,bundle,{expectedGeneration,generation,targetFence,
    authorizeAndVerify:()=>authorize(m),activationGuard:options.activationGuard,verifiedArtifacts,legacySourceVersions:options.legacySourceVersions});
}
async function removeFencedCandidate(db,ref,options){
  bindFence(options.targetFence,'remove',ref,null,options.expectedGeneration,options.generation);
  return removeCandidate(db,ref,options);
}
module.exports={verifyBundle,publishCandidate,removeCandidate,lookupCandidate,publishFencedCandidate,removeFencedCandidate};
