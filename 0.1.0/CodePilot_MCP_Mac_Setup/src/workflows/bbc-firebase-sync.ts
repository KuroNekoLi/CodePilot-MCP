import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { validateBbcArtifacts } from "./bbc-quality.js";
import { getDataDirectory } from "../storage.js";

const FIREBASE_PROJECT = "english-learning-player-auth";
const FIREBASE_BUCKET = "english-learning-player-auth.firebasestorage.app";
import { BBC_PUBLICATION_MAX_MEDIA as MAX_MEDIA, BBC_PUBLICATION_MAX_SMALL as MAX_SMALL } from "./bbc-publication-limits.js";
const HASH = /^[a-f0-9]{64}$/;

export type BbcFirebaseTarget = { project: string; bucket: string; uid: string; firestoreBase?:string; storageBase?:string; storageApiBase?:string; storageUploadBase?:string };
type Config = BbcFirebaseTarget;
type FirestoreDoc = { fields: Record<string, unknown>; updateTime?: string };
export type BbcPublicationJob = {
  video_id:string;title:string;category:string|null;media_path:string|null;subtitle_path:string|null;learning_content_path:string|null;
  media_hash:string|null;subtitle_hash:string|null;learning_content_hash:string|null;quality_review_status:string|null;checkpoint_json:string;
};
export type BbcPublicationContext = {
  target:BbcFirebaseTarget;
  requireCategory?:boolean;
  requireCatalogProjection?:boolean;
  catalogProtocol?:2|3;
  publisherIdentity:{service:string;publication_id:string;generation:number};
  credentialProvider:()=>Promise<string>|string;
  artifactProvider:{root:string;resolve:(job:BbcPublicationJob)=>Promise<{media_path:string;subtitle_path:string;learning_content_path:string}>};
  hooks?:{afterStorageUploaded?:()=>Promise<void>|void;beforeFirestoreCommit?:()=>Promise<void>|void;afterFirestoreCommit?:()=>Promise<void>|void;afterFirebaseReadback?:()=>Promise<void>|void};
};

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

export class FirebaseOwnerClient {
  constructor(readonly cfg: Config, private readonly credentialProvider: string) {}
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
    const response = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${this.credentialProvider}` } });
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    return response;
  }
  async readDoc(path: readonly string[], fieldMask?:readonly string[]): Promise<FirestoreDoc | null> {
    const url = this.firestore(path);
    for(const field of fieldMask ?? []) url.searchParams.append("mask.fieldPaths",field);
    const response = await fetch(url, { headers: { authorization: `Bearer ${this.credentialProvider}` } });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    const value = await response.json() as { fields?: Record<string, Record<string, any>>; updateTime?: string };
    return { fields: decodeFields(value.fields ?? {}), ...(value.updateTime ? { updateTime: value.updateTime } : {}) };
  }
  async listDocs(collectionPath: readonly string[]): Promise<Array<{ id: string; document: FirestoreDoc }>> {
    const result: Array<{ id: string; document: FirestoreDoc }> = [];
    let pageToken: string | undefined;
    do {
      const response = await this.request(this.firestore(collectionPath, { pageSize: "500", ...(pageToken ? { pageToken } : {}) }));
      const value = await response.json() as { documents?: Array<{ name: string; fields?: Record<string, Record<string, any>>; updateTime?: string }>; nextPageToken?: string };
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
    if (collectionPath.length !== 3 || collectionPath[0] !== "users" ||
        collectionPath[1] !== this.cfg.uid || collectionPath[2] !== "libraryChanges") {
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
    const response = await this.request(url, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const rows = await response.json() as Array<{ document?: { name: string; fields?: Record<string, Record<string, any>>; updateTime?: string } }>;
    if (!Array.isArray(rows)) throw new Error("BBC_FIREBASE_CATEGORY_QUERY_INVALID");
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
          decoded.ownerId !== this.cfg.uid) throw new Error("BBC_FIREBASE_CATEGORY_QUERY_INVALID");
      result.push({ id: name.slice(prefix.length), document: { fields: decoded, ...(updateTime ? { updateTime } : {}) } });
      if (result.length > 10_000) throw new Error("BBC_FIREBASE_INDEX_SCAN_LIMIT");
    }
    return result;
  }
  async commitDocuments(writes:Array<{path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null}>):Promise<void> {
    const url=new URL(`${this.cfg.firestoreBase??"https://firestore.googleapis.com"}/v1/projects/${this.cfg.project}/databases/(default)/documents:commit`);
    const body={writes:writes.map(({path,fields,previous})=>({update:{name:`projects/${this.cfg.project}/databases/(default)/documents/${path.map(encodeURIComponent).join("/")}`,fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,encodeValue(v)]))},currentDocument:previous?.updateTime?{updateTime:previous.updateTime}:{exists:false}}))};
    await this.request(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  }
  async storageMetadata(path: string): Promise<Record<string, any> | null> {
    const response = await fetch(this.storage(path), { headers: { authorization: `Bearer ${this.credentialProvider}` } });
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

type CatalogExpected = {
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
export async function requireCatalogV3(client:Pick<FirebaseOwnerClient,"readDoc">,uid:string){
  const [manifest,state]=await Promise.all([
    client.readDoc(["users",uid,"syncV3","manifest"]),
    client.readDoc(["users",uid,"syncV3","catalogState"]),
  ]);
  if(manifest?.fields.protocolVersion!==3||manifest.fields.status!=="ACTIVE")throw new Error("BBC_FIREBASE_V3_NOT_ACTIVE");
  return v3CatalogState(state?.fields);
}
export async function publicationProjectionPlan(client:Pick<FirebaseOwnerClient,"readDoc">,uid:string,
  materialId:string,identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string,writes:readonly PlannedWrite[]):Promise<PlannedWrite[]>{
  if(!v3Id(uid)||!v3Id(materialId)||!v3Id(inboxId)||!v3Id(identity.publication_id)||
    !v3Integer(identity.generation,1)||!HASH.test(payloadHash))throw new Error("BBC_FIREBASE_V3_PUBLICATION_IDENTITY_INVALID");
  const sourcePaths:string[]=[];
  for(const write of writes){
    const path=write.path;
    if(path[0]!=="users"||path[1]!==uid)throw new Error("BBC_FIREBASE_V3_SOURCE_SCOPE_INVALID");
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
    const path=["users",uid,"publicationProjectionRoutes",hash(Buffer.from(sourcePath))];
    const previous=await client.readDoc(path);
    if(previous&&!previous.updateTime)throw new Error("BBC_FIREBASE_V3_ROUTE_CAS_REQUIRED");
    return {path,previous,fields:{protocolVersion:3,ownerId:uid,inboxId,sourcePath}};
  }));
  return [...routes,{path:["users",uid,"publicationProjectionInbox",inboxId],previous:null,
    fields:{protocolVersion:3,ownerId:uid,inboxId,materialId,publicationId:identity.publication_id,
      publicationGeneration:identity.generation,payloadHash,sourcePaths,status:"PENDING",attempts:0,dueAtMs:0}}];
}
const v3Partition=(scope:string,id:string,count:number)=>createHash("sha256").update(scope+"\n"+id).digest().readUInt32BE(0)%count;
export async function catalogV3ProjectionEvidence(client:Pick<FirebaseOwnerClient,"readDoc">,uid:string,
  expected:CatalogExpected,identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string):Promise<string|null>{
  const inbox=await client.readDoc(["users",uid,"publicationProjectionInbox",inboxId]);
  const q=inbox?.fields;
  if(!q)return null;
  if(q.protocolVersion!==3||q.ownerId!==uid||q.inboxId!==inboxId||q.materialId!==expected.materialId||
    q.publicationId!==identity.publication_id||q.publicationGeneration!==identity.generation||q.payloadHash!==payloadHash)
    throw new Error("BBC_FIREBASE_V3_INBOX_IDENTITY_MISMATCH");
  if(q.status==="FAILED")throw new Error("BBC_FIREBASE_V3_INBOX_FAILED");
  if(q.status!=="COMPLETED")return null;
  const before=await requireCatalogV3(client,uid);
  if(q.projectionGeneration!==before.generation||!v3Integer(q.projectionSequence)||q.projectionSequence>before.revision)return null;
  const keys=[v3Partition("materials",expected.materialId,before.count)];
  if(expected.folderId)keys.push(v3Partition("folders",expected.folderId,before.count));
  if(expected.rootId)keys.push(v3Partition("folders",expected.rootId,before.count));
  const indexes=[...new Set(keys)],materials:unknown[]=[],folders:unknown[]=[],seen=new Set<string>(),tombstones=new Set<string>();
  const parts=await Promise.all(indexes.map(i=>client.readDoc(["users",uid,"syncV3","catalogState","snapshots","g"+before.generation+"-p"+String(i).padStart(2,"0")])));
  for(const [offset,doc] of parts.entries()){
    const part=doc?.fields,index=indexes[offset]!,snap=record(part?.snapshot);
    if(!part||part.protocolVersion!==3||part.domain!=="catalog"||part.generation!==before.generation||
      part.partitionCount!==before.count||part.index!==index||!snap||snap.schemaVersion!==1||snap.epoch!==before.generation||
      !v3Integer(snap.highWater)||snap.revision!==snap.highWater||snap.highWater>before.revision)return null;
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
  const after=await requireCatalogV3(client,uid);
  if(after.generation!==before.generation||after.revision!==before.revision||after.count!==before.count)return null;
  return catalogProjectionEvidence({epoch:before.generation,revision:before.revision,highWater:before.revision,materials,folders},
    {epoch:before.generation,catalogRevision:before.revision,catalogReady:true},expected);
}
async function waitForCatalogV3Projection(client:FirebaseOwnerClient,uid:string,expected:CatalogExpected,
  identity:BbcPublicationContext["publisherIdentity"],inboxId:string,payloadHash:string){
  for(const delay of [0,1000,2000,4000,8000,8000,8000,8000]){
    if(delay)await new Promise<void>(resolveWait=>setTimeout(resolveWait,delay));
    const proof=await catalogV3ProjectionEvidence(client,uid,expected,identity,inboxId,payloadHash);
    if(proof)return proof;
  }
  throw new Error("BBC_FIREBASE_V3_CATALOG_READBACK_REQUIRED");
}

export type BbcFirebaseSyncResult = { video_id: string; owner_uid: string; material_id: string; uploaded: string[]; skipped: string[]; readback: Record<string, string>; firebase_sync_status: "VERIFIED" };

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

/** Shared publication core. All targets, credentials and artifact paths are explicit. */
export async function publishBbcArtifacts(job: BbcPublicationJob, context:BbcPublicationContext): Promise<BbcFirebaseSyncResult> {
  if (job.quality_review_status !== "PASSED") throw new Error("BBC_FIREBASE_QUALITY_REVIEW_REQUIRED");
  if(job.title.trim().length>80)throw new Error("BBC_FIREBASE_TITLE_TOO_LONG_FOR_ELP_LIBRARY_INDEX");
  const checkpoint = JSON.parse(job.checkpoint_json) as Record<string, unknown>;
  const gate = checkpoint.quality_gate as Record<string, unknown> | undefined;
  if (!gate || gate.subtitle_reviewed !== true || gate.learning_reviewed !== true || gate.content_validation !== true) throw new Error("BBC_FIREBASE_QUALITY_GATE_REQUIRED");
  if (!job.media_path || !job.subtitle_path || !job.learning_content_path) throw new Error("BBC_FIREBASE_ARTIFACT_PATHS_INCOMPLETE");
  const supplied=await context.artifactProvider.resolve(job);
  const media = checkedFile(supplied.media_path, MAX_MEDIA,context.artifactProvider.root), srt = checkedFile(supplied.subtitle_path, MAX_SMALL,context.artifactProvider.root), learning = checkedFile(supplied.learning_content_path, MAX_SMALL,context.artifactProvider.root);
  for (const file of [media, srt, learning]) if (!basename(file.path).includes(`[${job.video_id}]`)) throw new Error("BBC_FIREBASE_VIDEO_ID_MISMATCH");
  const extension = extname(media.path).toLowerCase();
  const mediaType = extension === ".m4a" || extension === ".mp4" ? "audio/mp4" : extension === ".mp3" ? "audio/mpeg" : "";
  if (!mediaType) throw new Error("BBC_FIREBASE_MEDIA_TYPE_UNSUPPORTED");
  const nonEnglish = Array.isArray(checkpoint.non_english_cue_indexes) ? checkpoint.non_english_cue_indexes.filter(Number.isSafeInteger) as number[] : [];
  const verified = await validateBbcArtifacts({ video_id: job.video_id, media_path: media.path, subtitle_path: srt.path, learning_content_path: learning.path, library_root:context.artifactProvider.root, media_hash: job.media_hash, subtitle_hash: job.subtitle_hash, learning_content_hash: job.learning_content_hash, non_english_cues: nonEnglish });
  if (!verified.ok || verified.stale) throw new Error("BBC_FIREBASE_LOCAL_QUALITY_GATE_FAILED");
  if (!job.media_hash || !job.subtitle_hash || !job.learning_content_hash || job.media_hash !== verified.hashes.media || job.subtitle_hash !== verified.hashes.subtitle || job.learning_content_hash !== verified.hashes.learning_content) throw new Error("BBC_FIREBASE_REVIEWED_HASHES_REQUIRED");
  const cfg = context.target;
  const client = new FirebaseOwnerClient(cfg, await context.credentialProvider());
  const useV3=context.catalogProtocol===3;
  if(useV3)await requireCatalogV3(client,cfg.uid);
  const mediaHash = verified.hashes.media!, subtitleHash = verified.hashes.subtitle!, reviewedLearningHash = verified.hashes.learning_content!;
  const canonicalLearning = canonicalLearningPublication(readFileSync(learning.path), reviewedLearningHash);
  const learningHash = canonicalLearning.sha256;
  const mediaBytes = media.size, subtitleBytes = srt.size, learningBytes = canonicalLearning.bytes.length;
  const uid = cfg.uid, materialId = `bbc_${job.video_id}`, assetId = `bbc_${job.video_id}_${mediaHash.slice(0, 20)}`;
  const identityRef = ["users", uid, "materialIdentities", mediaHash];
  const identityDocument = {schemaVersion:1,ownerId:uid,sha256:mediaHash,materialId};
  const identity = await client.readDoc(identityRef);
  if(identity && Object.entries(identityDocument).some(([key,value])=>identity.fields[key]!==value))
    throw new Error("BBC_FIREBASE_MATERIAL_IDENTITY_CONFLICT");
  // Fail before any Storage upload if the existing ELP category cannot be resolved.
  // Re-resolve during readback to detect a concurrent folder change.
  const libraryChanges = ["users", uid, "libraryChanges"];
  if(context.requireCategory&&!job.category?.trim())throw new Error("BBC_FIREBASE_CATEGORY_REQUIRED");
  const destination = await planCategory(client,libraryChanges,uid,job.category,checkpoint.category_resolution);
  const folderId = destination?.id ?? null;
  const opId = randomUUID(), payloadHash = hash(Buffer.from([job.video_id, mediaHash, subtitleHash, reviewedLearningHash].join("\n")));
  const uploaded: string[] = [], skipped: string[] = [];
  const mediaPath = `users/${uid}/assets/${assetId}/${mediaHash}`;
  const mediaMeta = { ownerId: uid, assetId, sha256: mediaHash, opId, payloadHash };
  (await client.ensureObject(mediaPath, media.path, mediaType, mediaHash, mediaBytes, mediaMeta) === "uploaded" ? uploaded : skipped).push("media");
  const subtitlePath = `users/${uid}/subtitles/${materialId}/${subtitleHash}`;
  const subtitleMeta = { ownerId: uid, sha256: subtitleHash };
  (await client.ensureObject(subtitlePath, srt.path, "application/x-subrip", subtitleHash, subtitleBytes, subtitleMeta) === "uploaded" ? uploaded : skipped).push("subtitle");
  // ELP Immutable Publication V1 stores create-only bytes at the SHA-256 path.
  // The seven-field current Manifest remains ELP's sole authoritative pointer.
  const learningPath = `users/${uid}/learning/${materialId}/${learningHash}`;
  const learningMeta = { ownerId: uid, sha256: learningHash };
  (await client.ensureObject(learningPath, canonicalLearning.bytes, "application/json", learningMeta.sha256, learningBytes, learningMeta) === "uploaded" ? uploaded : skipped).push("learning_content");
  await context.hooks?.afterStorageUploaded?.();

  const writes:Array<{path:readonly string[];fields:Record<string,unknown>;previous:FirestoreDoc|null}> = [];
  const stage = async(path:readonly string[], fields:Record<string,unknown>, conflictCode:string) => {
    const prior=await client.readDoc(path);
    if(prior&&Object.entries(fields).some(([key,value])=>!(["opId","payloadHash"].includes(key))&&prior.fields[key]!==value))throw new Error(conflictCode);
    if(!prior||Object.entries(fields).some(([key,value])=>prior.fields[key]!==value))writes.push({path,fields,previous:prior});
  };
  const assetDocument = { schemaVersion: 1, ownerId: uid, assetId, sha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash };
  const assetRef = ["users", uid, "mediaAssets", assetId];
  await stage(assetRef,assetDocument,"BBC_FIREBASE_ASSET_INDEX_CONFLICT");
  const materialRef = ["users", uid, "materials", materialId];
  const priorMaterial = await client.readDoc(materialRef);
  const sourceMetadata = publicationSourceMetadata(checkpoint, priorMaterial?.fields);
  const materialDocument = { schemaVersion: 1, ownerId: uid, materialId, title: job.title, audioAssetId: assetId, assetSha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash, status: "cloudReady", ...sourceMetadata };
  // Existing published metadata is authoritative; allow missing optional fields
  // to be filled under the same updateTime precondition as the material index.
  const sourceKeys = new Set(["publishedAt","publishedAtPrecision","sourceChannelId","sourceChannelName"]);
  if(priorMaterial&&Object.entries(materialDocument).some(([key,value])=>!["opId","payloadHash"].includes(key)&&!(sourceKeys.has(key)&&priorMaterial.fields[key]===undefined)&&priorMaterial.fields[key]!==value))throw new Error("BBC_FIREBASE_MATERIAL_INDEX_CONFLICT");
  if(!priorMaterial||Object.entries(materialDocument).some(([key,value])=>priorMaterial.fields[key]!==value))writes.push({path:materialRef,fields:materialDocument,previous:priorMaterial});
  // Include the unique identity in the same atomic commit as the material
  // and generation marker. Admin credentials bypass Rules, so the explicit
  // updateTime / exists:false precondition is mandatory even on retries.
  writes.push({path:identityRef,fields:identityDocument,previous:identity});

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
    const manifest = { schemaVersion: 1, ownerId: uid, materialId, languageTag, sha256: subtitleHash, byteLength: subtitleBytes, revision, offsetMs: 0, storagePath: subtitlePath, cueProjection: "bilingual" };
    if (!current || Object.entries(manifest).some(([k, v]) => current.fields[k] !== v)) writes.push({path:subtitleRef,fields:manifest,previous:current});
  }
  const learningRef = [...materialRef, "learningDocuments", "current"];
  const documentId = canonicalLearning.documentId;
  const learningManifest = { schemaVersion: 1, ownerId: uid, materialId, documentId, sha256: learningHash, byteLength: learningBytes, storagePath: learningPath };
  const currentLearning = await client.readDoc(learningRef);
  if (!currentLearning || Object.entries(learningManifest).some(([k, v]) => currentLearning.fields[k] !== v)) writes.push({path:learningRef,fields:learningManifest,previous:currentLearning});
  const markerPath=["users",uid,"publicationGenerations",materialId];
  const priorMarker=await client.readDoc(markerPath);
  const generation=context.publisherIdentity.generation;
  if(priorMarker&&Number(priorMarker.fields.generation)>generation)throw new Error("BBC_FIREBASE_STALE_PUBLICATION_GENERATION");
  if(priorMarker&&Number(priorMarker.fields.generation)===generation&&priorMarker.fields.publicationId!==context.publisherIdentity.publication_id)throw new Error("BBC_FIREBASE_PUBLICATION_GENERATION_CONFLICT");
  if(priorMarker&&Number(priorMarker.fields.generation)===generation&&priorMarker.fields.payloadHash!==payloadHash)throw new Error("BBC_FIREBASE_PUBLICATION_PAYLOAD_CONFLICT");
  const marker={ownerId:uid,materialId,generation,publicationId:context.publisherIdentity.publication_id,publisherService:context.publisherIdentity.service,payloadHash};
  if(!priorMarker||Object.entries(marker).some(([key,value])=>priorMarker.fields[key]!==value)){
    await client.commitDocuments([{path:markerPath,fields:marker,previous:priorMarker}]);
  }
  const reservedMarker=await client.readDoc(markerPath);
  if(!reservedMarker||reservedMarker.fields.generation!==generation||reservedMarker.fields.publicationId!==context.publisherIdentity.publication_id)throw new Error("BBC_FIREBASE_PUBLICATION_RESERVATION_LOST");
  // The generation marker is part of the same atomic Firestore commit as every
  // ELP-visible pointer. Its updateTime precondition rejects a publisher whose
  // reservation was superseded while Storage uploads or validation were running.
  writes.push({path:markerPath,fields:marker,previous:reservedMarker});
  if(useV3)writes.push(...await publicationProjectionPlan(client,uid,materialId,context.publisherIdentity,opId,payloadHash,writes));
  await context.hooks?.beforeFirestoreCommit?.();
  await client.commitDocuments(writes);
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
    const current = await client.readDoc([...libraryChanges, `folderName_${folderId}`]);
    const resolved = resolveBbcCategoryFolder(await client.listCategoryDocs(libraryChanges),uid,job.category);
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
    checks.catalog_projection=await waitForCatalogV3Projection(client,uid,expected,context.publisherIdentity,opId,payloadHash);
  }else if(cfg.project===FIREBASE_PROJECT || context.requireCatalogProjection===true){
    checks.catalog_projection=await waitForCatalogProjection(client,uid,expected);
  }
  // Separate verified cloud-byte identity from the reviewed source artifact identity.
  checks.reviewed_learning_content = reviewedLearningHash;
  checks.learning_document_id = canonicalLearning.documentId;
  await context.hooks?.afterFirebaseReadback?.();
  return { video_id: job.video_id, owner_uid: uid, material_id: materialId, uploaded, skipped, readback: checks, firebase_sync_status: "VERIFIED" };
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
export async function listBbcCategoryTaxonomy(target:BbcFirebaseTarget,credentialProvider:()=>Promise<string>|string){
  const client=new FirebaseOwnerClient(target,await credentialProvider());
  return bbcCategoryTaxonomy(await client.listCategoryDocs(["users",target.uid,"libraryChanges"]),target.uid);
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
async function planCategory(client:FirebaseOwnerClient,collection:string[],uid:string,rawCategory:string|null,decision:unknown){
  // Keep category-less legacy publications compatible; classified jobs use a real folder.
  if(!rawCategory?.trim())return null;
  return planBbcCategoryFolder(await client.listCategoryDocs(collection),uid,rawCategory,decision);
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
