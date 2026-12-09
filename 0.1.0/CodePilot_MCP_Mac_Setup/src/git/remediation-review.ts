import {randomUUID} from "node:crypto";
import {localSecretReviewSnapshot} from "./workflow.js";
import {consumeOwnerProof,type OwnerProof} from "../trust/owner.js";

type Selection={project_id:string;repository_path:string;path:string};
type Snapshot=Awaited<ReturnType<typeof localSecretReviewSnapshot>>;
type Pending={selection:Selection;snapshot:Snapshot;revision:number;expires:number};
export type ReviewDisposition="CONFIRMED_TEST_FIXTURE"|"CONFIRMED_REMOVAL_REQUIRES_SECURITY_REVIEW"|"REJECTED";
/** Local controller only; not a Git write permit or a reusable scanner exception. */
export class HistoricalReviewQueue{
 private pending=new Map<string,Pending>();
 constructor(private readonly load=localSecretReviewSnapshot,private readonly now=Date.now){}
 async prepare(input:Selection,revision:number){
  for(const [id,p] of this.pending)if(p.expires<=this.now())this.pending.delete(id);
  if(this.pending.size>=32)throw Error("GIT_REMEDIATION_QUEUE_FULL");
  const selection=Object.freeze({...input});
  const snapshot=await this.load(selection.project_id,selection.path,selection.repository_path);
  const review=snapshot.review.review;
  if(review.scope!=="HISTORICAL_ONLY"||review.risk!=="REVIEW_REQUIRED"||review.proposed.blocked||review.diff.raw_signature||review.diff.new_rules.length||review.diff.other_rules.length)throw Error("GIT_REMEDIATION_NOT_ELIGIBLE");
  const id=randomUUID();
  this.pending.set(id,{selection,snapshot,revision,expires:this.now()+300000});
  return {review_id:id,expires_in_seconds:300,selection,review:snapshot.review,write_authorized:false};
 }
 async decide(id:string,disposition:ReviewDisposition,currentRevision:()=>number,authenticate:()=>Promise<OwnerProof>,record:(data:Record<string,unknown>)=>void){
  const p=this.pending.get(id);
  if(!p)throw Error("GIT_REMEDIATION_NOT_PENDING");
  // Consume before authentication; denial, timeout or cancellation cannot replay.
  this.pending.delete(id);
  if(!["CONFIRMED_TEST_FIXTURE","CONFIRMED_REMOVAL_REQUIRES_SECURITY_REVIEW","REJECTED"].includes(disposition))throw Error("GIT_REMEDIATION_INVALID_DECISION");
  const assertFresh=()=>{if(this.now()>=p.expires)throw Error("GIT_REMEDIATION_EXPIRED");if(currentRevision()!==p.revision)throw Error("TRUST_AUTHORIZATION_CHANGED");};
  const assertSnapshot=async()=>{const fresh=await this.load(p.selection.project_id,p.selection.path,p.selection.repository_path);if(fresh.binding!==p.snapshot.binding)throw Error("GIT_REMEDIATION_CONTENT_CHANGED");};
  assertFresh();await assertSnapshot();
  if(disposition!=="REJECTED"){consumeOwnerProof(await authenticate());await assertSnapshot();assertFresh();}
  const receipt={review_id:id,disposition,project_id:p.selection.project_id,path:p.snapshot.review.path,head_sha:p.snapshot.review.head_sha,owner_authenticated:disposition!=="REJECTED",write_authorized:false,observed_at_ms:this.now()};
  record({...receipt,snapshot_binding:p.snapshot.binding});
  return receipt;
 }
}
