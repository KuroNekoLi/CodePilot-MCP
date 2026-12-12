'use strict';
// Source version checks are only needed for legacy projections during the
// transition. Exact references stay within this material's owner namespace.
async function assertLegacySourceCurrent(tx,db,ref,versions){
 if(versions===undefined)return;
 const fail=()=>{throw Error('CONTENT_NOT_CURRENT');};
 if(ref.scope!=='private'||!Array.isArray(versions)||versions.length!==8)fail();
 const root='users/'+ref.ownerId+'/',base=root+'materials/'+ref.materialId;
 const required=new Set([base,base+'/subtitleTracks/en',base+'/subtitleTracks/zh',base+'/learningDocuments/current',
  root+'libraryChanges/materialDeleted_'+ref.materialId,root+'libraryChanges/materialTitle_'+ref.materialId]);
 const paths=new Set();
 let assets=0,identities=0;
 for(const v of versions){
  if(!v||typeof v.path!=='string'||paths.has(v.path))fail();
  paths.add(v.path);
  const relative=v.path.startsWith(root)?v.path.slice(root.length):'';
  if(required.has(v.path))required.delete(v.path);
  else if(/^mediaAssets\/[A-Za-z0-9_-]{1,128}$/.test(relative))assets++;
  else if(/^materialIdentities\/[a-f0-9]{64}$/.test(relative))identities++;
  else fail();
  if(v.seconds===null){
   if(v.nanoseconds!==null||![root+'libraryChanges/materialDeleted_'+ref.materialId,root+'libraryChanges/materialTitle_'+ref.materialId].includes(v.path))fail();
  }else if(!Number.isSafeInteger(v.seconds)||!Number.isInteger(v.nanoseconds)||v.nanoseconds<0||v.nanoseconds>=1000000000)fail();
 }
 if(required.size||assets!==1||identities!==1)fail();
 const rows=await tx.getAll(...versions.map(v=>db.doc(v.path)));
 if(rows.some((r,i)=>r.exists!==(versions[i].seconds!==null)||
   (r.exists&&(r.updateTime.seconds!==versions[i].seconds||r.updateTime.nanoseconds!==versions[i].nanoseconds))))fail();
}
module.exports={assertLegacySourceCurrent};
