import { createHash, timingSafeEqual } from "node:crypto";

export type ContentRef = {scope:"platform";ownerId:null;materialId:string;releaseId:string} |
  {scope:"private";ownerId:string;materialId:string;releaseId:string};
export type BbcFirebaseTarget={project:string;bucket:string;uid:string;catalogScope?:"platform"|"private";firestoreBase?:string;storageBase?:string;storageApiBase?:string;storageUploadBase?:string};

export function publisherCredentialMatches(received:unknown, expected:string|undefined):boolean {
  if(typeof received!=="string" || typeof expected!=="string" || expected.length<32) return false;
  if(received.length<32)return false;
  const hash=(value:string)=>createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(received),hash(expected));
}
