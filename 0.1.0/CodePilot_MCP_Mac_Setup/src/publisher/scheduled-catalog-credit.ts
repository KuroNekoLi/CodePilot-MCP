import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { commandDigest, digest, identifier } from "../coordinator/schedule-policy.js";
import { readCatalogV3Projection, type CatalogExpected, type CatalogV3Readback, type FirebaseOwnerClient, type FirestoreDoc } from "../workflows/bbc-firebase-sync.js";
import type { openScheduledPublication } from "./scheduled-publication.js";

type Publication=NonNullable<Awaited<ReturnType<ReturnType<typeof openScheduledPublication>["committed"]>>>;
type Reader=Pick<FirebaseOwnerClient,"readDoc"|"storageMetadata"|"verifyGeneration">;
type ReadFence={path:readonly string[];version:string|null};
type Evidence={catalog:CatalogV3Readback;objects:Array<{key:string;generation:string;sha256:string;bytes:number}>};
type Attempt={
  scope:string;publication:string;decisionId:string;binding:string;effectDay:string;
  effectTimeNanos:string;fence:number;deadlineMs:number;observationId:string;observedAt:string;
  catalogDigest:string;revision:number;proofDigest:string;evidence:Evidence;
};
const {logicalTime,dayStart}=createRequire(import.meta.url)("../../scripts/scheduled-publication-view.cjs") as {
  logicalTime:(value:unknown)=>bigint|null;dayStart:(value:string)=>number;
};
const immutable=(row:FirestoreDoc|null):row is FirestoreDoc&{createTime:string;updateTime:string}=>
  typeof row?.createTime==="string"&&row.createTime===row.updateTime&&logicalTime(row.createTime)!==null;
const write=(path:string[],fields:object,previous:FirestoreDoc|null)=>({path,fields:{...fields},previous});
const sha=(value:string)=>createHash("sha256").update(value).digest("hex");
const UNKNOWN={status:"UNKNOWN"} as const;

/** Only a durable, immutable attempt can classify a credit. The start of
 * readback is a conservative same-database anchor for the 30-second limit. */
export function catalogAcceptanceView(row:FirestoreDoc|null,expected:Pick<Attempt,"scope"|"publication"|"decisionId"|"binding"|"deadlineMs"|"effectDay"|"effectTimeNanos">){
  if(!immutable(row))return UNKNOWN;
  const a=row.fields as unknown as Attempt;
  if(Object.entries(expected).some(([key,value])=>row.fields[key]!==value)||
    !digest(a.proofDigest)||!digest(a.catalogDigest)||!digest(a.observationId)||
    !a.evidence?.catalog||!Array.isArray(a.evidence.objects)||a.evidence.objects.length!==3||
    a.evidence.catalog.revision!==a.revision||a.evidence.catalog.projectionDigest!==a.catalogDigest||
    commandDigest(a.evidence)!==a.proofDigest||
    !Number.isSafeInteger(a.revision)||a.revision<1||!Number.isSafeInteger(a.fence)||a.fence<1||
    !/^\d+$/.test(a.effectTimeNanos)||!Number.isSafeInteger(a.deadlineMs))return UNKNOWN;
  const accepted=logicalTime(row.createTime),observed=logicalTime(a.observedAt),start=dayStart(a.effectDay);
  if(accepted===null||observed===null||!Number.isSafeInteger(start)||observed<BigInt(a.effectTimeNanos)||accepted<observed)
    return UNKNOWN;
  const status=accepted-observed>30_000_000_000n?"STALE":
    accepted>=BigInt(Math.min(a.deadlineMs,start+86_400_000))*1_000_000n?"LATE":"CREDIT";
  return {status,acceptedAt:row.createTime,proofDigest:a.proofDigest,revision:a.revision,
    publication:a.publication,decisionId:a.decisionId,binding:a.binding} as const;
}

function fencedReader(client:Reader){
  const docs=new Map<string,Promise<FirestoreDoc|null>>(),fences=new Map<string,ReadFence>();
  const readDoc=(path:readonly string[])=>{
    const key=path.join("/");
    const prior=docs.get(key);
    if(prior)return prior;
    const get=client.readDoc(path).then(doc=>{
      if(doc&&!doc.updateTime)throw Error("CATALOG_READBACK_VERSION_REQUIRED");
      fences.set(key,{path,version:doc?.updateTime??null});
      return doc;
    });
    docs.set(key,get);
    return get;
  };
  return {readDoc,fences:()=>[...fences.values()]};
}

async function independentProof(client:Reader,publication:Publication){
  const {view:{pointer},pins,material}=publication;
  const snapshot=fencedReader(client);
  const base=["users",pointer.owner], id=pointer.material, path=[...base,"materials",id];
  const read=async (path:readonly string[]) => (await snapshot.readDoc(path))?.fields;
  const [row,marker,tombstone,identity,placement,en,zh,learning]=await Promise.all([
    read(path),read([...base,"publicationGenerations",id]),read([...base,"libraryChanges","materialDeleted_"+id]),
    read([...base,"materialIdentities",pointer.media]),read([...base,"libraryChanges","materialFolders_"+id]),
    read([...path,"subtitleTracks","en"]),read([...path,"subtitleTracks","zh"]),read([...path,"learningDocuments","current"]),
  ]);
  const matches=(doc:Record<string,unknown>|undefined,expected:Record<string,unknown>)=>
    !!doc&&Object.entries(expected).every(([key,value])=>doc[key]===value);
  const provenance={scheduledDecisionId:pointer.decisionId,scheduledBinding:pointer.binding};
  const payloadHash=sha([pins.binding.videoId,pointer.media,pointer.subtitle,pins.binding.learningHash].join("\n"));
  const assetId=id+"_"+pointer.media.slice(0,20),prefix=base.join("/");
  const mediaPath=prefix+"/assets/"+assetId+"/"+pointer.media;
  const subtitlePath=prefix+"/subtitles/"+id+"/"+pointer.subtitle;
  const learningPath=prefix+"/learning/"+id+"/"+pointer.learning;
  const media=material.objects[0],subtitle=material.objects[1],canonical=material.objects[3];
  if(!media||!subtitle||!canonical||!row||!learning||tombstone||!identifier(row.opId)||
    typeof row.title!=="string"||!identifier(learning.documentId)||
    !matches(marker,{...provenance,ownerId:pointer.owner,materialId:id,publicationId:pointer.publication,generation:pointer.generation,payloadHash})||
    !matches(identity,{ownerId:pointer.owner,materialId:id,sha256:pointer.media,schemaVersion:1})||
    !matches(row,{...provenance,ownerId:pointer.owner,materialId:id,audioAssetId:assetId,assetSha256:pointer.media,
      byteLength:media.size,payloadHash,storagePath:mediaPath,status:"cloudReady",schemaVersion:1})||
    ![en,zh].every((track,i)=>matches(track,{...provenance,ownerId:pointer.owner,materialId:id,languageTag:i===0?"en":"zh-TW",
      sha256:pointer.subtitle,byteLength:subtitle.size,storagePath:subtitlePath,cueProjection:"bilingual"}))||
    !matches(learning,{...provenance,ownerId:pointer.owner,materialId:id,sha256:pointer.learning,byteLength:canonical.size,storagePath:learningPath}))
    throw Error("CATALOG_READBACK_BINDING_INVALID");
  const asset=await read([...base,"mediaAssets",assetId]);
  if(!matches(asset,{...provenance,ownerId:pointer.owner,assetId,sha256:pointer.media,byteLength:media.size,storagePath:mediaPath}))
    throw Error("CATALOG_READBACK_BINDING_INVALID");
  let folderId=null,rootId=null,folderName=null;
  if(placement){
    if(placement.ownerId!==pointer.owner||placement.entityId!==id||typeof placement.value!=="string")
      throw Error("CATALOG_READBACK_BINDING_INVALID");
    const folders:unknown=JSON.parse(placement.value);
    if(!Array.isArray(folders)||folders.length!==1||!identifier(folders[0]))throw Error("CATALOG_READBACK_BINDING_INVALID");
    folderId=folders[0];
    const [parent,folder]=await Promise.all([
      read([...base,"libraryChanges","folderParent_"+folderId]),read([...base,"libraryChanges","folderName_"+folderId])]);
    if(parent?.ownerId!==pointer.owner||folder?.ownerId!==pointer.owner||
      !identifier(parent.value)||typeof folder.value!=="string")throw Error("CATALOG_READBACK_BINDING_INVALID");
    rootId=parent.value;
    folderName=folder.value;
  }
  const expected:CatalogExpected={materialId:id,title:row.title,assetId,mediaHash:pointer.media,mediaBytes:media.size,
    subtitleHash:pointer.subtitle,subtitleBytes:subtitle.size,learningHash:pointer.learning,learningBytes:canonical.size,
    documentId:learning.documentId,folderId,rootId,folderName};
  const inbox=await read([...base,"publicationProjectionInbox",row.opId]);
  if(!matches(inbox,provenance))throw Error("CATALOG_READBACK_BINDING_INVALID");
  const proof=await readCatalogV3Projection(snapshot,pointer.owner,expected,
    {service:"coordinator-independent-reader",publication_id:pointer.publication,generation:pointer.generation},row.opId,payloadHash);
  if(!proof||proof.sequence<1)throw Error("CATALOG_READBACK_REQUIRED");
  // Verify exact stored bytes, using each object's current generation as a
  // generation pin for the independent GET. No bucket listing is required.
  const entries=[[mediaPath,pointer.media,media.size],[subtitlePath,pointer.subtitle,subtitle.size],
    [learningPath,pointer.learning,canonical.size]] as const;
  const objects=await Promise.all(entries.map(async ([key,hash,size])=>{
    const meta=await client.storageMetadata(key);
    if(meta?.name!==key||Number(meta.size)!==size||typeof meta.generation!=="string"||
      !matches(meta.metadata,{...provenance,sha256:hash,ownerId:pointer.owner}))
      throw Error("CATALOG_OBJECT_BINDING_INVALID");
    await client.verifyGeneration(key,meta.generation,hash,size);
    return {key,generation:meta.generation,sha256:hash,bytes:size};
  }));
  return {evidence:{catalog:proof,objects},reads:snapshot.fences()};
}

export function openScheduledCatalogCredit(writer:FirebaseOwnerClient, reader:Reader, authority:ReturnType<typeof openScheduledPublication>){
  const scope=authority.scope;
  const head=(publication:string)=>["scheduledCatalogCredits",commandDigest([scope,publication])];
  const readerPath=(publication:string)=>["scheduledCatalogReaders",commandDigest([scope,publication])];
  const observation=(id:string)=>["scheduledCatalogObservations",id];
  const attempts=(id:string)=>["scheduledCatalogAttempts",id];
  const expected=({view:{pointer},body}:Publication)=>({scope,publication:pointer.publication,decisionId:pointer.decisionId,
    binding:pointer.binding,effectDay:pointer.day,effectTimeNanos:pointer.effectTimeNanos,deadlineMs:body.deadline});

  async function readCredit(publication:Publication){
    const path=head(publication.view.pointer.publication), index=await writer.readDoc(path);
    if(!index)return {path,index,view:UNKNOWN};
    const id=index.fields.attemptId;
    if(!digest(id))throw Error("CATALOG_CREDIT_INDEX_INVALID");
    const attempt=await writer.readDoc(attempts(id));
    const view=catalogAcceptanceView(attempt,expected(publication));
    // An inconsistent index is sealed. Only a proved STALE attempt may be
    // replaced by a new observation; a valid CREDIT or LATE is terminal.
    if(view.status==="UNKNOWN"||attempt?.fields.observationId!==id)throw Error("CATALOG_CREDIT_INDEX_INVALID");
    return {path,index,view};
  }

  async function observe(publicationId:string,readerId:string,key:string){
    const pub=await authority.committed(publicationId);
    if(!pub)throw Error("CATALOG_PUBLICATION_REQUIRED");
    const id=commandDigest([scope,publicationId,readerId,key]),path=observation(id);
    const current=readerPath(publicationId);
    const match=(row:FirestoreDoc|null)=>{
      if(!immutable(row))throw Error("CATALOG_OBSERVATION_UNCONFIRMED");
      if(row.fields.readerId!==readerId||row.fields.binding!==pub.view.pointer.binding)throw Error("CATALOG_READER_CONFLICT");
      return {observationId:id,fence:row.fields.fence,observedAt:row.createTime};
    };
    const [prior,old]=await Promise.all([writer.readDoc(path),writer.readDoc(current)]);
    if(prior)return match(prior);
    const fence=Number(old?.fields.fence??0)+1;
    if(!Number.isSafeInteger(fence)||fence<1)throw Error("CATALOG_READER_FENCE_INVALID");
    const fields={readerId,fence,scope,publication:publicationId,binding:pub.view.pointer.binding,observationId:id};
    try{await writer.commitDocuments([write(path,fields,null),write(current,fields,old)]);}
    catch{return match(await writer.readDoc(path));}
    return match(await writer.readDoc(path));
  }

  async function reconcile(publicationId:string){
    const publication=await authority.committed(publicationId);
    return publication?(await readCredit(publication)).view:UNKNOWN;
  }

  async function accept(publicationId:string,readerId:string,id:string){
    const publication=await authority.committed(publicationId);
    if(!publication)throw Error("CATALOG_PUBLICATION_REQUIRED");
    const existing=await readCredit(publication);
    if(existing.view.status==="CREDIT"||existing.view.status==="LATE"||existing.index?.fields.attemptId===id)
      return existing.view;
    const fencePath=readerPath(publicationId),anchorPath=observation(id);
    const [anchor,fence]=await Promise.all([writer.readDoc(anchorPath),writer.readDoc(fencePath)]);
    if(!immutable(anchor)||!fence?.updateTime||anchor.fields.readerId!==readerId||anchor.fields.scope!==scope||
      anchor.fields.publication!==publicationId||anchor.fields.binding!==publication.view.pointer.binding||
      anchor.fields.observationId!==id||commandDigest(anchor.fields)!==commandDigest(fence.fields))
      throw Error("CATALOG_READER_FENCE_CONFLICT");
    const {evidence,reads}=await independentProof(reader,publication);
    const fields:Attempt={...expected(publication),fence:Number(anchor.fields.fence),observationId:id,observedAt:anchor.createTime,
      catalogDigest:evidence.catalog.projectionDigest,revision:evidence.catalog.revision,proofDigest:commandDigest(evidence),evidence};
    const fences=[...reads,{path:publication.path,version:publication.doc.updateTime},
      {path:publication.ticketPath,version:publication.ticket.updateTime},{path:fencePath,version:fence.updateTime},
      {path:anchorPath,version:anchor.updateTime}];
    try{
      await writer.commitReadFenced([write(attempts(id),fields,null),
        write(existing.path,{attemptId:id},existing.index)],fences);
    }catch(error){
      // Reconciliation is read-only, including after a lost commit reply.
      const resolved=(await readCredit(publication)).view;
      if(resolved.status!=="UNKNOWN")return resolved;
      throw error;
    }
    return (await readCredit(publication)).view;
  }
  return {observe,accept,reconcile};
}
