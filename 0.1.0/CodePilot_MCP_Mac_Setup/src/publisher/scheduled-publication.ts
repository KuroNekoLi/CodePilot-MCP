import { createRequire } from "node:module";
import { commandDigest, dayWindow, digest, identifier, instant, sourceAdmission, validBusinessDate, type SourceEvidence } from "../coordinator/schedule-policy.js";
import { privateCandidatePublisher, type OwnerCandidatePins } from "./firebase-private-candidate.js";
import type { BbcFirebaseTarget } from "./contract.js";
import type { FirebaseOwnerClient, FirestoreDoc } from "../workflows/bbc-firebase-sync.js";

export type ScheduledPointer = {
  decisionId:string;binding:string;owner:string;publication:string;material:string;generation:number;
  candidate:string;receipt:string;media:string;subtitle:string;learning:string;day:string;effectTimeNanos:string;
};
export type ScheduledView = {status:"UNKNOWN"|"INVALID"} | {status:"VALID";pointer:ScheduledPointer;debit:ScheduledPointer};
type Ref = {id:string;binding:string;owner:string;material:string};
type Decision = {
  schema:1; scope:string;owner:string;publication:string;material:string;video:string;generation:number;
  candidate:string;receipt:string;media:string;subtitle:string;learning:string;run:string;permit:string;revision:number;
  worker:string;fence:number;day:string;due:number;deadline:number;leaseUntil:number;permitUntil:number;
};
type Managed = {
  sequence:number;grantRevision:number;active:boolean;manualDemand:boolean;fence:number;
  leaseIssued:boolean;pins:OwnerCandidatePins|null;manualPending:string[];
};
type ScopeRow = {auth:Authority|null;day:string|null;slots:Ref[];managed?:Managed};
type Entry = {path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null};
const protocol=createRequire(import.meta.url)("../../scripts/scheduled-publication-view.cjs") as {
  collection:string;scopeKey:(project:string,bucket:string,owner:string)=>string;
  decisionId:(scope:string,publication:string)=>string;
  pin:(decision:Decision)=>string|null;
  publicationView:(doc:unknown,lookup:Ref)=>ScheduledView;
  logicalTime:(value:unknown)=>bigint|null;
};
export type Authority = {
  grantRevision:number; active:boolean; canceled:boolean; manualDemand:boolean;
  run:string; day:string; due:number; deadline:number; leaseOwner:string; fence:number; leaseUntil:number;
  permit:string; publication:string; permitUntil:number; candidateBinding:string;
};
const positive=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>0;
const UNKNOWN={status:"UNKNOWN"} as const;

export type PublicationCommand =
  | {type:"GRANT"|"REVOKE"}
  | {type:"BIND";run:string;day:string;startMinute:number;pins:OwnerCandidatePins;source:SourceEvidence}
  | {type:"LEASE";owner:string;until:number}
  | {type:"FENCE";fence:number}
  | {type:"CANCEL";run:string}
  | {type:"PERMIT";fence:number;until:number}
  | {type:"MANUAL_DEMAND";pending:boolean}
  | {type:"MANUAL_BEGIN"|"MANUAL_END";admission:string};

function authorityValid(a:Authority){
  return !!a&&[a.grantRevision,a.fence].every(positive)&&
    [a.active,a.canceled,a.manualDemand].every(value=>typeof value==="boolean")&&
    [a.run,a.leaseOwner,a.permit,a.publication].every(identifier)&&digest(a.candidateBinding)&&validBusinessDate(a.day)&&
    [a.due,a.deadline,a.leaseUntil,a.permitUntil].every(instant)&&
    a.due<a.deadline&&a.due<a.leaseUntil&&a.due<a.permitUntil;
}
function decodeScope(row:FirestoreDoc):ScopeRow{
  const data=row.fields as unknown as ScopeRow;
  const m=data.managed;
  if(!row.updateTime||!(data.auth?authorityValid(data.auth):data.auth===null&&m)||!(data.day===null||validBusinessDate(data.day))||
    !Array.isArray(data.slots)||data.slots.length>5||(!data.day&&data.slots.length!==0)||
    data.slots.some(ref=>!digest(ref.id)||!digest(ref.binding)||!identifier(ref.owner)||!identifier(ref.material)))
    throw Error("P422_AUTHORITY_INVALID");
  if(m&&(!positive(m.sequence)||!positive(m.grantRevision)||!Number.isSafeInteger(m.fence)||m.fence<0||
    ![m.active,m.manualDemand,m.leaseIssued].every(value=>typeof value==="boolean")||
    !Array.isArray(m.manualPending)||m.manualPending.length>64||!m.manualPending.every(digest)||
    (data.auth?(m.fence!==data.auth.fence||m.active!==data.auth.active||
      m.grantRevision!==data.auth.grantRevision||m.manualDemand!==data.auth.manualDemand||
      !m.pins||commandDigest(m.pins)!==data.auth.candidateBinding):m.pins!==null))){
    throw Error("P422_AUTHORITY_INVALID");
  }
  return data;
}
function refFrom(row:FirestoreDoc):Ref{
  const ref=row.fields as unknown as Ref;
  if(!row.updateTime||!digest(ref.id)||!digest(ref.binding)||!identifier(ref.owner)||!identifier(ref.material))
    throw Error("P422_REFERENCE_INVALID");
  return ref;
}
const immutable=(row:FirestoreDoc):row is FirestoreDoc&{createTime:string;updateTime:string}=>
  !!row.createTime&&row.createTime===row.updateTime;
const write=(path:string[],fields:object,previous:FirestoreDoc|null):Entry=>({path,fields:{...fields},previous});

/** Trusted Publisher capability. Worker results cannot update this authority.
 * The only ordering source is the database revision of the scope document. */
export function openScheduledPublication(client:FirebaseOwnerClient,target:BbcFirebaseTarget) {
  if(target.project!==client.cfg.project||target.bucket!==client.cfg.bucket||target.uid!==client.cfg.uid)
    throw Error("P422_SCOPE_INVALID");
  const scope=protocol.scopeKey(target.project,target.bucket,target.uid);
  const scopePath=["scheduledPublicationScopes",scope];
  const candidate=privateCandidatePublisher(client,{project:target.project,bucket:target.bucket,database:"(default)",ownerUid:target.uid});
  const materialPath=(material:string)=>["scheduledPublicationMaterials",commandDigest([scope,material])];
  const decisionPath=(id:string)=>[protocol.collection,id];
  const ticketPath=(id:string)=>["scheduledPublicationReservations",id];
  const generationPath=(material:string)=>["users",target.uid,"publicationGenerations",material];
  const commandPath=(actor:string,requestId:string)=>["scheduledPublicationCommands",commandDigest([scope,actor,requestId])];
  const canceledPath=(run:string)=>["scheduledPublicationCanceledRuns",commandDigest([scope,run])];

  async function inspect(ref:Ref):Promise<ScheduledView>{
    try{
      const row=await client.readDoc(decisionPath(ref.id));
      return protocol.publicationView(row?{body:row.fields,createTime:row.createTime,updateTime:row.updateTime}:null,ref);
    }catch{return UNKNOWN;}
  }
  async function expiredGeneration(row:FirestoreDoc, material:string, resolve=inspect):Promise<boolean>{
    const {ownerId,materialId,scheduledPending,scheduledDecisionId,scheduledBinding}=row.fields;
    if(ownerId!==target.uid||materialId!==material||scheduledPending!==true||
      !digest(scheduledDecisionId)||!digest(scheduledBinding))return false;
    return (await resolve({id:scheduledDecisionId,binding:scheduledBinding,owner:target.uid,material})).status==="INVALID";
  }
  async function generationForDecision(material:string, resolve=inspect) {
    const marker=await client.readDoc(generationPath(material));
    if(marker&&!(await expiredGeneration(marker,material,resolve)))throw Error("P423_MATERIAL_GENERATION_OCCUPIED");
    return marker;
  }
  // This Owner-only transition is effective when its same-database CAS is acknowledged.
  async function replaceAuthority(input:Authority,previousVersion:string|null){
    const auth=structuredClone(input);
    if(!authorityValid(auth))throw Error("P422_AUTHORITY_INVALID");
    const prior=await client.readDoc(scopePath);
    if((prior?.updateTime??null)!==previousVersion)throw Error("P422_AUTHORITY_STALE");
    const old=prior?decodeScope(prior):null;
    if(old?.managed)throw Error("PUBLICATION_COORDINATOR_AUTHORITY_REQUIRED");
    if(old?.auth&&(auth.grantRevision<old.auth.grantRevision||auth.fence<old.auth.fence||
      (auth.grantRevision===old.auth.grantRevision&&auth.active!==old.auth.active)||
      (old.auth.canceled&&auth.run===old.auth.run&&!auth.canceled)))throw Error("P422_AUTHORITY_REGRESSION");
    await client.commitDocuments([write(scopePath,{auth,day:old?.day??null,slots:old?.slots??[]},prior)]);
  }
  async function command(actor:string,requestId:string,expected:number|null,input:PublicationCommand,checkBeforeCommit?:()=>void){
    const body=structuredClone(input);
    const key=commandPath(actor,requestId),requestDigest=commandDigest([actor,requestId,expected,body]);
    const receipt=async()=>{
      const row=await client.readDoc(key);
      if(!row)return null;
      if(!immutable(row)||row.fields.requestDigest!==requestDigest||row.fields.scope!==scope)
        throw Error("PUBLICATION_COMMAND_CONFLICT");
      return {...row.fields,acceptedAt:row.createTime};
    };
    const replay=await receipt();
    if(replay)return replay;
    const previous=await client.readDoc(scopePath);
    const state:ScopeRow=previous?decodeScope(previous):{auth:null,day:null,slots:[]};
    if(previous&&!state.managed)throw Error("PUBLICATION_LEGACY_SCOPE_CONFLICT");
    const current=state.managed??{sequence:0,grantRevision:1,active:false,manualDemand:false,fence:0,leaseIssued:false,pins:null,manualPending:[]};
    if(expected!==null&&expected!==current.sequence)throw Error("PUBLICATION_COMMAND_CONFLICT");
    const next={...current,sequence:current.sequence+1};
    let auth=state.auth?{...state.auth}:null;
    const extra:Entry[]=[];
    switch(body.type){
      case "GRANT":
      case "REVOKE":
        next.active=body.type==="GRANT";
        next.grantRevision++;
        if(auth)auth.permit="unissued";
        break;
      case "MANUAL_DEMAND":
        if(!body.pending&&next.manualPending.length)throw Error("PUBLICATION_MANUAL_ADMISSION_CONFLICT");
        next.manualDemand=body.pending;
        break;
      case "MANUAL_BEGIN":
        if(next.manualPending.length>=64)throw Error("PUBLICATION_MANUAL_ADMISSION_LIMIT");
        next.manualPending=[...next.manualPending,body.admission];
        next.manualDemand=true;
        break;
      case "MANUAL_END":
        if(!next.manualPending.includes(body.admission))throw Error("PUBLICATION_MANUAL_ADMISSION_CONFLICT");
        next.manualPending=next.manualPending.filter(value=>value!==body.admission);
        break;
      case "BIND":{
        const window=dayWindow(body.day,body.startMinute);
        if((auth&&(body.day<auth.day||(auth.run===body.run&&(auth.canceled||auth.day!==body.day||
          auth.due!==window.dueMs||auth.deadline!==window.deadlineMs))))||
          body.pins.binding.videoId!==body.source.videoId||!sourceAdmission(body.source,window,Date.now()).ok)
          throw Error("PUBLICATION_RUN_BINDING_INVALID");
        if(await client.readDoc(canceledPath(body.run)))throw Error("PUBLICATION_RUN_CANCELED");
        const staged=await candidate.inspect(body.pins);
        if(!staged)throw Error("P422_PRIVATE_CANDIDATE_REQUIRED");
        next.fence++;
        next.leaseIssued=false;
        next.pins=body.pins;
        auth={grantRevision:next.grantRevision,active:next.active,canceled:false,manualDemand:next.manualDemand,
          run:body.run,day:body.day,due:window.dueMs,deadline:window.deadlineMs,leaseOwner:"unclaimed",
          fence:next.fence,leaseUntil:window.deadlineMs,permit:"unissued",publication:body.pins.binding.publicationId,
          permitUntil:window.deadlineMs,candidateBinding:staged.bindingDigest};
        break;
      }
      case "LEASE":
        if(!auth||auth.canceled||!instant(body.until)||body.until<=auth.due||body.until>auth.deadline)
          throw Error("PUBLICATION_LEASE_INVALID");
        next.fence++;
        next.leaseIssued=true;
        auth={...auth,leaseOwner:body.owner,leaseUntil:body.until,permit:"unissued"};
        break;
      case "PERMIT":
        if(!auth||auth.canceled||!next.active||!next.leaseIssued||body.fence!==next.fence||
          !instant(body.until)||body.until<=auth.due||body.until>auth.leaseUntil)
          throw Error("PUBLICATION_PERMIT_INVALID");
        auth={...auth,permit:commandDigest([scope,actor,requestId]),permitUntil:body.until};
        break;
      case "FENCE":
      case "CANCEL":
        if(!auth||auth.canceled||body.type==="CANCEL"&&auth.run!==body.run||
          body.type==="FENCE"&&auth.fence!==body.fence)throw Error("PUBLICATION_RUN_CONFLICT");
        next.fence++;
        next.leaseIssued=false;
        auth.permit="unissued";
        if(body.type==="CANCEL"){
          auth.canceled=true;
          extra.push(write(canceledPath(auth.run),{scope,run:auth.run,sequence:next.sequence},null));
        }
        break;
    }
    if(auth)auth={...auth,manualDemand:next.manualDemand,fence:next.fence,active:next.active,grantRevision:next.grantRevision};
    if(auth&&!authorityValid(auth))throw Error("PUBLICATION_COMMAND_INVALID");
    checkBeforeCommit?.();
    const result={scope,requestDigest,sequence:next.sequence,fence:next.fence,action:body.type};
    try{
      await client.commitDocuments([write(scopePath,{...state,auth,managed:next},previous),write(key,result,null),...extra]);
    }catch{
      // The same request can recover the exact receipt. A missing receipt
      // never confirms that this command has settled.
      const resolved=await receipt();
      if(resolved)return resolved;
      throw Error("PUBLICATION_COMMAND_UNCONFIRMED");
    }
    const confirmed=await receipt();
    if(!confirmed)throw Error("PUBLICATION_COMMAND_UNCONFIRMED");
    return confirmed;
  }

  async function reserve(input:OwnerCandidatePins, lease?:{owner:string;fence:number}){
    const pins=structuredClone(input), b=pins.binding;
    const row=await client.readDoc(scopePath);
    if(!row)throw Error("P422_AUTHORITY_REQUIRED");
    const guard=decodeScope(row), auth=guard.auth;
    if(!auth||!auth.active||auth.canceled||auth.manualDemand||auth.publication!==b.publicationId||
      (guard.managed?(!guard.managed.leaseIssued||auth.permit==="unissued"||
        lease?.owner!==auth.leaseOwner||lease.fence!==auth.fence):lease!==undefined))
      throw Error("P422_AUTHORITY_REFUSED");
    const prepared=await candidate.inspect(pins);
    if(!prepared||prepared.bindingDigest!==auth.candidateBinding)throw Error("P422_PRIVATE_CANDIDATE_REQUIRED");
    if(guard.day&&guard.day>auth.day)throw Error("P422_AUTHORITY_REGRESSION");
    const material="bbc_"+b.videoId;
    const body:Decision={schema:1,scope,owner:target.uid,publication:b.publicationId,material,video:b.videoId,
      generation:b.generation,candidate:prepared.recordDigest,receipt:pins.receiptKey,media:b.mediaHash,subtitle:b.subtitleHash,
      learning:prepared.objects[3].sha256,run:auth.run,permit:auth.permit,revision:auth.grantRevision,worker:auth.leaseOwner,
      fence:auth.fence,day:auth.day,due:auth.due,deadline:auth.deadline,leaseUntil:auth.leaseUntil,permitUntil:auth.permitUntil};
    const binding=protocol.pin(body);
    if(!binding)throw Error("P422_DECISION_INVALID");
    const ref={id:protocol.decisionId(scope,b.publicationId),binding,owner:target.uid,material};
    const prior=await client.readDoc(materialPath(material));
    const old=prior?refFrom(prior):null;
    const results=new Map<string,ScheduledView>();
    async function check(item:Ref){
      const known=results.get(item.binding);
      if(known)return known;
      const result=await inspect(item);results.set(item.binding,result);return result;
    }
    let slots=guard.slots.slice();
    if(guard.day!==auth.day){
      for(const item of slots)if((await check(item)).status==="UNKNOWN")throw Error("P422_CARRY");
      slots=[];
    }
    if(old&&(await check(old)).status!=="INVALID")throw Error("P422_MATERIAL_RESERVED");
    // Older Manual publishers may have left canonical material without a
    // generation record. Contemporary publishers contend on that record.
    const [,existingMaterial]=await Promise.all([generationForDecision(material,check),
      client.readDoc(["users",target.uid,"materials",material])]);
    if(existingMaterial)
      throw Error("P423_MATERIAL_GENERATION_OCCUPIED");
    let slot=slots.length;
    for(const [i,item] of slots.entries()){
      if((await check(item)).status==="INVALID"){slot=i;break;}
    }
    if(slot>=5)throw Error("P422_CAPACITY_RESERVED");
    slots[slot]=ref;
    await client.commitDocuments([
      write(scopePath,{...guard,auth,day:auth.day,slots},row),write(materialPath(material),ref,prior),
      write(ticketPath(ref.id),{...ref,...(guard.managed?{pins}:{})},null),
      write(["scheduledPublicationPermits",commandDigest([scope,auth.permit])],ref,null),
    ]);
    // One-shot process-local capability. An ambiguous attempt only exposes reconcile().
    let sent=false;
    return async ():Promise<ScheduledView>=>{
      if(sent)throw Error("P422_PERMIT_CONSUMED");
      sent=true;
      const at=await client.readDoc(scopePath);
      if(!at)throw Error("P422_AUTHORITY_REFUSED");
      const fresh=decodeScope(at);
      if(commandDigest(fresh.auth)!==commandDigest(auth)||!fresh.slots.some(x=>x.id===ref.id&&x.binding===ref.binding))
        throw Error("P422_AUTHORITY_REFUSED");
      try{
        const previous=await generationForDecision(material);
        const marker={ownerId:target.uid,materialId:material,generation:b.generation,publicationId:b.publicationId,
          scheduledPending:true,scheduledDecisionId:ref.id,scheduledBinding:ref.binding};
        await client.commitDocuments([write(scopePath,fresh,at),write(decisionPath(ref.id),body,null),
          write(generationPath(material),marker,previous)]);
      }catch{return UNKNOWN;}
      return inspect(ref);
    };
  }
  async function dispatch(publication:string,lease:{owner:string;fence:number}):Promise<ScheduledView>{
    const id=protocol.decisionId(scope,publication), existing=await client.readDoc(ticketPath(id));
    if(existing)return immutable(existing)?inspect(refFrom(existing)):UNKNOWN;
    const row=await client.readDoc(scopePath);
    const pins=row&&decodeScope(row).managed?.pins;
    if(!pins||pins.binding.publicationId!==publication)throw Error("PUBLICATION_RUN_REQUIRED");
    const send=await reserve(pins,lease);
    return send();
  }
  async function committed(publication:string){
    const id=protocol.decisionId(scope,publication);
    const [ticket,doc]=await Promise.all([client.readDoc(ticketPath(id)),client.readDoc(decisionPath(id))]);
    if(!ticket||!doc||!immutable(ticket)||!immutable(doc))return null;
    const ref=refFrom(ticket), body=doc.fields as unknown as Decision;
    if(ref.id!==id||body.scope!==scope||ref.owner!==target.uid)return null;
    const view=protocol.publicationView({body,createTime:doc.createTime,updateTime:doc.updateTime},ref);
    if(view.status!=="VALID"||commandDigest(view.pointer)!==commandDigest(view.debit))return null;
    const pins=ticket.fields.pins as OwnerCandidatePins|undefined;
    if(!pins||pins.binding.publicationId!==publication)return null;
    const material=await candidate.inspect(pins);
    if(!material||material.recordDigest!==body.candidate||pins.receiptKey!==body.receipt)return null;
    return {view,pins,body,material,path:decisionPath(id),doc,ticketPath:ticketPath(id),ticket};
  }
  return {scope,command,dispatch,committed,replaceAuthority,reserve,prepare:candidate.prepare,expiredGeneration,
    version:async()=> (await client.readDoc(scopePath))?.updateTime??null,
    async reconcile(publication:string):Promise<ScheduledView>{
      if(!identifier(publication))return UNKNOWN;
      try{
        const id=protocol.decisionId(scope,publication);
        const ticket=await client.readDoc(ticketPath(id));
        if(!ticket||!immutable(ticket))return UNKNOWN;
        const ref=refFrom(ticket);
        if(ref.id!==id||ref.owner!==target.uid)return UNKNOWN;
        return inspect(ref);
      }catch{return UNKNOWN;}
    },
    async visible(material:string):Promise<ScheduledView>{
      if(!identifier(material))return UNKNOWN;
      try{
        const row=await client.readDoc(materialPath(material));
        if(!row)return UNKNOWN;
        const ref=refFrom(row);
        return ref.material===material&&ref.owner===target.uid?inspect(ref):UNKNOWN;
      }catch{return UNKNOWN;}
    },
  };
}
