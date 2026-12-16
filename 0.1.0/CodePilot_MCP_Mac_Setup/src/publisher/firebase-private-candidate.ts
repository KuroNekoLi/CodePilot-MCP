import { createHash } from "node:crypto";
import { commandDigest, digest, validBinding, type AutomaticScope, type PublicationBinding } from "../coordinator/schedule-policy.js";
import { isP41Scope } from "../coordinator/staging-scope.js";
import { canonicalLearningPublication, FirebaseOwnerClient } from "../workflows/bbc-firebase-sync.js";
import { CATALOG_PROTOCOL_3_DIGEST } from "./catalog-contract.js";

interface Receipt {
  kind:string; scope:AutomaticScope; jobId:string; manifestSha:string; qualityDigest:string;
  objects:Array<{role:string;key:string;sha256:string;generation:number;sizeBytes:number}>;
}
type Role = "media" | "subtitle" | "reviewedLearning" | "canonicalLearning" | "manifest";
const roles: Role[] = ["media", "subtitle", "reviewedLearning", "canonicalLearning", "manifest"];
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const project = "demo-codepilot-p42";
export const privateCandidateTarget = Object.freeze({
  project, database: "(default)", bucket: project + "-private", ownerUid: "p42-offline-owner",
});

/** The Owner obtains these pins from its validated job and reservation, outside the Worker input. */
export interface OwnerCandidatePins {
  readonly binding: PublicationBinding;
  readonly receiptKey: string;
  readonly jobId: string;
  readonly sourceEpoch: string;
}

function candidateIdentity(input: OwnerCandidatePins, target = privateCandidateTarget as PublicationBinding["target"]) {
  if (!validBinding(input.binding) || commandDigest(input.binding.target) !== commandDigest(target) ||
      input.binding.catalogHash !== CATALOG_PROTOCOL_3_DIGEST || !digest(input.receiptKey) ||
      !input.jobId || !/^p41-local-[0-9a-f]{12}$/.test(input.sourceEpoch)) throw Error("P42_OWNER_BINDING_INVALID");
  // The reservation owns publicationId. Fence, lease and permit never select the record.
  const path = ["p42PrivateCandidates", commandDigest([target, input.binding.publicationId])];
  return {path, bindingDigest: commandDigest(input)};
}

function checkedMaterial(pins: OwnerCandidatePins, read: (key: string) => Buffer) {
  const receiptBytes = read(pins.receiptKey);
  if (sha(receiptBytes) !== pins.receiptKey) throw Error("P42_RECEIPT_HASH");
  const receipt = JSON.parse(receiptBytes.toString("utf8")) as Receipt;
  const b = pins.binding;
  if (receipt.kind !== "p41-private-candidate" || !isP41Scope(receipt.scope, pins.sourceEpoch) ||
      receipt.jobId !== pins.jobId || receipt.manifestSha !== b.manifestHash || receipt.qualityDigest !== b.qualityDigest ||
      !Array.isArray(receipt.objects) || receipt.objects.length !== roles.length) throw Error("P42_QUALITY_BINDING");
  const expected = {media:b.mediaHash, subtitle:b.subtitleHash, reviewedLearning:b.learningHash, manifest:b.manifestHash};
  const material = roles.map(role => {
    const item = receipt.objects.find(obj => obj.role === role);
    if (!item || item.key !== item.sha256 || !digest(item.key) || item.generation !== 1 ||
        !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes <= 0 || item.sizeBytes > 8 * 1024 * 1024 ||
        (role !== "canonicalLearning" && item.sha256 !== expected[role])) throw Error("P42_ARTIFACT_BINDING");
    const bytes = Buffer.from(read(item.key));
    if (bytes.length !== item.sizeBytes || sha(bytes) !== item.sha256) throw Error("P42_ARTIFACT_HASH");
    return {role, sha256:item.sha256, size:item.sizeBytes, bytes, path:"private-candidates/sha256/" + item.sha256};
  });
  const canonical = canonicalLearningPublication(material[2]!.bytes, b.learningHash);
  if (canonical.sha256 !== material[3]!.sha256) throw Error("P42_CANONICAL_BINDING");
  const manifest = JSON.parse(material[4]!.bytes.toString("utf8"));
  if (manifest.schema !== "validated-elp-artifact-v1" || manifest.video_id !== b.videoId ||
      manifest.hashes?.media !== b.mediaHash || manifest.hashes?.subtitle !== b.subtitleHash ||
      manifest.hashes?.learning_content !== b.learningHash) throw Error("P42_MANIFEST_BINDING");
  return material;
}

function loopback(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error("P42_OFFLINE_ENDPOINT");
  return "http://127.0.0.1:" + port;
}

/** Private preparation only. There is no remote effect, debit, credit or worker entry point. */
export function openOfflineCandidatePublisher(firestorePort: number, storagePort: number) {
  const firestoreBase = loopback(firestorePort), storage = loopback(storagePort);
  const client = new FirebaseOwnerClient({...privateCandidateTarget, uid:privateCandidateTarget.ownerUid,
    firestoreBase, storageApiBase:storage + "/storage/v1", storageUploadBase:storage}, "owner", (input, init) => {
    if (!(input instanceof URL) || ![firestoreBase, storage].includes(input.origin)) throw Error("P42_OFFLINE_ENDPOINT");
    return fetch(input, {...init, redirect:"error", signal:AbortSignal.timeout(10_000)});
  });

  return privateCandidatePublisher(client,privateCandidateTarget);
}

export function privateCandidatePublisher(client:FirebaseOwnerClient,target:PublicationBinding["target"]) {
  if(target.ownerUid!==client.cfg.uid||target.project!==client.cfg.project||target.bucket!==client.cfg.bucket||target.database!=="(default)")
    throw Error("P42_OWNER_BINDING_INVALID");
  async function inspect(pins: OwnerCandidatePins) {
    const {path, bindingDigest} = candidateIdentity(pins,target);
    const doc = await client.readDoc(path);
    if (!doc) return null;
    const fields = doc.fields;
    const objects = fields.objects;
    if (fields.kind !== "p42-private-v1" || fields.bindingDigest !== bindingDigest ||
        !Array.isArray(objects) || objects.length !== roles.length ||
        !objects.every((item, i) => item && item.role === roles[i] && digest(item.sha256) &&
          typeof item.generation === "string" && /^[1-9][0-9]{0,19}$/.test(item.generation) &&
          Number.isSafeInteger(item.size) && item.size > 0 && item.path === "private-candidates/sha256/" + item.sha256) ||
        objects[0].sha256 !== pins.binding.mediaHash || objects[1].sha256 !== pins.binding.subtitleHash ||
        objects[2].sha256 !== pins.binding.learningHash || objects[4].sha256 !== pins.binding.manifestHash ||
        fields.recordDigest !== commandDigest([bindingDigest, objects])) throw Error("P42_CANDIDATE_CONFLICT");
    if(!doc.createTime||doc.createTime!==doc.updateTime)throw Error("P42_CANDIDATE_CONFLICT");
    return {status:"PRIVATE" as const, bindingDigest, recordDigest:fields.recordDigest as string, objects};
  }
  async function reconcile(pins: OwnerCandidatePins) {
    candidateIdentity(pins,target);
    try {
      const found=await inspect(pins);
      return found?{status:found.status,bindingDigest:found.bindingDigest,recordDigest:found.recordDigest}:{status:"UNKNOWN" as const};
    } catch (error) {
      if (error instanceof Error && error.message === "P42_CANDIDATE_CONFLICT") throw error;
      return {status:"UNKNOWN" as const};
    }
  }
  return {
    inspect,
    async reconcile(input: OwnerCandidatePins) {
      return reconcile(structuredClone(input));
    },
    async prepare(input: OwnerCandidatePins, readVault: (key: string) => Buffer) {
      const pins = structuredClone(input);
      const {path, bindingDigest} = candidateIdentity(pins,target);
      const prior = await inspect(pins);
      if (prior) return {status:prior.status,bindingDigest:prior.bindingDigest,recordDigest:prior.recordDigest};
      const objects = [];
      for (const item of checkedMaterial(pins, readVault)) {
        try {
          await client.putObject(item.path, item.bytes, "application/octet-stream", {sha256:item.sha256}, item.size);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "BBC_FIREBASE_HTTP_412") throw error;
        }
        const meta = await client.storageMetadata(item.path);
        if (!meta || meta.bucket !== target.bucket || meta.name !== item.path ||
            meta.size !== String(item.size) || meta.metadata?.sha256 !== item.sha256 || meta.metadata?.firebaseStorageDownloadTokens ||
            typeof meta.generation !== "string" || !/^[1-9][0-9]{0,19}$/.test(meta.generation))
          throw Error("P42_OBJECT_GENERATION");
        await client.verifyGeneration(item.path, meta.generation, item.sha256, item.size);
        objects.push({role:item.role, path:item.path, generation:meta.generation, sha256:item.sha256, size:item.size});
      }
      const recordDigest = commandDigest([bindingDigest, objects]);
      try {
        await client.commitDocuments([{path, previous:null, fields:{kind:"p42-private-v1", bindingDigest, objects, recordDigest}}]);
      } catch {
        // One read can corroborate an ACK loss. Absence never authorizes an effect retry.
        return reconcile(pins);
      }
      return {status:"PRIVATE" as const, bindingDigest, recordDigest};
    },
  };
}
