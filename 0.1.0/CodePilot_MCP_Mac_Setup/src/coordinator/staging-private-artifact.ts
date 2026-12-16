import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type Database from "better-sqlite3";
import { openPrivatePublicationStaging } from "../publisher/private-publication-staging.js";
import { canonicalLearningPublication } from "../workflows/bbc-firebase-sync.js";
import { commandDigest, runtimeAdmission } from "./schedule-policy.js";
import { schedulerRoot, type SchedulerActor } from "./scheduler-store.js";
import { verifyCoordinatorFixtureArtifact } from "./server.js";
import { completedBbcSkillEvidence, getJob } from "./store.js";
import { isP41Scope } from "./staging-scope.js";

const sha=(body:Buffer)=>createHash("sha256").update(body).digest("hex");

/** Private, content-addressed custody of an already validated artifact. No publication operations. */
export async function stagePrivateMaterial(db:Database.Database,directory:string,actor:SchedulerActor,jobId:string,windowsPython?:string) {
  const root=schedulerRoot(db);
  if(!root||!isP41Scope(root.scope,root.epoch)||!isAbsolute(directory)||basename(directory)!==root.epoch||
      actor.principal!==root.scope.target.ownerUid||actor.role!=="OWNER"||actor.grantActive!==true||
      !runtimeAdmission(root.contract,actor.contract,true).ok||db.inTransaction) throw Error("STAGING_PRIVATE_DENIED");
  const manifestSha=getJob(db,jobId)?.checkpoint.validated_elp_artifact;
  if(typeof manifestSha!=="string")throw Error("STAGING_PRIVATE_VALIDATED_REQUIRED");
  const {evidence,qualityDigest}=completedBbcSkillEvidence(db,jobId,manifestSha);
  const vault=openPrivatePublicationStaging(join(directory,"private-staging"),8*1024*1024,windowsPython);
  const content=async (hash:string)=>readFile((await verifyCoordinatorFixtureArtifact(join(directory,"artifacts"),hash)).path);
  const [media,subtitle,raw,manifest]=await Promise.all([
    content(evidence.hashes.media),content(evidence.hashes.subtitle),content(evidence.hashes.learning_content),content(manifestSha),
  ]);
  const canonical=canonicalLearningPublication(raw,evidence.hashes.learning_content);
  const data={media,subtitle,reviewedLearning:raw,canonicalLearning:canonical.bytes,manifest};
  const objects=Object.entries(data).map(([role,bytes])=>{
    const digest=sha(bytes);
    vault.stage(digest,bytes);
    return {role,key:digest,generation:1,sha256:digest,sizeBytes:bytes.length};
  });
  const receipt={kind:"p41-private-candidate",scope:root.scope,jobId,manifestSha,qualityDigest,objects};
  const receiptDigest=commandDigest(receipt);
  const bytes=Buffer.from(JSON.stringify(receipt));
  const key=sha(bytes);
  vault.stage(key,bytes);
  return {receipt,receiptDigest,key};
}
