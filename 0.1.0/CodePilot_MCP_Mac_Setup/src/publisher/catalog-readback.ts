import { createHash } from "node:crypto";
import {
  readCatalogV3Projection, type CatalogExpected, type CatalogV3Readback, type FirebaseOwnerClient,
} from "../workflows/bbc-firebase-sync.js";
import { CATALOG_PROTOCOL_3, CATALOG_PROTOCOL_3_DIGEST } from "./catalog-contract.js";
import { commandDigest, type PublicationBinding } from "../coordinator/schedule-policy.js";

export interface SyntheticCatalogReader extends Pick<FirebaseOwnerClient,"readDoc"> {
  readonly mode:typeof CATALOG_PROTOCOL_3.authority;
  readonly target:PublicationBinding["target"];
  readObject(key:string):Promise<AsyncIterable<Uint8Array>|null>;
  /** The trusted fixture pins this Catalog state through synchronous local acceptance. */
  isCurrent(proof:CatalogV3Readback):boolean;
}
export type CatalogIdentity = {
  readonly binding:PublicationBinding; readonly runId:string; readonly jobId:string;
  readonly materialId:string; readonly pointerDigest:string;
};
export function catalogInboxBinding(identity:CatalogIdentity) {
  return commandDigest([CATALOG_PROTOCOL_3_DIGEST,identity]);
}

/** Independent reader of the existing V3 paths. No query, list, write, or arbitrary object URL. */
export async function verifyPublicationCatalog(reader:SyntheticCatalogReader,identity:CatalogIdentity,expected:CatalogExpected) {
  const {binding,materialId}=identity,uid=binding.target.ownerUid;
  if(reader.mode!==CATALOG_PROTOCOL_3.authority||commandDigest(reader.target)!==commandDigest(binding.target)||
    binding.catalogHash!==CATALOG_PROTOCOL_3_DIGEST||materialId!=="bbc_"+binding.videoId||materialId!==expected.materialId)
    return null;
  const payloadHash=catalogInboxBinding(identity), inboxId=binding.publicationId;
  const base=["users",uid],material=[...base,"materials",materialId];
  const media=`users/${uid}/assets/${expected.assetId}/${expected.mediaHash}`;
  const subtitle=`users/${uid}/subtitles/${materialId}/${expected.subtitleHash}`;
  const learning=`users/${uid}/learning/${materialId}/${expected.learningHash}`;
  async function fields(path:string[],match:Record<string,unknown>) {
    const doc=await reader.readDoc(path);
    return !!doc&&Object.entries(match).every(([key,value])=>doc.fields[key]===value);
  }
  async function object(path:string,bytes:number,sha256:string) {
    const stream=await reader.readObject(path);
    if(!stream) return false;
    const hash=createHash("sha256");
    let size=0;
    for await(const chunk of stream) {
      size+=chunk.byteLength;
      if(size>bytes) return false;
      hash.update(chunk);
    }
    return size===bytes&&hash.digest("hex")===sha256;
  }
  const proof=await readCatalogV3Projection(reader,uid,expected,
    {service:CATALOG_PROTOCOL_3.authority,publication_id:binding.publicationId,generation:binding.generation},inboxId,payloadHash,async()=>{
      const results=await Promise.all([
        fields([...base,"publicationGenerations",materialId],{ownerId:uid,materialId,generation:binding.generation,publicationId:binding.publicationId,payloadHash}),
        fields([...base,"materialIdentities",expected.mediaHash],{schemaVersion:1,ownerId:uid,materialId,sha256:expected.mediaHash}),
        fields([...base,"mediaAssets",expected.assetId],{schemaVersion:1,ownerId:uid,assetId:expected.assetId,sha256:expected.mediaHash,
          byteLength:expected.mediaBytes,storagePath:media}),
        fields(material,{schemaVersion:1,ownerId:uid,materialId,title:expected.title,audioAssetId:expected.assetId,
          assetSha256:expected.mediaHash,byteLength:expected.mediaBytes,storagePath:media,status:"cloudReady",payloadHash}),
        ...(["en","zh-TW"] as const).map(languageTag=>fields([...material,"subtitleTracks",languageTag.split("-")[0]!],
          {schemaVersion:1,ownerId:uid,materialId,languageTag,sha256:expected.subtitleHash,
            byteLength:expected.subtitleBytes,storagePath:subtitle,cueProjection:"bilingual"})),
        fields([...material,"learningDocuments","current"],{schemaVersion:1,ownerId:uid,materialId,
          documentId:expected.documentId,sha256:expected.learningHash,byteLength:expected.learningBytes,storagePath:learning}),
      ]);
      if(!results.every(Boolean)) return false;
      return (await Promise.all([object(media,expected.mediaBytes,expected.mediaHash),
        object(subtitle,expected.subtitleBytes,expected.subtitleHash),object(learning,expected.learningBytes,expected.learningHash)])).every(Boolean);
    });
  return proof && {proof,payloadHash,materialId,canonicalLearningHash:expected.learningHash};
}
