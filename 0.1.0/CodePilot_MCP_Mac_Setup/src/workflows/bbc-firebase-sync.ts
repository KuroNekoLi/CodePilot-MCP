import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { validateBbcArtifacts, validateAudioLearningArtifacts } from "./bbc-quality.js";
import { contentIdentity, type ContentIdentity } from "../publisher/content-identity.js";
import { prepareContentCandidate, type ContentRef } from "../publisher/content-candidate.js";
import { getDataDirectory } from "../storage.js";
import type { BbcFirebaseTarget } from "../publisher/contract.js";

const FIREBASE_PROJECT = "english-learning-player-auth";
const FIREBASE_BUCKET = "english-learning-player-auth.firebasestorage.app";
import { BBC_PUBLICATION_MAX_MEDIA as MAX_MEDIA, BBC_PUBLICATION_MAX_SMALL as MAX_SMALL } from "./bbc-publication-limits.js";
const HASH = /^[a-f0-9]{64}$/;

type Config = BbcFirebaseTarget;
export function targetCatalogScope(target: Pick<BbcFirebaseTarget, "catalogScope">): "platform" | "private" {
  return target.catalogScope === "platform" ? "platform" : "private";
}
export function targetCatalogOwner(target: Pick<BbcFirebaseTarget, "uid" | "catalogScope">): string {
  return targetCatalogScope(target) === "platform" ? "platform" : target.uid;
}
export function targetRootSegments(target: Pick<BbcFirebaseTarget, "uid" | "catalogScope">): readonly [string, string] {
  return targetCatalogScope(target) === "platform" ? ["platformCatalog", "v1"] : ["users", target.uid];
}
export function targetStoragePrefix(target: Pick<BbcFirebaseTarget, "uid" | "catalogScope">): string {
  return targetCatalogScope(target) === "platform" ? "platform" : `users/${target.uid}`;
}
type CatalogTargetOrUid = string | Pick<BbcFirebaseTarget, "uid" | "catalogScope">;
function resolveScope(targetOrUid: CatalogTargetOrUid): {
  scope: "platform" | "private";
  owner: string;
  root: readonly [string, string];
  storagePrefix: string;
} {
  if (typeof targetOrUid === "string") {
    return targetOrUid === "platform"
      ? { scope: "platform", owner: "platform", root: ["platformCatalog", "v1"], storagePrefix: "platform" }
      : { scope: "private", owner: targetOrUid, root: ["users", targetOrUid], storagePrefix: `users/${targetOrUid}` };
  }
  return {
    scope: targetCatalogScope(targetOrUid),
    owner: targetCatalogOwner(targetOrUid),
    root: targetRootSegments(targetOrUid),
    storagePrefix: targetStoragePrefix(targetOrUid),
  };
}
export type FirestoreDoc = { fields: Record<string, unknown>; createTime?: string; updateTime?: string };
type AudioPublicationFields = {
  title:string;category:string|null;media_path:string|null;subtitle_path:string|null;learning_content_path:string|null;
  media_hash:string|null;subtitle_hash:string|null;learning_content_hash:string|null;quality_review_status:string|null;checkpoint_json:string;
};
export type BbcPublicationJob=AudioPublicationFields&{video_id:string};
export type OriginalPublicationJob=AudioPublicationFields&{material_id:string;source_key:string};
export type ContentPublicationJob=AudioPublicationFields&{content_identity:ContentIdentity};
type AudioPublicationContext<J extends AudioPublicationFields> = {
  target:BbcFirebaseTarget;
  requireCategory?:boolean;
  requireReadOnlyAtomicCategorySnapshot?:boolean;
  requireCatalogProjection?:boolean;
  catalogProtocol?:2|3;
  /** Trusted Scheduled projection entry. The decision is independently loaded here. */
  scheduledPublication?:string;
  projectSharedContent?:(input:{target:BbcFirebaseTarget&{material_id:string};readback:Record<string,string>;scheduledDecisionId:string})=>Promise<unknown>;
  publisherIdentity:{service:string;publication_id:string;generation:number};
  credentialProvider:()=>Promise<string>|string;
  artifactProvider:{root:string;resolve:(job:J)=>Promise<{media_path:string;subtitle_path:string;learning_content_path:string}>};
  // Shadow candidate only; no production caller enables this hook.
  contentCandidate?: { ref: ContentRef; accept: (candidate: ReturnType<typeof prepareContentCandidate>) => Promise<void> | void };
  hooks?:{afterStorageUploaded?:()=>Promise<void>|void;beforeFirestoreCommit?:()=>Promise<void>|void;afterFirestoreCommit?:()=>Promise<void>|void;afterFirebaseReadback?:()=>Promise<void>|void};
};

export type BbcPublicationContext=AudioPublicationContext<BbcPublicationJob>;
export type OriginalPublicationContext=AudioPublicationContext<OriginalPublicationJob>;
export type ContentPublicationContext=AudioPublicationContext<ContentPublicationJob>;

function config(): Config {
  const path = join(getDataDirectory(), "firebase-owner.json");
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) throw new Error("BBC_FIREBASE_OWNER_CONFIG_UNSAFE");
    const value = JSON.parse(readFileSync(path, "utf8")) as { owner_uid?: string };
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(value.owner_uid ?? "")) throw new Error("BBC_FIREBASE_OWNER_CONFIG_INVALID");
    return { project: FIREBASE_PROJECT, bucket: FIREBASE_BUCKET, uid: value.owner_uid! };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error("BBC_FIREBASE_OWNER_NOT_CONFIGURED");
  }
}

export function configureBbcFirebaseOwner(input: { owner_uid: string }): { configured: true; project: string; bucket: string; owner_uid: string } {
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(input.owner_uid)) throw new Error("BBC_FIREBASE_OWNER_CONFIG_INVALID");
  const dir = resolve(getDataDirectory()); mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const target = join(dir, "firebase-owner.json"), temp = join(dir, `.firebase-owner-${process.pid}-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify({ owner_uid: input.owner_uid }, null, 2) + "\n", "utf8"); } finally { closeSync(fd); }
    renameSync(temp, target);
  } catch (error) { throw new Error(`BBC_FIREBASE_OWNER_CONFIG_WRITE_FAILED:${error instanceof Error ? error.name : "unknown"}`); }
  return { configured: true, project: FIREBASE_PROJECT, bucket: FIREBASE_BUCKET, owner_uid: input.owner_uid };
}

/** Obtain a short-lived Google OAuth access token from local ADC; never print or persist it. */
function adminAccessToken(): string {
  try {
    const token = execFileSync(process.env.GCLOUD_PATH ?? "gcloud", ["auth", "application-default", "print-access-token"], { encoding: "utf8", timeout: 20_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!token || /\s/.test(token)) throw new Error("empty");
    return token;
  } catch { throw new Error("BBC_FIREBASE_ADMIN_ADC_UNAVAILABLE"); }
}

function hash(bytes: Buffer | Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }
async function hashFile(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return digest.digest("hex");
}
function checkedFile(path: string, max: number, explicitRoot?:string): { path: string; size: number; mtimeMs: number } {
  const configured=process.env.BBC_LIBRARY_DIRECTORY?.trim();
  const defaultLibrary=process.platform==="darwin"?join(homedir(),"Library","Mobile Documents","com~apple~CloudDocs","英文學習"):null;
  const library=explicitRoot??configured??defaultLibrary;
  if(!library)throw new Error("BBC_LIBRARY_DIRECTORY_REQUIRED");
  const root = resolve(library), target = resolve(path), info = lstatSync(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > max) throw new Error("BBC_FIREBASE_ARTIFACT_FILE_INVALID");
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || target !== resolve(root, rel)) throw new Error("BBC_FIREBASE_LIBRARY_PATH_REQUIRED");
  let walk = root;
  for (const part of rel.split(sep)) { walk = resolve(walk, part); if (lstatSync(walk).isSymbolicLink()) throw new Error("BBC_FIREBASE_SYMLINK_FORBIDDEN"); }
  return { path: target, size: info.size, mtimeMs: info.mtimeMs };
}

function encodeValue(value: unknown): Record<string, unknown> {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number" && Number.isSafeInteger(value)) return { integerValue: String(value) };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (value && typeof value === "object") return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeValue(v)])) } };
  throw new Error("BBC_FIREBASE_FIELD_TYPE_INVALID");
}
function decodeValue(value: Record<string, any>): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  // Firestore server-generated completion/update timestamps are RFC3339
  // strings. Preserve their nanosecond precision instead of converting to Date.
  if ("timestampValue" in value) {
    const timestamp=value.timestampValue;
    if(typeof timestamp!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(timestamp)||!Number.isFinite(Date.parse(timestamp)))
      throw new Error("BBC_FIREBASE_REMOTE_FIELD_INVALID");
    return timestamp;
  }
  if ("mapValue" in value) return decodeFields(value.mapValue.fields ?? {});
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
  throw new Error("BBC_FIREBASE_REMOTE_FIELD_INVALID");
}
function decodeFields(fields: Record<string, Record<string, any>>): Record<string, unknown> { return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)])); }
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
/** Canonical ELP storage representation; the original reviewed artifact is immutable. */
export function canonicalLearningPublication(raw: Buffer, reviewedHash: string): { bytes: Buffer; documentId: string; sha256: string } {
  if (raw.length <= 0 || raw.length > MAX_SMALL || hash(raw) !== reviewedHash)
    throw new Error("BBC_FIREBASE_REVIEWED_HASHES_REQUIRED");
  const payload = canonical(JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(raw)));
  const bytes = Buffer.from(JSON.stringify(payload), "utf8");
  if (bytes.length <= 0 || bytes.length > MAX_SMALL) throw new Error("BBC_FIREBASE_LEARNING_SIZE_INVALID");
  return { bytes, documentId: hash(Buffer.from(JSON.stringify(["learning-document-v1", payload]))), sha256: hash(bytes) };
}

export type PublisherReadBudget = {
  point_read_attempts:number; point_read_missing:number;
  category_query_attempts:number; category_documents_returned:number;
  category_query_reused:number; list_request_attempts:number; list_documents_returned:number;
  category_snapshot_reads:number; category_fence_transactions:number;
};
// These are application-level attempts/returned documents, not billed reads.
export class FirebaseOwnerClient {
  private readonly budget:PublisherReadBudget={
    point_read_attempts:0,point_read_missing:0,category_query_attempts:0,
    category_documents_returned:0,category_query_reused:0,list_request_attempts:0,list_documents_returned:0,
    category_snapshot_reads:0,category_fence_transactions:0,
  };
  readBudget():PublisherReadBudget{return {...this.budget};}
  noteCategoryReuse(){this.budget.category_query_reused++;}
  constructor(readonly cfg: Config, private readonly credentialProvider: string,
    private readonly transport: typeof fetch = (input, init) => fetch(input, init)) {}
  private firestore(path: readonly string[], params?: Record<string, string>): URL {
    const url = new URL(`${this.cfg.firestoreBase??"https://firestore.googleapis.com"}/v1/projects/${this.cfg.project}/databases/(default)/documents/${path.map(encodeURIComponent).join("/")}`);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    return url;
  }
  private storage(path: string, params?: Record<string, string>): URL {
    const apiBase=this.cfg.storageApiBase?.replace(/\/+$/u,"");
    const endpoint=apiBase?`${apiBase}/b/${encodeURIComponent(this.cfg.bucket)}/o/${encodeURIComponent(path)}`:`${this.cfg.storageBase??"https://firebasestorage.googleapis.com"}/v0/b/${encodeURIComponent(this.cfg.bucket)}/o/${encodeURIComponent(path)}`;
    const url = new URL(endpoint);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    return url;
  }
  private async request(url: URL, init: RequestInit = {}): Promise<Response> {
    const response = await this.transport(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${this.credentialProvider}` } });
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    return response;
  }
  async readDoc(path: readonly string[], fieldMask?:readonly string[],transaction?:string): Promise<FirestoreDoc | null> {
    this.budget.point_read_attempts++;
    if(transaction){
      // The emulator REST GET transaction query parameter fails to decode
      // protobuf bytes. BatchGet carries the same transaction in the JSON body.
      const name=`projects/${this.cfg.project}/databases/(default)/documents/${path.join("/")}`;
      const url=new URL(`${this.cfg.firestoreBase??"https://firestore.googleapis.com/"}/v1/projects/${this.cfg.project}/databases/(default)/documents:batchGet`);
      const response=await this.request(url,{method:"POST",signal:AbortSignal.timeout(10_000),
        headers:{"content-type":"application/json"},body:JSON.stringify({documents:[name],transaction,
          ...(fieldMask?.length?{mask:{fieldPaths:fieldMask}}:{})})});
      const rows=await response.json() as unknown;
      if(!Array.isArray(rows)||rows.length!==1)throw new Error("BBC_FIREBASE_TRANSACTION_READ_INVALID");
      const row=record(rows[0]),found=record(row?.found);
      if(row?.missing===name&&!found){this.budget.point_read_missing++;return null;}
      if(!found||found.name!==name||typeof found.updateTime!=="string"||!record(found.fields)||row?.missing!==undefined)
        throw new Error("BBC_FIREBASE_TRANSACTION_READ_INVALID");
      return {fields:decodeFields(found.fields as Record<string,Record<string,any>>),updateTime:found.updateTime,
        ...(typeof found.createTime==="string"?{createTime:found.createTime}:{})};
    }
    const url = this.firestore(path);
    for(const field of fieldMask ?? []) url.searchParams.append("mask.fieldPaths",field);
    const response = await this.transport(url, { ...(transaction?{signal:AbortSignal.timeout(10_000)}:{}), headers: { authorization: `Bearer ${this.credentialProvider}` } });
    if (response.status === 404) {this.budget.point_read_missing++;return null;}
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    const value = await response.json() as { fields?: Record<string, Record<string, any>>; createTime?: string; updateTime?: string };
    return { fields: decodeFields(value.fields ?? {}), ...(value.updateTime ? { updateTime: value.updateTime } : {}),
      ...(typeof value.createTime==="string"?{createTime:value.createTime}:{}) };
  }
  async listDocs(collectionPath: readonly string[]): Promise<Array<{ id: string; document: FirestoreDoc }>> {
    const result: Array<{ id: string; document: FirestoreDoc }> = [];
    let pageToken: string | undefined;
    do {
      this.budget.list_request_attempts++;
      const response = await this.request(this.firestore(collectionPath, { pageSize: "500", ...(pageToken ? { pageToken } : {}) }));
      const value = await response.json() as { documents?: Array<{ name: string; fields?: Record<string, Record<string, any>>; updateTime?: string }>; nextPageToken?: string };
      this.budget.list_documents_returned+=value.documents?.length??0;
      for (const row of value.documents ?? []) {
        const id = row.name.split("/").at(-1) ?? "";
        result.push({ id, document: { fields: decodeFields(row.fields ?? {}), ...(row.updateTime ? { updateTime: row.updateTime } : {}) } });
      }
      pageToken = value.nextPageToken;
      if (result.length > 10_000) throw new Error("BBC_FIREBASE_INDEX_SCAN_LIMIT");
    } while (pageToken);
    return result;
  }
  // Taxonomy depends only on folder records, not on every material placement
  // or title. Query the canonical source directly so concurrent edits remain visible.
  async listCategoryDocs(collectionPath: readonly string[]): Promise<Array<{ id: string; document: FirestoreDoc }>> {
    const expectedRoot = targetRootSegments(this.cfg);
    const expectedOwner = targetCatalogOwner(this.cfg);
    if (collectionPath.length !== expectedRoot.length + 1 || collectionPath[0] !== expectedRoot[0] ||
        collectionPath[1] !== expectedRoot[1] || collectionPath[2] !== "libraryChanges") {
      throw new Error("BBC_FIREBASE_CATEGORY_QUERY_SCOPE_INVALID");
    }
    const url = this.firestore(collectionPath.slice(0, -1));
    url.pathname += ":runQuery";
    const body = { structuredQuery: {
      from: [{ collectionId: "libraryChanges" }],
      where: { fieldFilter: { field: { fieldPath: "field" }, op: "IN",
        value: encodeValue(["folderName", "folderParent", "folderDeleted"]) } },
      limit: 10_001,
    } };
    this.budget.category_query_attempts++;
    const response = await this.request(url, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const rows = await response.json() as Array<{ document?: { name: string; fields?: Record<string, Record<string, any>>; updateTime?: string } }>;
    if (!Array.isArray(rows)) throw new Error("BBC_FIREBASE_CATEGORY_QUERY_INVALID");
    this.budget.category_documents_returned+=rows.filter(row=>!!row.document).length;
    const result: Array<{ id: string; document: FirestoreDoc }> = [];
    for (const row of rows) {
      if (!row.document) continue;
      const { name, fields, updateTime } = row.document;
      const prefix = "projects/" + this.cfg.project + "/databases/(default)/documents/" + collectionPath.join("/") + "/";
      if (typeof name !== "string" || !name.startsWith(prefix) || name.slice(prefix.length).includes("/") || !name.slice(prefix.length)) {
        throw new Error("BBC_FIREBASE_CATEGORY_QUERY_INVALID");
      }
      const decoded = decodeFields(fields ?? {});
      if (!["folderName", "folderParent", "folderDeleted"].includes(String(decoded.field)) ||
          decoded.ownerId !== expectedOwner) throw new Error("BBC_FIREBASE_CATEGORY_QUERY_INVALID");
      result.push({ id: name.slice(prefix.length), document: { fields: decoded, ...(updateTime ? { updateTime } : {}) } });
      if (result.length > 10_000) throw new Error("BBC_FIREBASE_INDEX_SCAN_LIMIT");
    }
    return result;
  }
  async commitDocuments(writes:Array<{path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null}>,transaction?:string):Promise<void> {
    const url=new URL(`${this.cfg.firestoreBase??"https://firestore.googleapis.com"}/v1/projects/${this.cfg.project}/databases/(default)/documents:commit`);
    const body={...(transaction?{transaction}:{}),writes:writes.map(({path,fields,previous})=>({update:{name:`projects/${this.cfg.project}/databases/(default)/documents/${path.map(encodeURIComponent).join("/")}`,fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,encodeValue(v)]))},currentDocument:previous?.updateTime?{updateTime:previous.updateTime}:{exists:false}}))};
    await this.request(url,{method:"POST",...(transaction?{signal:AbortSignal.timeout(10_000)}:{}),headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  }
  async readCategorySnapshot(targetOrUid:CatalogTargetOrUid,transaction?:string){
    this.budget.category_snapshot_reads++;
    const {owner}=resolveScope(targetOrUid);
    const doc=await this.readDoc(atomicCategoryPath(targetOrUid),undefined,transaction);
    return doc?decodeAtomicCategorySnapshot(owner,doc):null;
  }
  private async transactionRequest(method:"beginTransaction"|"rollback",body:unknown){
    const url=new URL(`${this.cfg.firestoreBase??"https://firestore.googleapis.com/"}/v1/projects/${this.cfg.project}/databases/(default)/documents:${method}`);
    return this.request(url,{method:"POST",signal:AbortSignal.timeout(10_000),headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  }
  /** Recheck the independent read set in the transaction that writes a receipt.
   * GCS and the first pass over the Catalog stay outside the transaction. */
  async commitReadFenced(writes:PlannedWrite[], reads:ReadonlyArray<{
    path:readonly string[]; version:string|null;
  }>):Promise<void>{
    const begin=await this.transactionRequest("beginTransaction",{options:{readWrite:{}}});
    const result=await begin.json() as {transaction?:string};
    if(typeof result.transaction!=="string"||!result.transaction)throw Error("BBC_FIREBASE_TRANSACTION_READ_INVALID");
    const transaction=result.transaction;
    let committed=false;
    try{
      const current=await Promise.all(reads.map(async ({path,version})=>{
        const doc=await this.readDoc(path,undefined,transaction);
        return doc===null?version===null:typeof doc.updateTime==="string"&&doc.updateTime===version;
      }));
      if(!current.every(Boolean))throw Error("CATALOG_REVISION_CONFLICT");
      await this.commitDocuments(writes,transaction);
      committed=true;
    }finally{
      if(!committed)try{await this.transactionRequest("rollback",{transaction});}catch{/* server expires it */}
    }
  }
  async commitCategoryFenced(targetOrUid:CatalogTargetOrUid,expected:AtomicCategorySnapshot,writes:PlannedWrite[],category:CategoryPlan){
    this.budget.category_fence_transactions++;
    const {owner}=resolveScope(targetOrUid);
    const begin=await this.transactionRequest("beginTransaction",{options:{readWrite:{}}});
    const result=await begin.json() as {transaction?:string};
    if(typeof result.transaction!=="string"||!result.transaction)throw new Error("BBC_FIREBASE_CATEGORY_TRANSACTION_INVALID");
    const transaction=result.transaction;
    let committed=false;
    try{
      // Keep this transaction short: Storage, validation and ordinary planning
      // already finished. Firestore tracks the snapshot read through commit.
      const current=await this.readCategorySnapshot(targetOrUid,transaction);
      if(!current||current.doc.updateTime!==expected.doc.updateTime||
        current.revision!==expected.revision||current.doc.fields.recordsJson!==expected.doc.fields.recordsJson)
        throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_CHANGED");
      const finalWrites=[...writes];
      if(category.provision){
        const changes=writes.filter(w=>w.path.at(-2)==="libraryChanges"&&
          typeof w.fields.field==="string"&&w.fields.field.startsWith("folder")).map(w=>w.fields);
        if(changes.length!==2)throw new Error("BBC_FIREBASE_CATEGORY_PROVISION_WRITES_INVALID");
        finalWrites.push({path:atomicCategoryPath(targetOrUid),previous:current.doc,fields:nextAtomicCategoryFields(owner,current,changes)});
      }
      await this.commitDocuments(finalWrites,transaction);
      committed=true;
    }finally{
      if(!committed)try{await this.transactionRequest("rollback",{transaction});}catch{/* transaction expires server-side */}
    }
  }
  async storageMetadata(path: string): Promise<Record<string, any> | null> {
    const response = await this.transport(this.storage(path), { headers: { authorization: `Bearer ${this.credentialProvider}` } });
    if (response.status === 404) return null;
    if (!response.ok) {
      const detail = await response.clone().json().catch(() => null) as { error?: { message?: unknown } } | null;
      const permission = typeof detail?.error?.message === "string" ? detail.error.message.match(/Permission '([A-Za-z.]+)' denied/)?.[1]?.replace(/\./gu, "_") : undefined;
      throw new Error(`BBC_FIREBASE_HTTP_${response.status}_OBJECT_${createHash("sha256").update(path).digest("hex").slice(0, 12)}${permission ? `_PERMISSION_${permission}` : ""}`);
    }
    return await response.json() as Record<string, any>;
  }
  async putObject(path: string, filePath: string | Buffer, mime: string, metadata: Record<string, string>, size: number): Promise<void> {
    const boundary = `codepilot-${randomUUID()}`;
    const fields = { name: path, contentType: mime, metadata };
    const prefix = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(fields)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`);
    const suffix = Buffer.from(`\r\n--${boundary}--`);
    const parts = Readable.from((async function* () { yield prefix; if (Buffer.isBuffer(filePath)) yield filePath; else yield* createReadStream(filePath); yield suffix; })());
    const body = Readable.toWeb(parts) as ReadableStream;
    const init = {
      method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}`, "content-length": String(prefix.length + size + suffix.length) }, body, duplex: "half" as any,
    };
    const endpoint=this.cfg.storageUploadBase??"https://storage.googleapis.com";
    await this.request(new URL(`${endpoint}/upload/storage/v1/b/${encodeURIComponent(this.cfg.bucket)}/o?uploadType=multipart&ifGenerationMatch=0&name=${encodeURIComponent(path)}`), init as RequestInit);
  }
  async verifyGeneration(path: string, generation: string, expectedHash: string, expectedSize: number): Promise<void> {
    if (!/^[1-9][0-9]{0,19}$/.test(generation) || !HASH.test(expectedHash) ||
        !Number.isSafeInteger(expectedSize) || expectedSize <= 0) throw Error("BBC_FIREBASE_GENERATION_INVALID");
    const response = await this.request(this.storage(path, {alt:"media", generation, ifGenerationMatch:generation}));
    if (!response.body) throw Error("BBC_FIREBASE_STORAGE_READBACK_MISMATCH");
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])) {
      size += chunk.length;
      if (size > expectedSize) throw Error("BBC_FIREBASE_STORAGE_READBACK_MISMATCH");
      hash.update(chunk);
    }
    if (size !== expectedSize || hash.digest("hex") !== expectedHash) throw Error("BBC_FIREBASE_STORAGE_READBACK_MISMATCH");
  }
  async verifyObject(path: string, expectedHash: string, expectedSize: number, metadataExpected: Record<string, string>): Promise<void> {
    const meta = await this.storageMetadata(path);
    if (!meta || meta.name !== path || Number(meta.size) !== expectedSize || meta.metadata?.sha256 !== expectedHash || Object.entries(metadataExpected).some(([k, v]) => meta.metadata?.[k] !== v)) throw new Error("BBC_FIREBASE_STORAGE_METADATA_MISMATCH");
    const response = await this.request(this.storage(path, { alt: "media" }));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== expectedSize || hash(bytes) !== expectedHash) throw new Error("BBC_FIREBASE_STORAGE_READBACK_MISMATCH");
  }
  async ensureObject(path: string, filePath: string | Buffer, mime: string, digest: string, size: number, metadata: Record<string, string>): Promise<"uploaded" | "skipped"> {
    const current = await this.storageMetadata(path);
    if (current && current.metadata?.sha256 === digest && Number(current.size) === size) {
      await this.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
      return "skipped";
    }
    if(current)throw new Error("BBC_FIREBASE_IMMUTABLE_OBJECT_CONFLICT");
    if (Buffer.isBuffer(filePath)) {
      if (filePath.length !== size || hash(filePath) !== digest) throw new Error("BBC_FIREBASE_LOCAL_FILE_CHANGED");
      await this.putObject(path, filePath, mime, metadata, size);
    } else {
      const before = statSync(filePath);
      if (before.size !== size || await hashFile(filePath) !== digest) throw new Error("BBC_FIREBASE_LOCAL_FILE_CHANGED");
      await this.putObject(path, filePath, mime, metadata, size);
      const after = statSync(filePath);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("BBC_FIREBASE_LOCAL_FILE_CHANGED_DURING_UPLOAD");
    }
    await this.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
    return "uploaded";
  }
}

export type CatalogExpected = {
  materialId:string;title:string;assetId:string;mediaHash:string;mediaBytes:number;
  subtitleHash:string;subtitleBytes:number;learningHash:string;learningBytes:number;
  documentId:string;folderId:string|null;rootId:string|null;folderName:string|null;
};
function record(value:unknown):Record<string,unknown>|null {
  return value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : null;
}
export function catalogProjectionEvidence(catalog:Record<string,unknown>|null,state:Record<string,unknown>|null,expected:CatalogExpected):string|null {
  if(!catalog || !state || state.catalogReady!==true ||
     !Number.isSafeInteger(catalog.highWater) || catalog.revision!==catalog.highWater ||
     catalog.epoch!==state.epoch || catalog.highWater!==state.catalogRevision ||
     !Array.isArray(catalog.materials) || !Array.isArray(catalog.folders)) return null;
  const matches=catalog.materials.map(record).filter(m=>m?.id===expected.materialId);
  const item=matches[0];
  if(matches.length!==1 || !item || item.sha256!==expected.mediaHash ||
     item.assetId!==expected.assetId || item.byteLength!==expected.mediaBytes ||
     item.displayName!==expected.title || !Array.isArray(item.folderIds) ||
     !Array.isArray(item.subtitleTracks)) return null;
  if(expected.folderId) {
    const folder=catalog.folders.map(record).find(f=>f?.id===expected.folderId);
    const root=catalog.folders.map(record).find(f=>f?.id===expected.rootId);
    if(item.folderIds.length!==1 || item.folderIds[0]!==expected.folderId ||
       !folder || folder.parentId!==expected.rootId || folder.name!==expected.folderName ||
       !root || root.parentId!==null) return null;
  }
  const tracks=item.subtitleTracks.map(record);
  for(const language of ["en","zh-TW"]) {
    const matching=tracks.filter(t=>t?.languageTag===language), track=matching[0];
    if(matching.length!==1 || !track || track.sha256!==expected.subtitleHash ||
       track.byteLength!==expected.subtitleBytes || track.cueProjection!=="bilingual") return null;
  }
  const learning=record(item.learningManifest);
  if(!learning || learning.documentId!==expected.documentId ||
     learning.sha256!==expected.learningHash || learning.byteLength!==expected.learningBytes) return null;
  return hash(Buffer.from(JSON.stringify(canonical({epoch:catalog.epoch,revision:catalog.highWater,
    materialId:item.id,sha256:item.sha256,folderIds:item.folderIds,tracks,learning}))));
}

async function waitForCatalogProjection(client:FirebaseOwnerClient,uid:string,expected:CatalogExpected):Promise<string> {
  // Cloud Functions are eventually delivered. Bounded polling is server-side
  // and only for a publication; a timeout must never issue a success receipt.
  for(const delay of [0,1000,2000,4000,8000,8000,8000,8000]) {
    if(delay) await new Promise<void>(resolveWait=>setTimeout(resolveWait,delay));
    const [catalog,state]=await Promise.all([
      client.readDoc(["users",uid,"snapshots","catalog"],["epoch","revision","highWater","materials","folders"]),
      client.readDoc(["users",uid,"syncV2","state"],["epoch","catalogRevision","catalogReady"]),
    ]);
    const evidence=catalogProjectionEvidence(catalog?.fields??null,state?.fields??null,expected);
    if(evidence) return evidence;
  }
  throw new Error("BBC_FIREBASE_CATALOG_PROJECTION_READBACK_REQUIRED");
}

type PlannedWrite={path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null};
const v3Id=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const v3Integer=(v:unknown,min=0):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=min;
function v3CatalogState(s:Record<string,unknown>|null|undefined){
  if(!s||s.protocolVersion!==3||s.domain!=="catalog"||s.ready!==true||
    !v3Integer(s.generation,1)||!v3Integer(s.revision)||!v3Integer(s.retentionFloor)||
    s.retentionFloor>s.revision||s.snapshotGeneration!==s.generation||
    !v3Integer(s.partitionCount,1)||![1,2,4,8,16,32,64].includes(s.partitionCount))
    throw new Error("BBC_FIREBASE_V3_CATALOG_NOT_READY");
  return {generation:s.generation,revision:s.revision,count:s.partitionCount};
}
export async function requireCatalogV3(client:Pick<FirebaseOwnerClient,"readDoc">,targetOrUid:CatalogTargetOrUid){
  const {root}=resolveScope(targetOrUid);
  const [manifest,state]=await Promise.all([
    client.readDoc([...root,"syncV3","manifest"]),
    client.readDoc([...root,"syncV3","catalogState"]),
  ]);
  if(manifest?.fields.protocolVersion!==3||manifest.fields.status!=="ACTIVE")throw new Error("BBC_FIREBASE_V3_NOT_ACTIVE");
  return {...v3CatalogState(state?.fields),retentionFloor:Number(state?.fields.retentionFloor),
    manifestDigest:hash(Buffer.from(JSON.stringify(canonical(manifest.fields))))};
}
export async function publicationProjectionPlan(client:Pick<FirebaseOwnerClient,"readDoc">,targetOrUid:CatalogTargetOrUid,
  materialId:string,identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string,writes:readonly PlannedWrite[]):Promise<PlannedWrite[]>{
  const {owner,root}=resolveScope(targetOrUid);
  if(!v3Id(owner)||!v3Id(materialId)||!v3Id(inboxId)||!v3Id(identity.publication_id)||
    !v3Integer(identity.generation,1)||!HASH.test(payloadHash))throw new Error("BBC_FIREBASE_V3_PUBLICATION_IDENTITY_INVALID");
  const sourcePaths:string[]=[];
  for(const write of writes){
    const path=write.path;
    if(path[0]!==root[0]||path[1]!==root[1])throw new Error("BBC_FIREBASE_V3_SOURCE_SCOPE_INVALID");
    const relative=path.slice(2).join("/");
    if(path[2]==="materials"){
      if(path[3]!==materialId||!(path.length===4||(path.length===6&&
        ((path[4]==="subtitleTracks"&&["en","zh"].includes(path[5]!))||
          (path[4]==="learningDocuments"&&path[5]==="current")))))throw new Error("BBC_FIREBASE_V3_MATERIAL_SCOPE_INVALID");
      sourcePaths.push(relative);
    }else if(path[2]==="libraryChanges"){
      const m=/^(materialTitle|materialFolders|folderName|folderParent)_([A-Za-z0-9_-]{1,128})$/.exec(path[3]??"");
      if(path.length!==4||!m||(m[1]!.startsWith("material")&&m[2]!==materialId))throw new Error("BBC_FIREBASE_V3_LIBRARY_SCOPE_INVALID");
      sourcePaths.push(relative);
    }
  }
  if(!sourcePaths.length||sourcePaths.length>32||new Set(sourcePaths).size!==sourcePaths.length||
    !sourcePaths.some(p=>p==="materials/"+materialId||p.startsWith("materials/"+materialId+"/")||p==="libraryChanges/materialTitle_"+materialId||p==="libraryChanges/materialFolders_"+materialId))
    throw new Error("BBC_FIREBASE_V3_PUBLICATION_SOURCE_INVALID");
  const routes=await Promise.all(sourcePaths.map(async sourcePath=>{
    const path=[...root,"publicationProjectionRoutes",hash(Buffer.from(sourcePath))];
    const previous=await client.readDoc(path);
    if(previous&&!previous.updateTime)throw new Error("BBC_FIREBASE_V3_ROUTE_CAS_REQUIRED");
    return {path,previous,fields:{protocolVersion:3,ownerId:owner,inboxId,sourcePath}};
  }));
  return [...routes,{path:[...root,"publicationProjectionInbox",inboxId],previous:null,
    fields:{protocolVersion:3,ownerId:owner,inboxId,materialId,publicationId:identity.publication_id,
      publicationGeneration:identity.generation,payloadHash,sourcePaths,status:"PENDING",attempts:0,dueAtMs:0}}];
}
const v3Partition=(scope:string,id:string,count:number)=>createHash("sha256").update(scope+"\n"+id).digest().readUInt32BE(0)%count;
export type CatalogV3Readback = {
  generation:number;revision:number;sequence:number;manifestDigest:string;projectionDigest:string;
};
export async function catalogV3ProjectionEvidence(client:Pick<FirebaseOwnerClient,"readDoc">,targetOrUid:CatalogTargetOrUid,
  expected:CatalogExpected,identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string):Promise<string|null>{
  return (await readCatalogV3Projection(client,targetOrUid,expected,identity,inboxId,payloadHash))?.projectionDigest??null;
}
export async function readCatalogV3Projection(client:Pick<FirebaseOwnerClient,"readDoc">,targetOrUid:CatalogTargetOrUid,
  expected:CatalogExpected,identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string,
  verifyContent?:()=>Promise<boolean>):Promise<CatalogV3Readback|null>{
  const {owner,root}=resolveScope(targetOrUid);
  const inboxPath=[...root,"publicationProjectionInbox",inboxId];
  const inbox=await client.readDoc(inboxPath);
  const q=inbox?.fields;
  if(!q)return null;
  if(q.protocolVersion!==3||q.ownerId!==owner||q.inboxId!==inboxId||q.materialId!==expected.materialId||
    q.publicationId!==identity.publication_id||q.publicationGeneration!==identity.generation||q.payloadHash!==payloadHash)
    throw new Error("BBC_FIREBASE_V3_INBOX_IDENTITY_MISMATCH");
  if(q.status==="FAILED")throw new Error("BBC_FIREBASE_V3_INBOX_FAILED");
  if(q.status!=="COMPLETED")return null;
  const before=await requireCatalogV3(client,targetOrUid);
  if(q.projectionGeneration!==before.generation||!v3Integer(q.projectionSequence)||q.projectionSequence>before.revision)return null;
  if(verifyContent && (q.projectionSequence===0||q.projectionSequence<before.retentionFloor))return null;
  const keys=[v3Partition("materials",expected.materialId,before.count)];
  if(expected.folderId)keys.push(v3Partition("folders",expected.folderId,before.count));
  if(expected.rootId)keys.push(v3Partition("folders",expected.rootId,before.count));
  const indexes=[...new Set(keys)],materials:unknown[]=[],folders:unknown[]=[],seen=new Set<string>(),tombstones=new Set<string>();
  const parts=await Promise.all(indexes.map(i=>client.readDoc([...root,"syncV3","catalogState","snapshots","g"+before.generation+"-p"+String(i).padStart(2,"0")])));
  for(const [offset,doc] of parts.entries()){
    const part=doc?.fields,index=indexes[offset]!,snap=record(part?.snapshot);
    if(!part||part.protocolVersion!==3||part.domain!=="catalog"||part.generation!==before.generation||
      part.partitionCount!==before.count||part.index!==index||!snap||snap.schemaVersion!==1||snap.epoch!==before.generation||
      !v3Integer(snap.highWater)||snap.revision!==snap.highWater||snap.highWater>before.revision||
      (verifyContent && snap.highWater<q.projectionSequence))return null;
    for(const scope of ["materials","folders","standaloneSubtitles","tombstones"]){
      const rows=snap[scope];if(!Array.isArray(rows))return null;
      for(const row of rows){
        const v=record(row);if(!v||!v3Id(v.id))return null;
        const kind=scope==="tombstones"?v.scope:scope;
        if(typeof kind!=="string"||!["materials","folders","standaloneSubtitles","subtitles","learning"].includes(kind))return null;
        const key=kind+":"+v.id,canonicalScope=["subtitles","learning"].includes(kind)?"materials":kind;
        if(v3Partition(canonicalScope,v.id,before.count)!==index)return null;
        const set=scope==="tombstones"?tombstones:seen;
        if(set.has(key))return null;set.add(key);
        if(scope==="materials")materials.push(v);if(scope==="folders")folders.push(v);
      }
    }
  }
  for(const key of tombstones)if(seen.has(key))return null;
  if(verifyContent) {
    if(["materials","subtitles","learning"].some(kind=>tombstones.has(kind+":"+expected.materialId)))return null;
    const item=materials.map(record).find(row=>row?.id===expected.materialId);
    if(!item||!Array.isArray(item.subtitleTracks)||item.subtitleTracks.length!==2||
      (expected.folderId===null && (!Array.isArray(item.folderIds)||item.folderIds.length!==0)))return null;
  }
  const projectionDigest=catalogProjectionEvidence({epoch:before.generation,revision:before.revision,highWater:before.revision,materials,folders},
    {epoch:before.generation,catalogRevision:before.revision,catalogReady:true},expected);
  if(!projectionDigest||verifyContent && !await verifyContent())return null;
  if(verifyContent) {
    const current=await client.readDoc(inboxPath);
    if(JSON.stringify(canonical(current?.fields))!==JSON.stringify(canonical(q)))return null;
  }
  const after=await requireCatalogV3(client,targetOrUid);
  if(after.generation!==before.generation||after.revision!==before.revision||after.count!==before.count||
    (verifyContent&&(after.manifestDigest!==before.manifestDigest||after.retentionFloor!==before.retentionFloor)))return null;
  return {generation:before.generation,revision:before.revision,sequence:q.projectionSequence,
    manifestDigest:before.manifestDigest,projectionDigest};
}
async function waitForCatalogV3Projection(client:FirebaseOwnerClient,targetOrUid:CatalogTargetOrUid,expected:CatalogExpected,
  identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string){
  for(const delay of [0,1000,2000,4000,8000,8000,8000,8000]){
    if(delay)await new Promise<void>(resolveWait=>setTimeout(resolveWait,delay));
    const proof=await catalogV3ProjectionEvidence(client,targetOrUid,expected,identity,inboxId,payloadHash);
    if(proof)return proof;
  }
  throw new Error("BBC_FIREBASE_V3_CATALOG_READBACK_REQUIRED");
}

type AudioFirebaseSyncResult={owner_uid:string;catalog_scope?:"platform"|"private";material_id:string;uploaded:string[];skipped:string[];readback:Record<string,string>;firebase_sync_status:"VERIFIED"};
export type BbcFirebaseSyncResult=AudioFirebaseSyncResult&{video_id:string};
export type ContentFirebaseSyncResult=AudioFirebaseSyncResult&{content_ref:ContentRef};

/** Optional, source-independent metadata; never manufacture dates from publication time. */
export function publicationSourceMetadata(checkpoint:Record<string,unknown>,prior:Record<string,unknown>={}):Record<string,string>{
  const result:Record<string,string>={};
  const mappings=[["sourceChannelId","source_channel_id",128],["sourceChannelName","source_channel_name",256]] as const;
  for(const [field,source,max] of mappings){
    const value=prior[field]??checkpoint[source];
    if(typeof value==="string"&&value.trim()&&value.length<=max)result[field]=value;
  }
  if(result.sourceChannelId==="UC16niRr50-MSBwiO3YDb3RA"&&!result.sourceChannelName)result.sourceChannelName="BBC News";
  const raw=prior.publishedAt??checkpoint.published_at;
  if(typeof raw==="string"&&Number.isFinite(Date.parse(raw))){
    result.publishedAt=typeof prior.publishedAt==="string"?prior.publishedAt:new Date(raw).toISOString();
    const precision=prior.publishedAtPrecision??checkpoint.published_at_precision;
    result.publishedAtPrecision=precision==="exact"?"exact":"estimated";
  }
  return result;
}

type AudioPaths={media_path:string;subtitle_path:string;learning_content_path:string};
type AudioPublicationIdentity={materialId:string;sourceKey:string;legacyVideoId?:string;ref?:ContentRef};

async function inspectAudioPublication(job:AudioPublicationFields,supplied:AudioPaths,root:string,checkpoint:Record<string,unknown>,legacyVideoId?:string){
  const media=checkedFile(supplied.media_path,MAX_MEDIA,root),srt=checkedFile(supplied.subtitle_path,MAX_SMALL,root),learning=checkedFile(supplied.learning_content_path,MAX_SMALL,root);
  if(legacyVideoId!==undefined)for(const file of [media,srt,learning])if(!basename(file.path).includes(`[${legacyVideoId}]`))throw Error("BBC_FIREBASE_VIDEO_ID_MISMATCH");
  const extension=extname(media.path).toLowerCase();
  const mediaType=extension===".m4a"||extension===".mp4"?"audio/mp4":extension===".mp3"?"audio/mpeg":"";
  if(!mediaType)throw Error("BBC_FIREBASE_MEDIA_TYPE_UNSUPPORTED");
  const nonEnglish=Array.isArray(checkpoint.non_english_cue_indexes)?checkpoint.non_english_cue_indexes.filter(Number.isSafeInteger) as number[]:[];
  const input={media_path:media.path,subtitle_path:srt.path,learning_content_path:learning.path,library_root:root,media_hash:job.media_hash,subtitle_hash:job.subtitle_hash,learning_content_hash:job.learning_content_hash,non_english_cues:nonEnglish};
  const verified=legacyVideoId===undefined?await validateAudioLearningArtifacts(input):await validateBbcArtifacts({...input,video_id:legacyVideoId});
  if(!verified.ok||verified.stale)throw Error("BBC_FIREBASE_LOCAL_QUALITY_GATE_FAILED");
  if(!job.media_hash||!job.subtitle_hash||!job.learning_content_hash||job.media_hash!==verified.hashes.media||job.subtitle_hash!==verified.hashes.subtitle||job.learning_content_hash!==verified.hashes.learning_content)throw Error("BBC_FIREBASE_REVIEWED_HASHES_REQUIRED");
  const mediaHash=job.media_hash,subtitleHash=job.subtitle_hash,reviewedLearningHash=job.learning_content_hash;
  const canonicalLearning=canonicalLearningPublication(readFileSync(learning.path),reviewedLearningHash);
  return {media,srt,learning,mediaType,nonEnglish,verified,mediaHash,subtitleHash,reviewedLearningHash,canonicalLearning,learningHash:canonicalLearning.sha256,mediaBytes:media.size,subtitleBytes:srt.size,learningBytes:canonicalLearning.bytes.length};
}
function inspectedCandidate(job:AudioPublicationFields,ref:ContentRef,i:Awaited<ReturnType<typeof inspectAudioPublication>>){
  return prepareContentCandidate({ref,title:job.title,subtitle:readFileSync(i.srt.path),subtitleSha256:i.subtitleHash,artifacts:[
    {slot:"audio",kind:"audio",sha256:i.mediaHash,byteLength:i.mediaBytes,mediaType:i.mediaType,schemaVersion:1},
    {slot:"learning",kind:"learning",sha256:i.learningHash,byteLength:i.learningBytes,mediaType:"application/json",schemaVersion:1}
  ],nonEnglish:i.nonEnglish});
}
function checkedContentIdentity(job:ContentPublicationJob,checkpoint:Record<string,unknown>){
  const identity=contentIdentity(job.content_identity);
  if(contentIdentity(checkpoint.content_identity).jobKey!==identity.jobKey)throw Error("CONTENT_PUBLICATION_IDENTITY_MISMATCH");
  return identity;
}

/** Source-neutral structural candidate only: no network or credential provider. */
export async function prepareAudioContentCandidate(job:ContentPublicationJob,root:string){
  const checkpoint=JSON.parse(job.checkpoint_json) as Record<string,unknown>;
  const {ref,jobKey}=checkedContentIdentity(job,checkpoint);
  if(!job.media_path||!job.subtitle_path||!job.learning_content_path)throw Error("BBC_ARTIFACT_PATHS_INCOMPLETE");
  const inspected=await inspectAudioPublication(job,{media_path:job.media_path,subtitle_path:job.subtitle_path,learning_content_path:job.learning_content_path},root,checkpoint);
  return {...inspectedCandidate(job,ref,inspected),ref,jobKey,hashes:inspected.verified.hashes,durationMs:inspected.verified.media.duration_ms,cueCount:inspected.verified.subtitles.cue_count,publicationAuthorized:false as const};
}

/** Existing YouTube identity and file checks remain unchanged. */
export async function publishBbcArtifacts(job:BbcPublicationJob,context:BbcPublicationContext):Promise<BbcFirebaseSyncResult>{
  const result=await publishAudioArtifactsCore(job,context,{materialId:"bbc_"+job.video_id,sourceKey:job.video_id,legacyVideoId:job.video_id});
  return {video_id:job.video_id,...result};
}
/** Original-material publication: same quality/catalog core, orig_ identity,
 * no YouTube video identity or filename requirement. */
export async function publishOriginalArtifacts(job:OriginalPublicationJob,context:OriginalPublicationContext):Promise<AudioFirebaseSyncResult>{
  if(!/^orig_[a-f0-9]{16}$/.test(job.material_id))throw Error("ORIGINAL_MATERIAL_ID_INVALID");
  const checkpoint=JSON.parse(job.checkpoint_json) as Record<string,unknown>;
  const original=checkpoint.original&&typeof checkpoint.original==="object"?checkpoint.original as Record<string,unknown>:{};
  if(checkpoint.source_type!=="original"||original.material_id!==job.material_id)throw Error("ORIGINAL_PUBLICATION_IDENTITY_MISMATCH");
  return publishAudioArtifactsCore(job,context,{materialId:job.material_id,sourceKey:job.source_key});
}
/** Private source-neutral core; not registered with the production dispatcher.
 * Coordinator admission and trusted native receipt are separate release gates. */
export async function publishContentArtifacts(job:ContentPublicationJob,context:ContentPublicationContext):Promise<ContentFirebaseSyncResult>{
  const checkpoint=JSON.parse(job.checkpoint_json) as Record<string,unknown>;
  const {ref,jobKey}=checkedContentIdentity(job,checkpoint);
  const scope=targetCatalogScope(context.target);
  const validPlatformRef=scope==="platform"&&((ref.scope==="platform"&&ref.ownerId===null)||(ref.scope==="private"&&ref.ownerId===context.target.uid));
  const validPrivateRef=scope==="private"&&ref.scope==="private"&&ref.ownerId===context.target.uid;
  if(!validPlatformRef&&!validPrivateRef)throw Error("CONTENT_PUBLICATION_SCOPE_FORBIDDEN");
  const gate=checkpoint.quality_gate as Record<string,unknown>|undefined;
  if(gate?.native_validation!==true||typeof checkpoint.content_publication_manifest_sha256!=="string"||!HASH.test(checkpoint.content_publication_manifest_sha256))throw Error("CONTENT_PUBLICATION_REVIEW_REQUIRED");
  if(context.target.project===FIREBASE_PROJECT&&(context.catalogProtocol!==3||!context.requireCategory||!context.requireReadOnlyAtomicCategorySnapshot))throw Error("CONTENT_PUBLICATION_PRODUCTION_POLICY_REQUIRED");
  const result=await publishAudioArtifactsCore(job,context,{materialId:ref.materialId,sourceKey:jobKey,ref});
  return {content_ref:ref,...result};
}

async function publishAudioArtifactsCore<J extends AudioPublicationFields>(job:J,context:AudioPublicationContext<J>,identity:AudioPublicationIdentity):Promise<AudioFirebaseSyncResult>{
  if(job.quality_review_status!=="PASSED")throw Error("BBC_FIREBASE_QUALITY_REVIEW_REQUIRED");
  if(job.title.trim().length>80)throw Error("BBC_FIREBASE_TITLE_TOO_LONG_FOR_ELP_LIBRARY_INDEX");
  const checkpoint=JSON.parse(job.checkpoint_json) as Record<string,unknown>;
  const gate=checkpoint.quality_gate as Record<string,unknown>|undefined;
  if(!gate||gate.subtitle_reviewed!==true||gate.learning_reviewed!==true||gate.content_validation!==true)throw Error("BBC_FIREBASE_QUALITY_GATE_REQUIRED");
  if(!job.media_path||!job.subtitle_path||!job.learning_content_path)throw Error("BBC_FIREBASE_ARTIFACT_PATHS_INCOMPLETE");
  const inspected=await inspectAudioPublication(job,await context.artifactProvider.resolve(job),context.artifactProvider.root,checkpoint,identity.legacyVideoId);
  const {media,srt,learning,mediaType,mediaHash,subtitleHash,reviewedLearningHash,canonicalLearning,learningHash,mediaBytes,subtitleBytes,learningBytes}=inspected;
  const cfg=context.target,{scope:catalogScope,owner:uid,root,storagePrefix}=resolveScope(cfg),materialId=identity.materialId,assetId=materialId+"_"+mediaHash.slice(0,20);
  if(identity.ref){
    const candidate=inspectedCandidate(job,identity.ref,inspected);
    if(candidate.manifestSha256!==checkpoint.content_publication_manifest_sha256)throw Error("CONTENT_PUBLICATION_MANIFEST_MISMATCH");
  }
  if(context.contentCandidate){
    const ref=context.contentCandidate.ref;
    if(ref.scope!=="private"||ref.ownerId!==cfg.uid||ref.materialId!==materialId||identity.ref&&ref.releaseId!==identity.ref.releaseId)throw Error("CONTENT_SHADOW_SCOPE_MISMATCH");
    await context.contentCandidate.accept(inspectedCandidate(job,ref,inspected));
  }
  const client=new FirebaseOwnerClient(cfg,await context.credentialProvider());
  let readBudgetResult:"success"|"failure"="failure";
  try{
  const useV3=context.catalogProtocol===3;
  if(useV3)await requireCatalogV3(client,cfg);
  let scheduled:Record<string,string>={};
  if(context.scheduledPublication!==undefined){
    if(identity.legacyVideoId===undefined||!useV3||!context.projectSharedContent||context.scheduledPublication!==context.publisherIdentity.publication_id)
      throw Error("P422_SCHEDULED_PROJECTION_REFUSED");
    const {openScheduledPublication}=await import("../publisher/scheduled-publication.js");
    const view=await openScheduledPublication(client,cfg).reconcile(context.scheduledPublication);
    if(view.status!=="VALID"||view.pointer.material!==materialId||
      view.pointer.generation!==context.publisherIdentity.generation||view.pointer.media!==mediaHash||
      view.pointer.subtitle!==subtitleHash||view.pointer.learning!==learningHash)
      throw Error("P422_SCHEDULED_PROJECTION_REFUSED");
    scheduled={scheduledDecisionId:view.pointer.decisionId,scheduledBinding:view.pointer.binding};
  }
  const identityRef = [...root, "materialIdentities", mediaHash];
  const identityDocument = {schemaVersion:1,ownerId:uid,sha256:mediaHash,materialId};
  const priorIdentity = await client.readDoc(identityRef);
  if(priorIdentity && Object.entries(identityDocument).some(([key,value])=>priorIdentity.fields[key]!==value))
    throw new Error("BBC_FIREBASE_MATERIAL_IDENTITY_CONFLICT");
  // Fail before any Storage upload if the existing ELP category cannot be resolved.
  // Re-resolve during readback to detect a concurrent folder change.
  const libraryChanges = [...root, "libraryChanges"];
  if(context.requireCategory&&!job.category?.trim())throw new Error("BBC_FIREBASE_CATEGORY_REQUIRED");
  const categorySnapshot=job.category?.trim()?await client.readCategorySnapshot(cfg):null;
  if(context.requireReadOnlyAtomicCategorySnapshot&&!categorySnapshot)throw Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_REQUIRED");
  const destination=categorySnapshot
    ?planBbcCategoryFolder(categorySnapshot.rows,uid,job.category,checkpoint.category_resolution)
    :await planCategory(client,libraryChanges,uid,job.category,checkpoint.category_resolution,context.credentialProvider);
  if(context.requireReadOnlyAtomicCategorySnapshot&&destination?.provision)throw Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_READ_ONLY");
  const folderId = destination?.id ?? null;
  const opId = randomUUID(), payloadHash = hash(Buffer.from([identity.sourceKey, mediaHash, subtitleHash, reviewedLearningHash].join("\n")));
  const materialRef = [...root, "materials", materialId];
  const markerPath = [...root, "publicationGenerations", materialId];
  const [priorMaterial, priorMarker] = await Promise.all([client.readDoc(materialRef), client.readDoc(markerPath)]);
  const generation=context.publisherIdentity.generation;
  let replaceExpiredScheduled=false;
  if(priorMarker?.fields.scheduledDecisionId!==undefined &&
    priorMarker.fields.scheduledDecisionId!==scheduled.scheduledDecisionId){
    if(!scheduled.scheduledDecisionId){
      const {openScheduledPublication}=await import("../publisher/scheduled-publication.js");
      replaceExpiredScheduled=await openScheduledPublication(client,cfg).expiredGeneration(priorMarker,materialId);
    }
    if(!replaceExpiredScheduled)throw Error("P422_PROJECTION_LANE_CONFLICT");
  }
  if(scheduled.scheduledDecisionId &&
    (priorMarker?.fields.scheduledBinding!==scheduled.scheduledBinding ||
      (priorMaterial && priorMaterial.fields.scheduledDecisionId!==scheduled.scheduledDecisionId)))
    throw Error("P422_PROJECTION_LANE_CONFLICT");
  if(priorMarker&&!replaceExpiredScheduled){
    const fields=priorMarker.fields;
    if(Number(fields.generation)>generation)throw new Error("BBC_FIREBASE_STALE_PUBLICATION_GENERATION");
    if(fields.generation===generation&&fields.publicationId!==context.publisherIdentity.publication_id)
      throw new Error("BBC_FIREBASE_PUBLICATION_GENERATION_CONFLICT");
    if(fields.generation===generation&&fields.scheduledPending!==true&&fields.payloadHash!==payloadHash)
      throw new Error("BBC_FIREBASE_PUBLICATION_PAYLOAD_CONFLICT");
  }
  const marker={ownerId:uid,materialId,generation,publicationId:context.publisherIdentity.publication_id,
    publisherService:context.publisherIdentity.service,payloadHash,...scheduled};
  // Manual and Scheduled share the generation record. Reserve it before any
  // Storage write so the losing lane cannot leave bytes at reader-facing keys.
  if(!priorMarker||Object.entries(marker).some(([key,value])=>priorMarker.fields[key]!==value))
    await client.commitDocuments([{path:markerPath,fields:marker,previous:priorMarker}]);
  const reservedMarker=await client.readDoc(markerPath);
  if(!reservedMarker||Object.entries(marker).some(([key,value])=>reservedMarker.fields[key]!==value))
    throw Error("BBC_FIREBASE_PUBLICATION_RESERVATION_LOST");
  const uploaded: string[] = [], skipped: string[] = [];
  const mediaPath = `${storagePrefix}/assets/${assetId}/${mediaHash}`;
  const mediaMeta = { ownerId: uid, assetId, sha256: mediaHash, opId, payloadHash, ...scheduled };
  (await client.ensureObject(mediaPath, media.path, mediaType, mediaHash, mediaBytes, mediaMeta) === "uploaded" ? uploaded : skipped).push("media");
  const subtitlePath = `${storagePrefix}/subtitles/${materialId}/${subtitleHash}`;
  const subtitleMeta = { ownerId: uid, sha256: subtitleHash, ...scheduled };
  (await client.ensureObject(subtitlePath, srt.path, "application/x-subrip", subtitleHash, subtitleBytes, subtitleMeta) === "uploaded" ? uploaded : skipped).push("subtitle");
  // ELP Immutable Publication V1 stores create-only bytes at the SHA-256 path.
  // The seven-field current Manifest remains ELP's sole authoritative pointer.
  const learningPath = `${storagePrefix}/learning/${materialId}/${learningHash}`;
  const learningMeta = { ownerId: uid, sha256: learningHash, ...scheduled };
  (await client.ensureObject(learningPath, canonicalLearning.bytes, "application/json", learningMeta.sha256, learningBytes, learningMeta) === "uploaded" ? uploaded : skipped).push("learning_content");
  await context.hooks?.afterStorageUploaded?.();

  const writes:Array<{path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null}> = [];
  const stage = async(path:readonly string[], fields:Record<string,unknown>, conflictCode:string) => {
    const prior=await client.readDoc(path);
    if(prior&&Object.entries(fields).some(([key,value])=>!(["opId","payloadHash"].includes(key))&&prior.fields[key]!==value))throw new Error(conflictCode);
    if(!prior||Object.entries(fields).some(([key,value])=>prior.fields[key]!==value))writes.push({path,fields,previous:prior});
  };
  const assetDocument = { schemaVersion: 1, ownerId: uid, assetId, sha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash, ...scheduled };
  const assetRef = [...root, "mediaAssets", assetId];
  await stage(assetRef,assetDocument,"BBC_FIREBASE_ASSET_INDEX_CONFLICT");
  const sourceMetadata = publicationSourceMetadata(checkpoint, priorMaterial?.fields);
  const materialDocument = { schemaVersion: 1, ownerId: uid, materialId, title: job.title, audioAssetId: assetId, assetSha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash, status: "cloudReady", ...sourceMetadata, ...scheduled };
  // Existing published metadata is authoritative; allow missing optional fields
  // to be filled under the same updateTime precondition as the material index.
  const sourceKeys = new Set(["publishedAt","publishedAtPrecision","sourceChannelId","sourceChannelName"]);
  if(priorMaterial&&Object.entries(materialDocument).some(([key,value])=>!["opId","payloadHash"].includes(key)&&!(sourceKeys.has(key)&&priorMaterial.fields[key]===undefined)&&priorMaterial.fields[key]!==value))throw new Error("BBC_FIREBASE_MATERIAL_INDEX_CONFLICT");
  if(!priorMaterial||Object.entries(materialDocument).some(([key,value])=>priorMaterial.fields[key]!==value))writes.push({path:materialRef,fields:materialDocument,previous:priorMaterial});
  // Include the unique identity in the same atomic commit as the material
  // and generation marker. Admin credentials bypass Rules, so the explicit
  // updateTime / exists:false precondition is mandatory even on retries.
  writes.push({path:identityRef,fields:identityDocument,previous:priorIdentity});

  if(destination?.provision){
    // Create-only folder rows participate in the same atomic commit as materialFolders.
    // A concurrent same-name creator conflicts on the deterministic ID; a retry reuses it.
    for(const [field,value] of [["folderName",destination.name],["folderParent",destination.rootId]] as const)
      writes.push({path:[...libraryChanges,field+"_"+destination.id],fields:{ownerId:uid,schemaVersion:1,field,entityId:destination.id,value,revision:1,opId:randomUUID()},previous:null});
  }
  await planLibraryChange(client,writes,libraryChanges,uid,"materialTitle",materialId,job.title);
  if (folderId) await planLibraryChange(client,writes,libraryChanges,uid,"materialFolders",materialId,JSON.stringify([folderId]));
  for (const languageTag of ["en", "zh-TW"]) {
    const language = languageTag.split("-")[0]!;
    const subtitleRef = [...materialRef, "subtitleTracks", language];
    const current = await client.readDoc(subtitleRef);
    const revision = typeof current?.fields.revision === "number" ? (current.fields.sha256 === subtitleHash ? current.fields.revision : current.fields.revision + 1) : 1;
    const manifest = { schemaVersion: 1, ownerId: uid, materialId, languageTag, sha256: subtitleHash, byteLength: subtitleBytes, revision, offsetMs: 0, storagePath: subtitlePath, cueProjection: "bilingual", ...scheduled };
    if (!current || Object.entries(manifest).some(([k, v]) => current.fields[k] !== v)) writes.push({path:subtitleRef,fields:manifest,previous:current});
  }
  const learningRef = [...materialRef, "learningDocuments", "current"];
  const documentId = canonicalLearning.documentId;
  const learningManifest = { schemaVersion: 1, ownerId: uid, materialId, documentId, sha256: learningHash, byteLength: learningBytes, storagePath: learningPath, ...scheduled };
  const currentLearning = await client.readDoc(learningRef);
  if (!currentLearning || Object.entries(learningManifest).some(([k, v]) => currentLearning.fields[k] !== v)) writes.push({path:learningRef,fields:learningManifest,previous:currentLearning});
  // The generation marker is part of the same atomic Firestore commit as every
  // ELP-visible pointer. Its updateTime precondition rejects a publisher whose
  // reservation was superseded while Storage uploads or validation were running.
  writes.push({path:markerPath,fields:marker,previous:reservedMarker});
  if(useV3){
    const plan=await publicationProjectionPlan(client,cfg,materialId,context.publisherIdentity,opId,payloadHash,writes);
    for(const row of plan)if(row.path.at(-2)==="publicationProjectionInbox")Object.assign(row.fields,scheduled);
    writes.push(...plan);
  }
  await context.hooks?.beforeFirestoreCommit?.();
  if(destination?.provision)invalidateCategoryReads(cfg,context.credentialProvider);
  try{
    if(categorySnapshot&&destination)await client.commitCategoryFenced(cfg,categorySnapshot,writes,destination);
    else await client.commitDocuments(writes);
  }
  finally{if(destination?.provision)invalidateCategoryReads(cfg,context.credentialProvider);}
  await context.hooks?.afterFirestoreCommit?.();

  const checks: Record<string, string> = {};
  for (const [label, path, digest, size, metadata] of [["media", mediaPath, mediaHash, mediaBytes, mediaMeta], ["subtitle", subtitlePath, subtitleHash, subtitleBytes, subtitleMeta], ["learning_content", learningPath, learningHash, learningBytes, learningMeta]] as const) {
    await client.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
    checks[label] = digest;
  }
  for (const [label, path, fields] of [["asset_index", assetRef, assetDocument], ["material_index", materialRef, materialDocument], ["material_identity", identityRef, identityDocument], ["subtitle_en", [...materialRef, "subtitleTracks", "en"], { sha256: subtitleHash }], ["subtitle_zh", [...materialRef, "subtitleTracks", "zh"], { sha256: subtitleHash }], ["learning_index", learningRef, learningManifest]] as const) {
    const current = await client.readDoc(path);
    if (!current || Object.entries(fields).some(([key, value]) => ["opId", "payloadHash"].includes(key) ? false : current.fields[key] !== value)) throw new Error(`BBC_FIREBASE_INDEX_READBACK_MISMATCH_${label}`);
    checks[label] = hash(Buffer.from(JSON.stringify(current.fields)));
  }
  for (const [field, id, expected] of [["materialTitle", materialId, job.title], ...(folderId ? [["materialFolders", materialId, JSON.stringify([folderId])] as [string, string, string]] : [])] as Array<[string, string, string]>) {
    const current = await client.readDoc([...libraryChanges, `${field}_${id}`]);
    if (!current || current.fields.ownerId !== uid || current.fields.field !== field || current.fields.entityId !== id || current.fields.value !== expected) throw new Error(`BBC_FIREBASE_INDEX_READBACK_MISMATCH_${field}`);
    checks[field] = hash(Buffer.from(JSON.stringify(current.fields)));
  }
  if (folderId) {
    // Activated snapshots are maintained atomically by every category writer.
    // Never downgrade an activated publication to an unfenced canonical query.
    const rows=categorySnapshot
      ?(await client.readCategorySnapshot(cfg))?.rows
      :await client.listCategoryDocs(libraryChanges);
    if(!rows)throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_MISSING");
    const current=rows.find(row=>row.id===`folderName_${folderId}`)?.document;
    const resolved = resolveBbcCategoryFolder(rows,uid,job.category);
    if (!current || current.fields.value !== destination?.name || resolved.id !== folderId || resolved.rootId !== destination?.rootId) throw new Error("BBC_FIREBASE_CATEGORY_READBACK_MISMATCH");
    checks.category = hash(Buffer.from(JSON.stringify(current.fields)));
  }
  const finalHashes = { media: await hashFile(media.path), subtitle: await hashFile(srt.path), learning_content: await hashFile(learning.path) };
  if (finalHashes.media !== mediaHash || finalHashes.subtitle !== subtitleHash || finalHashes.learning_content !== reviewedLearningHash) throw new Error("BBC_FIREBASE_LOCAL_ARTIFACT_CHANGED_AFTER_SYNC");
  // The production owner consumes the V2 Catalog, not merely canonical
  // manifests. Non-production fixtures can opt in without requiring triggers.
  const expected:CatalogExpected={materialId,title:job.title,assetId,mediaHash,mediaBytes,subtitleHash,subtitleBytes,
    learningHash,learningBytes,documentId,folderId,rootId:destination?.rootId??null,folderName:destination?.name??null};
  if(useV3){
    checks.catalog_projection=await waitForCatalogV3Projection(client,cfg,expected,context.publisherIdentity,opId,payloadHash);
  }else if(cfg.project===FIREBASE_PROJECT || context.requireCatalogProjection===true){
    checks.catalog_projection=await waitForCatalogProjection(client,cfg.uid,expected);
  }
  // Separate verified cloud-byte identity from the reviewed source artifact identity.
  checks.reviewed_learning_content = reviewedLearningHash;
  checks.learning_document_id = canonicalLearning.documentId;
  if(scheduled.scheduledDecisionId)await context.projectSharedContent!({target:{...cfg,material_id:materialId},readback:checks,
    scheduledDecisionId:scheduled.scheduledDecisionId});
  await context.hooks?.afterFirebaseReadback?.();
  readBudgetResult="success";
  return { owner_uid: uid, catalog_scope: catalogScope, material_id: materialId, uploaded, skipped, readback: checks, firebase_sync_status: "VERIFIED" };
  } finally {
    console.info(JSON.stringify({event:"bbc_firebase_read_budget",operation:"publication",...(identity.legacyVideoId!==undefined?{video_id:identity.legacyVideoId}:{material_id:materialId}),result:readBudgetResult,...client.readBudget()}));
  }
}

/** Backwards-compatible Mac entry point; it supplies legacy ADC, target and local library paths. */
export async function syncBbcJobToFirebase(job:BbcPublicationJob):Promise<BbcFirebaseSyncResult>{
  const cfg=config();
  const library=process.env.BBC_LIBRARY_DIRECTORY?.trim()||(process.platform==="darwin"?join(homedir(),"Library","Mobile Documents","com~apple~CloudDocs","英文學習"):"");
  if(!library)throw new Error("BBC_LIBRARY_DIRECTORY_REQUIRED");
  return publishBbcArtifacts(job,{target:cfg,publisherIdentity:{service:"legacy-mac-sync",publication_id:randomUUID(),generation:1},credentialProvider:adminAccessToken,artifactProvider:{root:resolve(library),resolve:async(input)=>({media_path:input.media_path!,subtitle_path:input.subtitle_path!,learning_content_path:input.learning_content_path!})}});
}

// The ELP libraryChanges contract is authoritative. Never create a second root.
type CategoryDoc={id:string;document:{fields:Record<string,unknown>}};
type CategoryFolder={id:string;name:string;rootId:string};
type CategoryPlan=CategoryFolder&{provision?:true};
type AtomicCategorySnapshot={doc:FirestoreDoc;revision:number;rows:CategoryDoc[]};
const atomicCategoryPath=(targetOrUid:CatalogTargetOrUid)=>[...resolveScope(targetOrUid).root,"syncV3","categoryTaxonomy"];
const ATOMIC_CATEGORY_MAX_BYTES=700*1024,ATOMIC_CATEGORY_MAX_RECORDS=3000;
function atomicCategoryRecord(uid:string,v:unknown):Record<string,unknown>{
  const c=record(v);
  if(!c||Object.keys(c).sort().join(",")!=="entityId,field,opId,ownerId,revision,schemaVersion,value"||
    c.ownerId!==uid||c.schemaVersion!==1||!["folderName","folderParent","folderDeleted"].includes(String(c.field))||
    !v3Id(c.entityId)||!v3Integer(c.revision,1)||typeof c.opId!=="string"||!/^[a-f0-9-]{36}$/.test(c.opId)||
    typeof c.value!=="string"||!(c.field==="folderName"?c.value.trim()&&[...c.value].length<=80:
      c.field==="folderParent"?(c.value===""||v3Id(c.value))&&c.value!==c.entityId:c.value==="1"))
    throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  return {ownerId:uid,schemaVersion:1,field:c.field,entityId:c.entityId,value:c.value,revision:c.revision,opId:c.opId};
}
const atomicCategoryKey=(c:Record<string,unknown>)=>String(c.field)+"_"+String(c.entityId);
export function atomicCategoryFields(uid:string,values:unknown[],revision:number){
  if(!v3Integer(revision,1)||values.length>ATOMIC_CATEGORY_MAX_RECORDS)throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  const rows=values.map(v=>atomicCategoryRecord(uid,v)).sort((a,b)=>atomicCategoryKey(a)<atomicCategoryKey(b)?-1:atomicCategoryKey(a)>atomicCategoryKey(b)?1:0);
  if(new Set(rows.map(atomicCategoryKey)).size!==rows.length)throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  const recordsJson=JSON.stringify(rows);
  if(Buffer.byteLength(recordsJson,"utf8")>ATOMIC_CATEGORY_MAX_BYTES)throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_TOO_LARGE");
  return {schemaVersion:1,ownerId:uid,status:"ACTIVE",revision,recordsJson};
}
export function decodeAtomicCategorySnapshot(uid:string,doc:FirestoreDoc):AtomicCategorySnapshot{
  const s=doc.fields;
  if(!doc.updateTime||s.schemaVersion!==1||s.ownerId!==uid||s.status!=="ACTIVE"||
    !v3Integer(s.revision,1)||typeof s.recordsJson!=="string"||Buffer.byteLength(s.recordsJson,"utf8")>ATOMIC_CATEGORY_MAX_BYTES)
    throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  let values:unknown;try{values=JSON.parse(s.recordsJson);}catch{throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");}
  if(!Array.isArray(values))throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  const canonical=atomicCategoryFields(uid,values,s.revision);
  if(canonical.recordsJson!==s.recordsJson)throw new Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_INVALID");
  return {doc,revision:s.revision,rows:values.map(v=>({id:atomicCategoryKey(v),document:{fields:v}}))};
}
function nextAtomicCategoryFields(uid:string,current:AtomicCategorySnapshot,changes:Record<string,unknown>[]){
  const rows=new Map(current.rows.map(row=>[row.id,row.document.fields]));
  for(const change of changes){
    const v=atomicCategoryRecord(uid,change),key=atomicCategoryKey(v);
    if(rows.has(key))throw new Error("BBC_FIREBASE_CATEGORY_ID_CONFLICT");
    rows.set(key,v);
  }
  return atomicCategoryFields(uid,[...rows.values()],current.revision+1);
}
const CATEGORY_ALIASES:Record<string,string>={"健康與醫療":"健康與生活","商業與經濟":"經濟與金融","國際新聞":"國際局勢與戰爭"};
function categoryKey(name:string){return name.normalize("NFKC").trim().replace(/\s+/gu," ").toLocaleLowerCase("en-US");}
function categoryName(raw:string|null){
  const value=raw?.normalize("NFKC").trim()??"";
  if(!value||value.length>80||/[\u0000-\u001f\u007f/\\]/u.test(value)||categoryKey(value)==="英文學習"||categoryKey(value)==="."||categoryKey(value)==="..")throw new Error("BBC_FIREBASE_CATEGORY_INVALID");
  return Object.hasOwn(CATEGORY_ALIASES,value)?CATEGORY_ALIASES[value]!:value.normalize("NFKC").trim().replace(/\s+/gu," ");
}
function categoryTree(docs:CategoryDoc[],uid:string){
  const changes=new Map(docs.filter(({document})=>document.fields.ownerId===uid).map(({id,document})=>[id,document.fields]));
  const active=[...changes.values()].filter(x=>x.field==="folderName"&&typeof x.entityId==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x.entityId)&&typeof x.value==="string"&&changes.get("folderDeleted_"+x.entityId)?.value!=="1");
  const parent=(id:string)=>changes.get("folderParent_"+id)?.value||"";
  const roots=active.filter(x=>x.value==="英文學習"&&!parent(String(x.entityId)));
  if(roots.length!==1)throw new Error("BBC_FIREBASE_LIBRARY_ROOT_INVALID");
  const rootId=String(roots[0]!.entityId);
  const folders=active.filter(x=>parent(String(x.entityId))===rootId).map(x=>({id:String(x.entityId),name:String(x.value),rootId})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const taxonomy_hash=hash(Buffer.from(JSON.stringify({rootId,folders})));
  return {rootId,folders,taxonomy_hash,changes};
}
export function bbcCategoryTaxonomy(docs:CategoryDoc[],uid:string){
  const {folders,taxonomy_hash}=categoryTree(docs,uid);
  // Only category names and a snapshot fingerprint leave the publisher boundary.
  return {root:"英文學習",categories:folders.map(x=>x.name).sort(),taxonomy_hash,aliases:CATEGORY_ALIASES};
}
// Read only folder fields from the existing V3 catalog partitions. The snapshot
// is an advisory taxonomy, never evidence of a canonical write or a CAS token.
// The before/after state fence prevents combining different catalog revisions.
export async function readV3CategoryTaxonomy(client:Pick<FirebaseOwnerClient,"readDoc">,targetOrUid:CatalogTargetOrUid){
  const {owner,root}=resolveScope(targetOrUid);
  const before=await requireCatalogV3(client,targetOrUid);
  const masks=["protocolVersion","domain","generation","partitionCount","index",
    "snapshot.schemaVersion","snapshot.epoch","snapshot.revision","snapshot.highWater","snapshot.folders","snapshot.tombstones"];
  const parts=await Promise.all(Array.from({length:before.count},(_,index)=>
    client.readDoc([...root,"syncV3","catalogState","snapshots","g"+before.generation+"-p"+String(index).padStart(2,"0")],masks)));
  const active=new Set<string>(),deleted=new Set<string>(),rows:CategoryDoc[]=[];
  const invalid=()=>new Error("BBC_FIREBASE_V3_CATEGORY_SNAPSHOT_INVALID");
  for(const [index,doc] of parts.entries()){
    const part=doc?.fields,snap=record(part?.snapshot);
    if(!part||part.protocolVersion!==3||part.domain!=="catalog"||part.generation!==before.generation||
      part.partitionCount!==before.count||part.index!==index||!snap||snap.schemaVersion!==1||snap.epoch!==before.generation||
      !v3Integer(snap.highWater)||snap.revision!==snap.highWater||snap.highWater>before.revision||
      !Array.isArray(snap.folders)||!Array.isArray(snap.tombstones))throw invalid();
    for(const raw of snap.folders){
      const folder=record(raw);
      if(!folder||!v3Id(folder.id)||typeof folder.name!=="string"||!folder.name.trim()||
        !(folder.parentId===null||v3Id(folder.parentId))||active.has(folder.id)||
        v3Partition("folders",folder.id,before.count)!==index)throw invalid();
      active.add(folder.id);
      rows.push({id:"folderName_"+folder.id,document:{fields:{ownerId:owner,field:"folderName",entityId:folder.id,value:folder.name}}});
      if(folder.parentId!==null)rows.push({id:"folderParent_"+folder.id,document:{fields:{ownerId:owner,field:"folderParent",entityId:folder.id,value:folder.parentId}}});
    }
    for(const raw of snap.tombstones){
      const tomb=record(raw);
      if(!tomb||typeof tomb.scope!=="string")throw invalid();
      if(tomb.scope!=="folders")continue;
      if(!v3Id(tomb.id)||!v3Integer(tomb.revision)||tomb.revision>snap.highWater||
        deleted.has(tomb.id)||v3Partition("folders",tomb.id,before.count)!==index)throw invalid();
      deleted.add(tomb.id);
    }
  }
  if([...active].some(id=>deleted.has(id)))throw invalid();
  const after=await requireCatalogV3(client,targetOrUid);
  if(after.generation!==before.generation||after.revision!==before.revision||after.count!==before.count)
    throw new Error("BBC_FIREBASE_V3_CATEGORY_SNAPSHOT_CHANGED");
  return bbcCategoryTaxonomy(rows,owner);
}
type CategoryCredentialProvider=()=>Promise<string>|string;
type CategoryReadEntry<T>={promise:Promise<T>;pending:boolean;expiresAt:number};
// Bounded process-local cache. ttlMs=0 coalesces only overlapping requests;
// authoritative publication planning never reuses a completed query.
export class CategoryReadCoalescer<T>{
  private readonly entries=new Map<string,CategoryReadEntry<T>>();
  constructor(private readonly now:()=>number=Date.now){}
  invalidate(key:string){this.entries.delete(key);}
  async read(key:string,load:()=>Promise<T>,ttlMs=0):Promise<{value:T;reused:boolean}>{
    const existing=this.entries.get(key);
    if(existing&&(existing.pending||existing.expiresAt>this.now()))return {value:await existing.promise,reused:true};
    this.entries.delete(key);
    if(this.entries.size>=32)this.entries.delete(this.entries.keys().next().value!);
    const entry:CategoryReadEntry<T>={promise:Promise.resolve().then(load),pending:true,expiresAt:0};
    this.entries.set(key,entry);
    try{
      const value=await entry.promise;
      entry.pending=false;entry.expiresAt=this.now()+ttlMs;
      if(ttlMs===0&&this.entries.get(key)===entry)this.entries.delete(key);
      return {value,reused:false};
    }catch(error){
      if(this.entries.get(key)===entry)this.entries.delete(key);
      throw error;
    }
  }
}
const advisoryCategoryReads=new WeakMap<CategoryCredentialProvider,CategoryReadCoalescer<ReturnType<typeof bbcCategoryTaxonomy>>>();
const planningCategoryReads=new WeakMap<CategoryCredentialProvider,CategoryReadCoalescer<CategoryDoc[]>>();
const CATEGORY_ADVISORY_TTL_MS=60_000;
function categoryReadKey(target:BbcFirebaseTarget){return JSON.stringify([target.project,target.uid,targetCatalogScope(target),target.firestoreBase??"https://firestore.googleapis.com/"]);}
function categoryCoalescer<T>(scopes:WeakMap<CategoryCredentialProvider,CategoryReadCoalescer<T>>,provider:CategoryCredentialProvider){
  let cache=scopes.get(provider);
  if(!cache){cache=new CategoryReadCoalescer<T>();scopes.set(provider,cache);}
  return cache;
}
function invalidateCategoryReads(target:BbcFirebaseTarget,provider:CategoryCredentialProvider){
  const key=categoryReadKey(target);
  advisoryCategoryReads.get(provider)?.invalidate(key+":2");
  advisoryCategoryReads.get(provider)?.invalidate(key+":3");
  advisoryCategoryReads.get(provider)?.invalidate(key+":2:atomic");
  advisoryCategoryReads.get(provider)?.invalidate(key+":3:atomic");
  planningCategoryReads.get(provider)?.invalidate(key);
}
export async function listBbcCategoryTaxonomy(target:BbcFirebaseTarget,credentialProvider:CategoryCredentialProvider,catalogProtocol:2|3=2,requireAtomicSnapshot=false){
  // Advisory only: semantic creation decisions are revalidated against fresh
  // canonical rows in planCategory, including taxonomy_hash and ID conflicts.
  const {owner,root}=resolveScope(target);
  const {value,reused}=await categoryCoalescer(advisoryCategoryReads,credentialProvider).read(categoryReadKey(target)+":"+catalogProtocol+(requireAtomicSnapshot?":atomic":""),async()=>{
    const client=new FirebaseOwnerClient(target,await credentialProvider());
    let source="canonical",fallbackReason:string|undefined;
    try{
      const atomic=await client.readCategorySnapshot(target);
      if(atomic){source="atomic_category_snapshot";return bbcCategoryTaxonomy(atomic.rows,owner);}
      if(requireAtomicSnapshot)throw Error("BBC_FIREBASE_CATEGORY_SNAPSHOT_REQUIRED");
      if(catalogProtocol===3){
        try{
          const taxonomy=await readV3CategoryTaxonomy(client,target);
          source="v3_catalog_snapshot";
          return taxonomy;
        }catch(error){
          const reason=error instanceof Error?error.message:"";
          // An invalid/not-ready projection can use the canonical source. Do
          // not hide authentication, permission or transport failures.
          if(!["BBC_FIREBASE_V3_NOT_ACTIVE","BBC_FIREBASE_V3_CATALOG_NOT_READY",
            "BBC_FIREBASE_V3_CATEGORY_SNAPSHOT_INVALID","BBC_FIREBASE_V3_CATEGORY_SNAPSHOT_CHANGED",
            "BBC_FIREBASE_LIBRARY_ROOT_INVALID"].includes(reason))throw error;
          fallbackReason=reason;
        }
      }
      return bbcCategoryTaxonomy(await client.listCategoryDocs([...root,"libraryChanges"]),owner);
    }finally{console.info(JSON.stringify({event:"bbc_firebase_read_budget",operation:"category_taxonomy",source,...(fallbackReason?{fallback_reason:fallbackReason}:{}),...client.readBudget()}));}
  },CATEGORY_ADVISORY_TTL_MS);
  if(reused)console.info(JSON.stringify({event:"bbc_firebase_read_budget",operation:"category_taxonomy",category_query_reused:1,category_query_attempts:0,category_documents_returned:0}));
  return structuredClone(value);
}
function exactCategory(folders:CategoryFolder[],name:string){
  const exact=folders.filter(x=>categoryKey(x.name)===categoryKey(name));
  if(exact.length>1)throw new Error("BBC_FIREBASE_CATEGORY_TARGET_INVALID");
  return exact[0];
}
export function resolveBbcCategoryFolder(docs:CategoryDoc[],uid:string,rawCategory:string|null):CategoryFolder{
  const {folders}=categoryTree(docs,uid);
  const name=categoryName(rawCategory);
  const result=exactCategory(folders,name)??exactCategory(folders,"BBC News 待分類");
  if(!result)throw new Error("BBC_FIREBASE_CATEGORY_TARGET_INVALID");
  return result;
}
export function planBbcCategoryFolder(docs:CategoryDoc[],uid:string,rawCategory:string|null,decision:unknown):CategoryPlan{
  const tree=categoryTree(docs,uid),name=categoryName(rawCategory);
  const existing=exactCategory(tree.folders,name);
  if(existing)return existing;
  const intent=decision&&typeof decision==="object"&&!Array.isArray(decision)?decision as Record<string,unknown>:{};
  if(intent.mode!=="create")return resolveBbcCategoryFolder(docs,uid,rawCategory);
  if(intent.category!==rawCategory||typeof intent.reason!=="string"||intent.reason.trim().length<12||intent.reason.length>1000||categoryKey(name)==="bbc news 待分類")throw new Error("BBC_FIREBASE_CATEGORY_DECISION_INVALID");
  // If another publisher has created this exact category, the existing check above wins.
  // Any other taxonomy change requires a fresh semantic decision, not blind provisioning.
  if(intent.taxonomy_hash!==tree.taxonomy_hash)throw new Error("BBC_FIREBASE_CATEGORY_TAXONOMY_STALE");
  const id="bbc_cat_"+hash(Buffer.from(JSON.stringify([tree.rootId,categoryKey(name)])));
  if(["folderName","folderParent","folderDeleted"].some(field=>tree.changes.has(field+"_"+id)))throw new Error("BBC_FIREBASE_CATEGORY_ID_CONFLICT");
  return {id,name,rootId:tree.rootId,provision:true};
}
async function planCategory(client:FirebaseOwnerClient,collection:string[],uid:string,rawCategory:string|null,decision:unknown,provider:CategoryCredentialProvider){
  // Keep category-less legacy publications compatible; classified jobs use a real folder.
  if(!rawCategory?.trim())return null;
  const {value,reused}=await categoryCoalescer(planningCategoryReads,provider).read(categoryReadKey(client.cfg),()=>client.listCategoryDocs(collection));
  if(reused)client.noteCategoryReuse();
  return planBbcCategoryFolder(value,uid,rawCategory,decision);
}

async function planLibraryChange(client: FirebaseOwnerClient, writes:Array<{path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null}>, collection: string[], uid: string, field: string, id: string, value: string): Promise<void> {
  const path = [...collection, `${field}_${id}`];
  const current = await client.readDoc(path);
  if (current?.fields.ownerId !== undefined && (current.fields.ownerId !== uid || current.fields.field !== field || current.fields.entityId !== id)) throw new Error("BBC_FIREBASE_LIBRARY_INDEX_CONFLICT");
  if (current?.fields.value === value) return;
  const priorRevision = typeof current?.fields.revision === "number" ? current.fields.revision : 0;
  const next = { ownerId: uid, schemaVersion: 1, field, entityId: id, value, revision: priorRevision + 1, opId: randomUUID() };
  writes.push({path,fields:next,previous:current});
}
