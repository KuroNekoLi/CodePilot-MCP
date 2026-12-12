'use strict';
const {createHash}=require('node:crypto');
const hash=v=>createHash('sha256').update(v).digest('hex');
const pathPattern=/^(?:platform-content\/[A-Za-z0-9_-]{1,128}\/artifacts|users\/[A-Za-z0-9_-]{1,128}\/contentArtifacts\/[A-Za-z0-9_-]{1,128})\/([a-f0-9]{64})$/;
function check(path,length){
 const match=typeof path==='string'&&path.match(pathPattern);
 if(!match||!Number.isSafeInteger(length)||length<1||length>210*1024*1024)throw Error('CONTENT_ARTIFACT_INVALID');
 return match[1];
}
function createContentStorage(bucket){
 async function pin(path,length){
  check(path,length);
  const [meta]=await bucket.file(path).getMetadata();
  const generation=String(meta.generation??'');
  if(Number(meta.size)!==length||!/^\d+$/.test(generation))throw Error('CONTENT_ARTIFACT_MISMATCH');
  return {generation,file:bucket.file(path,{generation})};
 }
 async function load(path,length){
  const {generation,file}=await pin(path,length);
  return {generation,stream:file.createReadStream()};
 }
 async function read(path,length){
  const expected=check(path,length);
  if(length>2*1024*1024)throw Error('CONTENT_ARTIFACT_LIMIT');
  const {file}=await pin(path,length);
  const [bytes]=await file.download();
  if(bytes.length!==length||hash(bytes)!==expected)throw Error('CONTENT_ARTIFACT_MISMATCH');
  return bytes;
 }
 // Trusted publisher staging helper, never a client endpoint.
 async function stage(path,bytes,mediaType){
  if(!Buffer.isBuffer(bytes))throw Error('CONTENT_ARTIFACT_INVALID');
  const expected=check(path,bytes.length);
  if(hash(bytes)!==expected)throw Error('CONTENT_ARTIFACT_MISMATCH');
  const file=bucket.file(path);
  // Avoid rewriting on ordinary retries. The generation precondition remains
  // required for concurrent creators after a not-found response.
  let existing;
  try{existing=await pin(path,bytes.length);}catch(error){
   if(Number(error?.code)!==404)throw error;
   try{
    await file.save(bytes,{resumable:false,metadata:{contentType:mediaType},
      preconditionOpts:{ifGenerationMatch:0}});
   }catch(writeError){
    if(Number(writeError?.code)!==412)throw writeError;
   }
   existing=await pin(path,bytes.length);
  }
  const {generation,file:pinned}=existing;
  const h=createHash('sha256');let total=0;
  for await(const chunk of pinned.createReadStream()){
   total+=chunk.length;if(total>bytes.length)throw Error('CONTENT_ARTIFACT_MISMATCH');
   h.update(chunk);
  }
  if(total!==bytes.length||h.digest('hex')!==expected)throw Error('CONTENT_ARTIFACT_MISMATCH');
  return {path,generation,sha256:expected,byteLength:total};
 }
 async function signRead(audio,expires){
  check(audio.objectPath,audio.byteLength);
  const file=bucket.file(audio.objectPath,{generation:audio.objectGeneration});
  const [meta]=await file.getMetadata();
  if(String(meta.generation)!==audio.objectGeneration||Number(meta.size)!==audio.byteLength||
    meta.contentType!==audio.mediaType)throw Error('CONTENT_ARTIFACT_MISMATCH');
  const [url]=await file.getSignedUrl({version:'v4',action:'read',expires,
    queryParams:{generation:audio.objectGeneration}});
  return url;
 }
 return {stage,load,read,signRead};
}
module.exports={createContentStorage};
