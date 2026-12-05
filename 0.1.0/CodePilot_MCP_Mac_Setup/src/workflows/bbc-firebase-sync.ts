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
const MAX_MEDIA = 200 * 1024 * 1024;
const MAX_SMALL = 2 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

export type BbcFirebaseConfig = { project: string; bucket: string; uid: string };
export type FirestoreDoc = { fields: Record<string, unknown>; updateTime?: string };

type Config = BbcFirebaseConfig;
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
function checkedFile(path: string, max: number,libraryRoot?:string): { path: string; size: number; mtimeMs: number } {
  const configured=libraryRoot??process.env.BBC_LIBRARY_DIRECTORY?.trim();
  const defaultLibrary=process.platform==="darwin"?join(homedir(),"Library","Mobile Documents","com~apple~CloudDocs","英文學習"):null;
  const library=configured||defaultLibrary;
  if(!library)throw new Error("BBC_LIBRARY_DIRECTORY_REQUIRED");
  const root = resolve(library), target = resolve(path), info = lstatSync(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > max) throw new Error("BBC_FIREBASE_ARTIFACT_FILE_INVALID");
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || target !== resolve(root, rel)) throw new Error("BBC_FIREBASE_LIBRARY_PATH_REQUIRED");
  let walk = root;
  for (const part of rel.split(sep)) { walk = resolve(walk, part); if (lstatSync(walk).isSymbolicLink()) throw new Error("BBC_FIREBASE_SYMLINK_FORBIDDEN"); }
  return { path: target, size: info.size, mtimeMs: info.mtimeMs };
}

export function encodeValue(value: unknown): Record<string, unknown> {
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
  if (value.mapValue?.fields) return decodeFields(value.mapValue.fields);
  if (value.arrayValue?.values) return value.arrayValue.values.map(decodeValue);
  throw new Error("BBC_FIREBASE_REMOTE_FIELD_INVALID");
}
export function decodeFields(fields: Record<string, Record<string, any>>): Record<string, unknown> { return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)])); }
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function learningDocumentId(path: string): string {
  const payload = JSON.parse(readFileSync(path, "utf8"));
  return hash(Buffer.from(JSON.stringify(["learning-document-v1", canonical(payload)])));
}

export interface BbcFirebaseClient {
  readDoc(path:readonly string[]):Promise<FirestoreDoc|null>;
  listDocs(path:readonly string[]):Promise<Array<{id:string;document:FirestoreDoc}>>;
  writeDoc(path:readonly string[],fields:Record<string,unknown>,previous:FirestoreDoc|null):Promise<void>;
  ensureObject(path:string,filePath:string,mime:string,digest:string,size:number,metadata:Record<string,string>):Promise<"uploaded"|"skipped">;
  verifyObject(path:string,digest:string,size:number,metadata:Record<string,string>):Promise<void>;
  commit?():Promise<void>;
}
class FirebaseOwnerClient implements BbcFirebaseClient {
  constructor(readonly cfg: Config, private readonly accessToken: string) {}
  private firestore(path: readonly string[], params?: Record<string, string>): URL {
    const url = new URL(`https://firestore.googleapis.com/v1/projects/${this.cfg.project}/databases/(default)/documents/${path.map(encodeURIComponent).join("/")}`);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    return url;
  }
  private storage(path: string, params?: Record<string, string>): URL {
    const url = new URL(`https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(this.cfg.bucket)}/o/${encodeURIComponent(path)}`);
    for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
    return url;
  }
  private async request(url: URL, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${this.accessToken}` } });
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    return response;
  }
  async readDoc(path: readonly string[]): Promise<FirestoreDoc | null> {
    const response = await fetch(this.firestore(path), { headers: { authorization: `Bearer ${this.accessToken}` } });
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
  async writeDoc(path: readonly string[], fields: Record<string, unknown>, previous: FirestoreDoc | null): Promise<void> {
    const url = this.firestore(path, previous?.updateTime ? { "currentDocument.updateTime": previous.updateTime } : { "currentDocument.exists": "false" });
    const response = await this.request(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, encodeValue(v)])) }) });
    await response.arrayBuffer();
  }
  async storageMetadata(path: string): Promise<Record<string, any> | null> {
    const response = await fetch(this.storage(path), { headers: { authorization: `Bearer ${this.accessToken}` } });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`BBC_FIREBASE_HTTP_${response.status}`);
    return await response.json() as Record<string, any>;
  }
  async putObject(path: string, filePath: string, mime: string, metadata: Record<string, string>, size: number): Promise<void> {
    const boundary = `codepilot-${randomUUID()}`;
    const fields = { name: path, contentType: mime, metadata };
    const prefix = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(fields)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`);
    const suffix = Buffer.from(`\r\n--${boundary}--`);
    const parts = Readable.from((async function* () { yield prefix; yield* createReadStream(filePath); yield suffix; })());
    const body = Readable.toWeb(parts) as ReadableStream;
    const init = {
      method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}`, "content-length": String(prefix.length + size + suffix.length) }, body, duplex: "half" as any,
    };
    await this.request(new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(this.cfg.bucket)}/o?uploadType=multipart&name=${encodeURIComponent(path)}`), init as RequestInit);
  }
  async verifyObject(path: string, expectedHash: string, expectedSize: number, metadataExpected: Record<string, string>): Promise<void> {
    const meta = await this.storageMetadata(path);
    if (!meta || meta.name !== path || Number(meta.size) !== expectedSize || meta.metadata?.sha256 !== expectedHash || Object.entries(metadataExpected).some(([k, v]) => meta.metadata?.[k] !== v)) throw new Error("BBC_FIREBASE_STORAGE_METADATA_MISMATCH");
    const response = await this.request(this.storage(path, { alt: "media" }));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== expectedSize || hash(bytes) !== expectedHash) throw new Error("BBC_FIREBASE_STORAGE_READBACK_MISMATCH");
  }
  async ensureObject(path: string, filePath: string, mime: string, digest: string, size: number, metadata: Record<string, string>): Promise<"uploaded" | "skipped"> {
    const current = await this.storageMetadata(path);
    if (current && current.metadata?.sha256 === digest && Number(current.size) === size) {
      await this.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
      return "skipped";
    }
    const before = statSync(filePath);
    if (before.size !== size || await hashFile(filePath) !== digest) throw new Error("BBC_FIREBASE_LOCAL_FILE_CHANGED");
    await this.putObject(path, filePath, mime, metadata, size);
    const after = statSync(filePath);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("BBC_FIREBASE_LOCAL_FILE_CHANGED_DURING_UPLOAD");
    await this.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
    return "uploaded";
  }
}

export type BbcFirebaseSyncResult = { video_id: string; owner_uid: string; material_id: string; uploaded: string[]; skipped: string[]; readback: Record<string, string>; learning_storage_path?: string; firebase_sync_status: "VERIFIED" };

/** Publishes only fully reviewed, Kit-validated BBC artifacts to the ELP owner namespace. No delete path exists. */
export async function syncBbcJobToFirebase(job: {
  video_id: string; title: string; category: string | null; media_path: string | null; subtitle_path: string | null; learning_content_path: string | null;
  media_hash: string | null; subtitle_hash: string | null; learning_content_hash: string | null; quality_review_status: string | null; checkpoint_json: string;
}, internal?:{cfg:BbcFirebaseConfig;client:BbcFirebaseClient;libraryRoot:string;immutableLearning?:boolean;versionedPublication?:boolean}): Promise<BbcFirebaseSyncResult> {
  if (job.quality_review_status !== "PASSED") throw new Error("BBC_FIREBASE_QUALITY_REVIEW_REQUIRED");
  const checkpoint = JSON.parse(job.checkpoint_json) as Record<string, unknown>;
  const gate = checkpoint.quality_gate as Record<string, unknown> | undefined;
  if (!gate || gate.subtitle_reviewed !== true || gate.learning_reviewed !== true || gate.content_validation !== true) throw new Error("BBC_FIREBASE_QUALITY_GATE_REQUIRED");
  if (!job.media_path || !job.subtitle_path || !job.learning_content_path) throw new Error("BBC_FIREBASE_ARTIFACT_PATHS_INCOMPLETE");
  const media = checkedFile(job.media_path, MAX_MEDIA,internal?.libraryRoot), srt = checkedFile(job.subtitle_path, MAX_SMALL,internal?.libraryRoot), learning = checkedFile(job.learning_content_path, MAX_SMALL,internal?.libraryRoot);
  for (const file of [media, srt, learning]) if (!basename(file.path).includes(`[${job.video_id}]`)) throw new Error("BBC_FIREBASE_VIDEO_ID_MISMATCH");
  const extension = extname(media.path).toLowerCase();
  const mediaType = extension === ".m4a" || extension === ".mp4" ? "audio/mp4" : extension === ".mp3" ? "audio/mpeg" : "";
  if (!mediaType) throw new Error("BBC_FIREBASE_MEDIA_TYPE_UNSUPPORTED");
  const nonEnglish = Array.isArray(checkpoint.non_english_cue_indexes) ? checkpoint.non_english_cue_indexes.filter(Number.isSafeInteger) as number[] : [];
  const verified = await validateBbcArtifacts({ video_id: job.video_id, media_path: media.path, subtitle_path: srt.path, learning_content_path: learning.path, media_hash: job.media_hash, subtitle_hash: job.subtitle_hash, learning_content_hash: job.learning_content_hash, non_english_cues: nonEnglish },internal?.libraryRoot);
  if (!verified.ok || verified.stale) throw new Error("BBC_FIREBASE_LOCAL_QUALITY_GATE_FAILED");
  if (!job.media_hash || !job.subtitle_hash || !job.learning_content_hash || job.media_hash !== verified.hashes.media || job.subtitle_hash !== verified.hashes.subtitle || job.learning_content_hash !== verified.hashes.learning_content) throw new Error("BBC_FIREBASE_REVIEWED_HASHES_REQUIRED");
  const cfg = internal?.cfg??config();
  const client:BbcFirebaseClient = internal?.client??new FirebaseOwnerClient(cfg, adminAccessToken());
  const mediaHash = verified.hashes.media!, subtitleHash = verified.hashes.subtitle!, learningHash = verified.hashes.learning_content!;
  const mediaBytes = media.size, subtitleBytes = srt.size, learningBytes = learning.size;
  const uid = cfg.uid, materialId = `bbc_${job.video_id}`, assetId = `bbc_${job.video_id}_${mediaHash.slice(0, 20)}`;
  const opId = randomUUID(), payloadHash = hash(Buffer.from([job.video_id, mediaHash, subtitleHash, learningHash].join("\n")));
  const uploaded: string[] = [], skipped: string[] = [];
  const mediaPath = `users/${uid}/assets/${assetId}/${mediaHash}`;
  const mediaMeta = { ownerId: uid, assetId, sha256: mediaHash, opId, payloadHash };
  (await client.ensureObject(mediaPath, media.path, mediaType, mediaHash, mediaBytes, mediaMeta) === "uploaded" ? uploaded : skipped).push("media");
  const subtitlePath = `users/${uid}/subtitles/${materialId}/${subtitleHash}`;
  const subtitleMeta = { ownerId: uid, sha256: subtitleHash };
  (await client.ensureObject(subtitlePath, srt.path, "application/x-subrip", subtitleHash, subtitleBytes, subtitleMeta) === "uploaded" ? uploaded : skipped).push("subtitle");
  const learningPath = `users/${uid}/learning/${materialId}/${internal?.immutableLearning ? learningHash : "current"}`;
  const learningMeta = { ownerId: uid, sha256: learningHash };
  (await client.ensureObject(learningPath, learning.path, "application/json", learningMeta.sha256, learningBytes, learningMeta) === "uploaded" ? uploaded : skipped).push("learning_content");

  const assetDocument = { schemaVersion: 1, ownerId: uid, assetId, sha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash };
  const assetRef = ["users", uid, "mediaAssets", assetId];
  const priorAsset = await client.readDoc(assetRef);
  if (!priorAsset) await client.writeDoc(assetRef, assetDocument, null);
  else if (Object.entries(assetDocument).some(([key, value]) => !["opId", "payloadHash"].includes(key) && priorAsset.fields[key] !== value)) throw new Error("BBC_FIREBASE_ASSET_INDEX_CONFLICT");

  const materialDocument = { schemaVersion: 1, ownerId: uid, materialId, title: job.title, audioAssetId: assetId, assetSha256: mediaHash, byteLength: mediaBytes, mediaType, storagePath: mediaPath, opId, payloadHash, status: "cloudReady" };
  const materialRef = ["users", uid, "materials", materialId];
  const priorMaterial = await client.readDoc(materialRef);
  if (!priorMaterial) await client.writeDoc(materialRef, materialDocument, null);
  else if (Object.entries(materialDocument).some(([key, value]) => !["opId", "payloadHash"].includes(key) && priorMaterial.fields[key] !== value)) {
    if (!internal?.versionedPublication) throw new Error("BBC_FIREBASE_MATERIAL_INDEX_CONFLICT");
    await client.writeDoc(materialRef, materialDocument, priorMaterial);
  }

  const libraryChanges = ["users", uid, "libraryChanges"];
  const folderId = await publishCategory(client, libraryChanges, uid, job.category);
  await publishLibraryChange(client, libraryChanges, uid, "materialTitle", materialId, job.title);
  if (folderId) await publishLibraryChange(client, libraryChanges, uid, "materialFolders", materialId, JSON.stringify([folderId]));

  const subtitleManifests:Record<string,Record<string,unknown>>={};
  for (const languageTag of ["en", "zh-TW"]) {
    const language = languageTag.split("-")[0]!;
    const subtitleRef = [...materialRef, "subtitleTracks", language];
    const current = await client.readDoc(subtitleRef);
    const revision = typeof current?.fields.revision === "number" ? (current.fields.sha256 === subtitleHash ? current.fields.revision : current.fields.revision + 1) : 1;
    const manifest = { schemaVersion: 1, ownerId: uid, materialId, languageTag, sha256: subtitleHash, byteLength: subtitleBytes, revision, offsetMs: 0, storagePath: subtitlePath, cueProjection: "bilingual" };
    subtitleManifests[language]=manifest;
    if (!current || Object.entries(manifest).some(([k, v]) => current.fields[k] !== v)) await client.writeDoc(subtitleRef, manifest, current);
  }

  const learningRef = [...materialRef, "learningDocuments", "current"];
  const documentId = learningDocumentId(learning.path);
  const learningManifest = { schemaVersion: 1, ownerId: uid, materialId, documentId, sha256: learningHash, byteLength: learningBytes, storagePath: learningPath };
  const currentLearning = await client.readDoc(learningRef);
  if (!currentLearning || Object.entries(learningManifest).some(([k, v]) => currentLearning.fields[k] !== v)) await client.writeDoc(learningRef, learningManifest, currentLearning);

  if(client.commit)await client.commit();
  const checks: Record<string, string> = {};
  const indexDigest=(value:Record<string,unknown>)=>hash(Buffer.from(JSON.stringify(internal?.versionedPublication?canonical(value):value)));
  for (const [label, path, digest, size, metadata] of [["media", mediaPath, mediaHash, mediaBytes, mediaMeta], ["subtitle", subtitlePath, subtitleHash, subtitleBytes, subtitleMeta], ["learning_content", learningPath, learningHash, learningBytes, learningMeta]] as const) {
    await client.verifyObject(path, digest, size, Object.fromEntries(Object.entries(metadata).filter(([key]) => !["opId", "payloadHash"].includes(key))));
    checks[label] = digest;
  }
  for (const [label, path, fields] of [["asset_index", assetRef, assetDocument], ["material_index", materialRef, materialDocument], ["subtitle_en", [...materialRef, "subtitleTracks", "en"], subtitleManifests.en!], ["subtitle_zh", [...materialRef, "subtitleTracks", "zh"], subtitleManifests.zh!], ["learning_index", learningRef, learningManifest]] as const) {
    const current = await client.readDoc(path);
    if (!current || Object.entries(fields).some(([key, value]) => ["opId", "payloadHash"].includes(key) ? false : current.fields[key] !== value)) throw new Error(`BBC_FIREBASE_INDEX_READBACK_MISMATCH_${label}`);
    checks[label] = indexDigest(current.fields);
  }
  for (const [field, id, expected] of [["materialTitle", materialId, job.title], ...(folderId ? [["materialFolders", materialId, JSON.stringify([folderId])] as [string, string, string]] : [])] as Array<[string, string, string]>) {
    const current = await client.readDoc([...libraryChanges, `${field}_${id}`]);
    if (!current || current.fields.ownerId !== uid || current.fields.field !== field || current.fields.entityId !== id || current.fields.value !== expected) throw new Error(`BBC_FIREBASE_INDEX_READBACK_MISMATCH_${field}`);
    checks[field] = indexDigest(current.fields);
  }
  if (folderId) {
    const current = await client.readDoc([...libraryChanges, `folderName_${folderId}`]);
    if (!current || current.fields.value !== job.category) throw new Error("BBC_FIREBASE_CATEGORY_READBACK_MISMATCH");
    checks.category = indexDigest(current.fields);
  }
  const finalHashes = { media: await hashFile(media.path), subtitle: await hashFile(srt.path), learning_content: await hashFile(learning.path) };
  if (finalHashes.media !== mediaHash || finalHashes.subtitle !== subtitleHash || finalHashes.learning_content !== learningHash) throw new Error("BBC_FIREBASE_LOCAL_ARTIFACT_CHANGED_AFTER_SYNC");
  return { video_id: job.video_id, owner_uid: uid, material_id: materialId, uploaded, skipped, readback: checks, ...(internal?.immutableLearning ? {learning_storage_path: learningPath} : {}), firebase_sync_status: "VERIFIED" };
}

async function publishCategory(client: BbcFirebaseClient, collection: string[], uid: string, rawCategory: string | null): Promise<string | null> {
  const category = rawCategory?.trim();
  if (!category) return null;
  if (category.length > 80 || /[\u0000-\u001f]/u.test(category)) throw new Error("BBC_FIREBASE_CATEGORY_INVALID");
  const docs = await client.listDocs(collection);
  const matches = docs.filter(({ id, document }) => id.startsWith("folderName_") && document.fields.field === "folderName" && document.fields.ownerId === uid && document.fields.value === category).map(({ document }) => String(document.fields.entityId)).sort();
  const folderId = matches[0] ?? `bbc_cat_${hash(Buffer.from(category)).slice(0, 24)}`;
  await publishLibraryChange(client, collection, uid, "folderName", folderId, category);
  return folderId;
}

async function publishLibraryChange(client: BbcFirebaseClient, collection: string[], uid: string, field: string, id: string, value: string): Promise<void> {
  const path = [...collection, `${field}_${id}`];
  const current = await client.readDoc(path);
  if (current?.fields.ownerId !== undefined && (current.fields.ownerId !== uid || current.fields.field !== field || current.fields.entityId !== id)) throw new Error("BBC_FIREBASE_LIBRARY_INDEX_CONFLICT");
  if (current?.fields.value === value) return;
  const priorRevision = typeof current?.fields.revision === "number" ? current.fields.revision : 0;
  const next = { ownerId: uid, schemaVersion: 1, field, entityId: id, value, revision: priorRevision + 1, opId: randomUUID() };
  await client.writeDoc(path, next, current);
  const readback = await client.readDoc(path);
  if (!readback || Object.entries(next).some(([key, expected]) => readback.fields[key] !== expected)) throw new Error("BBC_FIREBASE_LIBRARY_INDEX_WRITE_UNVERIFIED");
}
