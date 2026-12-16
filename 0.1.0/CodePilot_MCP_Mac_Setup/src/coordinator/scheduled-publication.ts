import type Database from "better-sqlite3";
import { z } from "zod";
import type { BbcFirebaseTarget } from "../publisher/contract.js";
import { openScheduledCatalogCredit } from "../publisher/scheduled-catalog-credit.js";
import { openScheduledPublication } from "../publisher/scheduled-publication.js";
import { FirebaseOwnerClient } from "../workflows/bbc-firebase-sync.js";
import { commandDigest, validBinding, type PublicationBinding } from "./schedule-policy.js";
import { schedulerManualDemand } from "./scheduler-store.js";

const id=z.string().regex(/^[A-Za-z0-9_:-]{1,128}$/);
const hash=z.string().regex(/^[0-9a-f]{64}$/);
const positive=z.number().int().positive();
const time=z.number().int().nonnegative();
const source=z.object({videoId:id,channelId:id,publishedAtMs:time,precision:z.literal("ACTUAL"),
  provenanceVerified:z.literal(true),playback:z.literal("VOD")}).strict();
const validatedBinding=z.custom<PublicationBinding>(validBinding);
const pins=z.object({binding:validatedBinding,receiptKey:hash,jobId:id,sourceEpoch:id}).strict();
const command=z.discriminatedUnion("type",[
  z.object({type:z.literal("GRANT")}).strict(),z.object({type:z.literal("REVOKE")}).strict(),
  z.object({type:z.literal("CANCEL"),run:id}).strict(),z.object({type:z.literal("FENCE"),fence:positive}).strict(),
  z.object({type:z.literal("BIND"),run:id,day:z.string().regex(/^\d{4}-\d\d-\d\d$/),startMinute:z.number().int().min(0).max(1439),pins,source}).strict(),
  z.object({type:z.literal("LEASE"),owner:id,until:time}).strict(),
  z.object({type:z.literal("PERMIT"),fence:positive,until:time}).strict(),
  z.object({type:z.literal("MANUAL_DEMAND"),pending:z.boolean()}).strict(),
]);
const ownerInput=z.object({expectedSequence:z.number().int().nonnegative(),command}).strict();
const dispatchInput=z.object({fence:positive}).strict();
const creditInput=z.object({observationId:hash}).strict();
const empty=z.object({}).strict();

export type IsolatedScheduledPublicationOptions={
  target:BbcFirebaseTarget;
  publisher:{principal:string;token:string};
  reader:{principal:string;token:string};
  transport?:typeof fetch;
  beforeCreditProjection?:()=>void;
};
const loopback=/^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/;

/** Explicitly enabled by the offline harness only. Normal Coordinator config
 * has no transport or route to activate this capability. */
export function openIsolatedScheduledPublication(db:Database.Database,options:IsolatedScheduledPublicationOptions,epoch:string,adminToken:string){
  const target=structuredClone(options.target);
  const storage=target.storageUploadBase,firestore=target.firestoreBase;
  if(!/^demo-[a-z0-9-]{3,24}$/.test(target.project)||
    target.bucket!==target.project+".appspot.com"||!id.safeParse(target.uid).success||
    !storage||!firestore||!loopback.test(storage)||!loopback.test(firestore)||
    target.storageApiBase!==storage+"/storage/v1"||target.storageBase!==undefined||
    !/^p41-local-[0-9a-f]{12}$/.test(epoch)||
    new Set([options.publisher.token,options.reader.token,adminToken]).size!==3||
    ![options.publisher.token,options.reader.token].every(token=>typeof token==="string"&&token.length>=32)||
    ![options.publisher.principal,options.reader.principal].every(principal=>id.safeParse(principal).success)||
    options.publisher.principal===options.reader.principal)throw Error("COORDINATOR_ISOLATED_PUBLICATION_INVALID");
  const transport:typeof fetch=(url,init)=>{
    if(!(url instanceof URL)||![firestore,storage].includes(url.origin))throw Error("COORDINATOR_ISOLATED_ENDPOINT_INVALID");
    return (options.transport??fetch)(url,{...init,redirect:"error",signal:init?.signal??AbortSignal.timeout(10_000)});
  };
  const writer=new FirebaseOwnerClient(target,"owner",transport);
  const reader=new FirebaseOwnerClient(target,"owner",transport);
  const authority=openScheduledPublication(writer,target),credit=openScheduledCatalogCredit(writer,reader,authority);
  // This SQLite table has no admission callers. It is a projection of an
  // already classified Firestore receipt, keyed by its stable effect ID.
  db.exec(`CREATE TABLE IF NOT EXISTS coordinator_catalog_credit_projection (
    scope TEXT NOT NULL, publication_id TEXT NOT NULL, decision_id TEXT NOT NULL,
    accepted_at TEXT NOT NULL, receipt_digest TEXT NOT NULL, classification TEXT NOT NULL
      CHECK(classification IN ('CREDIT','LATE')),
    PRIMARY KEY(scope, publication_id), UNIQUE(scope, decision_id)
  )`);
  type Credit=Awaited<ReturnType<typeof credit.reconcile>>;
  function project(view:Credit){
    if(view.status!=="CREDIT"&&view.status!=="LATE")return view;
    options.beforeCreditProjection?.();
    db.transaction(()=>{
      const fields=[authority.scope,view.publication,view.decisionId,view.acceptedAt,view.proofDigest,view.status];
      db.prepare("INSERT INTO coordinator_catalog_credit_projection VALUES(?,?,?,?,?,?) ON CONFLICT(scope,publication_id) DO NOTHING").run(...fields);
      const prior=db.prepare("SELECT decision_id,accepted_at,receipt_digest,classification FROM coordinator_catalog_credit_projection WHERE scope=? AND publication_id=?")
        .raw().get(authority.scope,view.publication) as unknown[];
      if(commandDigest(prior)!==commandDigest(fields.slice(2)))throw Error("CATALOG_CREDIT_PROJECTION_CONFLICT");
    }).immediate();
    return view;
  }
  return {
    publisherToken:options.publisher.token,readerToken:options.reader.token,
    async command(key:unknown,body:unknown){
      const request=id.safeParse(key),result=ownerInput.safeParse(body);
      if(!request.success||!result.success)throw Error("PUBLICATION_COMMAND_INVALID");
      const {command,expectedSequence}=result.data;
      if((command.type==="BIND"&&command.pins.sourceEpoch!==epoch)||
        (command.type==="LEASE"&&command.owner!==options.publisher.principal))throw Error("PUBLICATION_COMMAND_SCOPE_INVALID");
      const clear=command.type==="MANUAL_DEMAND"&&!command.pending?()=>{
        if(schedulerManualDemand(db,"bbc-pipeline-v1",Date.now()))throw Error("PUBLICATION_MANUAL_ADMISSION_CONFLICT");
      }:undefined;
      return authority.command("coordinator-owner",request.data,expectedSequence,command,clear);
    },
    async admitManual<T>(worker:string,key:string,input:unknown,record:()=>T):Promise<T>{
      const admission=commandDigest([worker,key,input]);
      // Publish demand before admitting the locally durable job. A crash
      // leaves an unresolved barrier until the same idempotent admission resumes.
      await authority.command("coordinator-manual",admission,null,{type:"MANUAL_BEGIN",admission});
      const result=record();
      await authority.command("coordinator-manual","end-"+admission,null,{type:"MANUAL_END",admission});
      return result;
    },
    async dispatch(publication:unknown,body:unknown){
      const result=dispatchInput.safeParse(body);
      if(!result.success||!id.safeParse(publication).success)throw Error("PUBLICATION_DISPATCH_INVALID");
      return authority.dispatch(publication as string,{owner:options.publisher.principal,fence:result.data.fence});
    },
    async observe(publication:unknown,key:unknown,body:unknown){
      const request=id.safeParse(key);
      if(!request.success||!id.safeParse(publication).success||!empty.safeParse(body).success)throw Error("CATALOG_OBSERVATION_INVALID");
      return credit.observe(publication as string,options.reader.principal,request.data);
    },
    async accept(publication:unknown,body:unknown){
      const result=creditInput.safeParse(body);
      if(!result.success||!id.safeParse(publication).success)throw Error("CATALOG_CREDIT_INVALID");
      return project(await credit.accept(publication as string,options.reader.principal,result.data.observationId));
    },
    async closeout(publication:unknown,body:unknown){
      if(!id.safeParse(publication).success||!empty.safeParse(body).success)throw Error("CATALOG_CREDIT_INVALID");
      return project(await credit.reconcile(publication as string));
    },
  };
}
