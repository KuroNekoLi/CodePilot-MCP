'use strict';
const {createHash}=require('node:crypto');
const {createContentStorage}=require('./content-storage.cjs');
const {publishFencedCandidate,verifyBundle}=require('./content-vnext.cjs');
const {assertFence,bindFence}=require('./content-publication-fence.cjs');
const hash=b=>createHash('sha256').update(b).digest('hex');
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const length=(v,max)=>Number.isSafeInteger(v)&&v>0&&v<=max;
const fail=code=>{throw Error(code);};
const MAX_BUFFERED=64*1024*1024;
function common(v,uid,materialId){
 return v?.schemaVersion===1&&v.ownerId===uid&&v.materialId===materialId;
}
/** Bounded, internal rehearsal/backfill path. No direct client route.
 * Supports the legacy immutable, bilingual zero-offset publication format.
 * Other source formats must be separately adapted, never guessed. */
async function preparePrivateMigration(db,bucket,{uid,materialId,buildCandidate}){
 if(!id(uid)||!id(materialId)||typeof buildCandidate!=='function')fail('MIGRATION_INPUT_INVALID');
 const root='users/'+uid+'/',materialPath=root+'materials/'+materialId;
 const capture=await db.runTransaction(async tx=>{
  const materialRef=db.doc(materialPath),mSnap=await tx.get(materialRef),m=mSnap.data();
  if(!common(m,uid,materialId)||m.status!=='cloudReady'||!id(m.audioAssetId)||!sha(m.assetSha256))fail('MIGRATION_MATERIAL_INVALID');
  const refs=[db.doc(root+'mediaAssets/'+m.audioAssetId),
   db.doc(materialPath+'/subtitleTracks/en'),db.doc(materialPath+'/subtitleTracks/zh'),
   db.doc(materialPath+'/learningDocuments/current'),
   db.doc(root+'libraryChanges/materialDeleted_'+materialId),
   db.doc(root+'libraryChanges/materialTitle_'+materialId),
   db.doc(root+'materialIdentities/'+m.assetSha256)];
  const snaps=await tx.getAll(...refs);
  const [asset,en,zh,learning,tombstone,title,identity]=snaps.map(s=>s.data());
  if(tombstone!==undefined)fail('MIGRATION_TOMBSTONED');
  if(!asset||asset.schemaVersion!==1||asset.ownerId!==uid||asset.assetId!==m.audioAssetId||
    asset.sha256!==m.assetSha256||asset.byteLength!==m.byteLength||asset.mediaType!==m.mediaType||
    !length(m.byteLength,MAX_BUFFERED)||!['audio/mpeg','audio/mp4'].includes(m.mediaType)||
    m.storagePath!==root+'assets/'+m.audioAssetId+'/'+m.assetSha256||asset.storagePath!==m.storagePath||
    !common(identity,uid,materialId)||identity.sha256!==m.assetSha256)fail('MIGRATION_ASSET_INVALID');
  if(!common(en,uid,materialId)||!common(zh,uid,materialId)||
    !/^en(?:-[a-z0-9]{2,8})*$/i.test(en.languageTag)||!/^zh(?:-[a-z0-9]{2,8})*$/i.test(zh.languageTag)||
    en.cueProjection!=='bilingual'||zh.cueProjection!=='bilingual'||en.offsetMs!==0||zh.offsetMs!==0||
    !sha(en.sha256)||en.sha256!==zh.sha256||en.byteLength!==zh.byteLength||!length(en.byteLength,2*1024*1024)||
    en.storagePath!==root+'subtitles/'+materialId+'/'+en.sha256||zh.storagePath!==en.storagePath)fail('MIGRATION_TRANSCRIPT_UNSUPPORTED');
  if(!common(learning,uid,materialId)||!sha(learning.sha256)||!length(learning.byteLength,2*1024*1024)||
    ![root+'learning/'+materialId+'/'+learning.sha256,root+'learning/'+materialId+'/current'].includes(learning.storagePath))fail('MIGRATION_LEARNING_UNSUPPORTED');
  if(title&&(title.ownerId!==uid||title.entityId!==materialId||title.field!=='materialTitle'))fail('MIGRATION_TITLE_INVALID');
  const name=title?.value??m.title;
  if(typeof name!=='string'||!name.trim()||name.length>1024)fail('MIGRATION_TITLE_INVALID');
  const sources=[
   {slot:'audio',kind:'audio',sha256:m.assetSha256,byteLength:m.byteLength,mediaType:m.mediaType,schemaVersion:1,path:m.storagePath},
   {slot:'transcript-en',kind:'transcript',sha256:en.sha256,byteLength:en.byteLength,mediaType:'text/plain',schemaVersion:1,path:en.storagePath},
   {slot:'learning',kind:'learning',sha256:learning.sha256,byteLength:learning.byteLength,mediaType:'application/json',schemaVersion:1,path:learning.storagePath}];
  if(sources.reduce((n,a)=>n+a.byteLength,0)>MAX_BUFFERED)fail('MIGRATION_BUFFER_LIMIT');
  const observations=[mSnap,...snaps].map(s=>({path:s.ref.path,version:s.exists?s.updateTime:null}));
  return {name,sources,observations};
 },{readOnly:true});
 const bytes=new Map();
 for(const a of capture.sources){
  const file=bucket.file(a.path),[meta]=await file.getMetadata();
  const generation=String(meta.generation??'');
  if(Number(meta.size)!==a.byteLength||!/^\d+$/.test(generation))fail('MIGRATION_SOURCE_BYTES_MISMATCH');
  const chunks=[];let n=0;const h=createHash('sha256');
  for await(const chunk of bucket.file(a.path,{generation}).createReadStream()){
   n+=chunk.length;if(n>a.byteLength)fail('MIGRATION_SOURCE_BYTES_MISMATCH');h.update(chunk);chunks.push(chunk);
  }
  if(n!==a.byteLength||h.digest('hex')!==a.sha256)fail('MIGRATION_SOURCE_BYTES_MISMATCH');
  bytes.set(a.slot,Buffer.concat(chunks,n));
 }
 const releaseId='legacy-'+hash(JSON.stringify([uid,materialId,capture.name,'english-token-v1',capture.sources.map(a=>[a.slot,a.sha256,a.byteLength])]));
 const ref={scope:'private',ownerId:uid,materialId,releaseId};
 const descriptors=capture.sources.filter(a=>a.kind!=='transcript').map(({path,...a})=>a);
 const bundle=buildCandidate({ref,title:capture.name,subtitle:bytes.get('transcript-en'),subtitleSha256:capture.sources[1].sha256,artifacts:descriptors});
 const manifest=JSON.parse(bundle.manifestJson);
 if(manifest.scope!==ref.scope||manifest.ownerId!==uid||manifest.materialId!==materialId||manifest.releaseId!==releaseId)fail('MIGRATION_CANDIDATE_SCOPE');
 bytes.set('occurrence-en',Buffer.from(bundle.indexJson));
 for(const a of manifest.artifacts){
  const b=bytes.get(a.slot);
  if(!b||b.length!==a.byteLength||hash(b)!==a.sha256)fail('MIGRATION_CANDIDATE_BYTES');
 }
 if(manifest.artifacts.length!==bytes.size)fail('MIGRATION_CANDIDATE_INCOMPLETE');
 const sourceGuard=async tx=>{
  const now=await tx.getAll(...capture.observations.map(o=>db.doc(o.path)));
  if(now.some((s,i)=>s.exists!==(capture.observations[i].version!==null)||
    (s.exists&&!s.updateTime.isEqual(capture.observations[i].version))))fail('MIGRATION_SOURCE_CHANGED');
 };
 const legacySourceVersions=capture.observations.map(o=>({path:o.path,seconds:o.version?.seconds??null,nanoseconds:o.version?.nanoseconds??null}));
 return {ref,bundle,manifest,bytes,sourceGuard,legacySourceVersions};
}
/** Caller supplies independently issued target fence; never issues its own.
 * Legacy paths are read only. Staged objects may remain on interrupted migration. */
async function stagePrivateMigration(db,bucket,plan,options){
 if(plan.ref.scope!=='private'||plan.manifest.scope!=='private')fail('MIGRATION_CANDIDATE_SCOPE');
 if(typeof options.authorize!=='function'||await options.authorize(plan.manifest)!==true)fail('CONTENT_PUBLICATION_DENIED');
 const {m}=verifyBundle(plan.bundle);
 if(m.scope!=='private'||m.ownerId!==plan.ref.ownerId||m.materialId!==plan.ref.materialId||m.releaseId!==plan.ref.releaseId)fail('MIGRATION_CANDIDATE_SCOPE');
 bindFence(options.targetFence,'publish',m,plan.bundle.manifestSha256,options.expectedGeneration,options.generation);
 // Reject revoked/invalid permits and changed source before incurring copy cost.
 // Final activation repeats both checks inside the visibility transaction.
 await db.runTransaction(async tx=>{
  await assertFence(tx,db,m,options.targetFence);
  await plan.sourceGuard(tx);
 },{readOnly:true});
 const store=createContentStorage(bucket);
 for(const a of m.artifacts){
  const object='users/'+plan.ref.ownerId+'/contentArtifacts/'+plan.ref.materialId+'/'+a.sha256;
  await store.stage(object,plan.bytes.get(a.slot),a.mediaType);
 }
 return publishFencedCandidate(db,plan.bundle,{...options,loadArtifact:store.load,activationGuard:plan.sourceGuard,legacySourceVersions:plan.legacySourceVersions});
}
module.exports={preparePrivateMigration,stagePrivateMigration};
