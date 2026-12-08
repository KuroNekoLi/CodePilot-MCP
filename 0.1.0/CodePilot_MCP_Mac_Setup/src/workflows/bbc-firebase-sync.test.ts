import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, stat, rm, readFile as readFileAsync } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { configureBbcFirebaseOwner, publishBbcArtifacts, syncBbcJobToFirebase } from "./bbc-firebase-sync.js";

const scratch = await mkdtemp(join(tmpdir(), "bbc-firebase-sync-"));
const previousData = process.env.CODEPILOT_DATA_DIR;
const previousLibrary = process.env.BBC_LIBRARY_DIRECTORY;
before(() => { process.env.CODEPILOT_DATA_DIR = scratch; process.env.BBC_LIBRARY_DIRECTORY = scratch; });
after(async () => {
  if (previousData === undefined) delete process.env.CODEPILOT_DATA_DIR;
  else process.env.CODEPILOT_DATA_DIR = previousData;
  if (previousLibrary === undefined) delete process.env.BBC_LIBRARY_DIRECTORY;
  else process.env.BBC_LIBRARY_DIRECTORY = previousLibrary;
  await rm(scratch, { recursive: true, force: true });
});

test("Owner configuration stores one explicit UID privately and no credentials", async () => {
  const result = configureBbcFirebaseOwner({ owner_uid: "configured-owner-uid" });
  assert.deepEqual(result, {
    configured: true,
    project: "english-learning-player-auth",
    bucket: "english-learning-player-auth.firebasestorage.app",
    owner_uid: "configured-owner-uid",
  });
  const path = join(scratch, "firebase-owner.json");
  const contents = await readFile(path, "utf8");
  assert.deepEqual(JSON.parse(contents), { owner_uid: "configured-owner-uid" });
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
  else assert.ok((await stat(path)).isFile());
  assert.throws(() => configureBbcFirebaseOwner({ owner_uid: "../another-owner" }), /CONFIG_INVALID/);
});

test("Firebase sync rejects a job without substantive review before requesting Admin credentials", async () => {
  await assert.rejects(syncBbcJobToFirebase({
    video_id: "ReviewRequired123",
    title: "BBC review required",
    category: null,
    media_path: null,
    subtitle_path: null,
    learning_content_path: null,
    media_hash: null,
    subtitle_hash: null,
    learning_content_hash: null,
    quality_review_status: "REVIEW_REQUIRED",
    checkpoint_json: "{}",
  }), /BBC_FIREBASE_QUALITY_REVIEW_REQUIRED/);
});

test("Storage uploads enforce create-only generation preconditions and reject conflicts", async () => {
  const sourceRoot = join(process.cwd(), "test", "fixtures", "coordinator-publication");
  const fixtureRoot = join(scratch, "adapter-fixture");
  await mkdir(fixtureRoot, { recursive: true });
  const videoId = "DemoBbc01AA";
  const mediaPath = join(fixtureRoot, `BBC [${videoId}].m4a`);
  const subtitlePath = join(fixtureRoot, `BBC [${videoId}].srt`);
  const learningPath = join(fixtureRoot, `BBC [${videoId}].learning.json`);
  execFileSync(process.env.FFMPEG_PATH ?? "ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=8", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", "-y", mediaPath]);
  await Promise.all([
    copyFile(join(sourceRoot, `${videoId}.srt`), subtitlePath),
    copyFile(join(sourceRoot, `${videoId}.learning.json`), learningPath),
  ]);
  const fixtureBytes = await Promise.all([mediaPath, subtitlePath, learningPath].map((path) => readFileAsync(path)));
  const media = fixtureBytes[0]!, subtitle = fixtureBytes[1]!, learning = fixtureBytes[2]!;
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  let uploadUrl: URL | undefined;
  let existingIdentity = false;
  let categoryDocs: Array<{name:string;fields:Record<string,unknown>}> = [];
  const folderRow = (field:string,id:string,value:string) => ({name:"projects/adapter-test-project/databases/(default)/documents/users/adapter-test-owner/libraryChanges/"+field+"_"+id,fields:{ownerId:{stringValue:"adapter-test-owner"},field:{stringValue:field},entityId:{stringValue:id},value:{stringValue:value}}});

  const stub = createServer((req, res) => {
    if (existingIdentity && req.method === "GET" && req.url?.includes("/materialIdentities/")) {
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({fields:{
        schemaVersion:{integerValue:"1"},ownerId:{stringValue:"adapter-test-owner"},
        sha256:{stringValue:digest(media)},materialId:{stringValue:"existing-material"},
      },updateTime:"2026-01-01T00:00:00Z"}));
      return;
    }
    if (req.method === "GET" && req.url?.includes("/libraryChanges?")) {
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({documents:categoryDocs}));
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/upload/storage/v1/")) {
      uploadUrl = new URL(req.url, "http://127.0.0.1");
      req.resume();
      req.on("end", () => { res.writeHead(412).end(); });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => stub.listen(0, "127.0.0.1", resolveListen));
  const address = stub.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const publish = (category:string|null=null) => publishBbcArtifacts({
      video_id: videoId,
      title: "Synthetic BBC publication",
      category,
      media_path: mediaPath,
      subtitle_path: subtitlePath,
      learning_content_path: learningPath,
      media_hash: digest(media),
      subtitle_hash: digest(subtitle),
      learning_content_hash: digest(learning),
      quality_review_status: "PASSED",
      checkpoint_json: JSON.stringify({ quality_gate: { subtitle_reviewed: true, learning_reviewed: true, content_validation: true } }),
    }, {
      target: { project: "adapter-test-project", bucket: "adapter-test-bucket", uid: "adapter-test-owner", firestoreBase: base, storageBase: base, storageUploadBase: base },
      publisherIdentity: { service: "adapter-test", publication_id: "adapter-test-publication", generation: 1 },
      credentialProvider: () => "adapter-test-token",
      artifactProvider: { root: fixtureRoot, resolve: async () => ({ media_path: mediaPath, subtitle_path: subtitlePath, learning_content_path: learningPath }) },
    });
    existingIdentity = true;
    await assert.rejects(publish(), /BBC_FIREBASE_MATERIAL_IDENTITY_CONFLICT/);
    assert.equal(Boolean(uploadUrl), false, "Conflicting canonical material is rejected before Storage upload");
    existingIdentity = false;
    categoryDocs=[folderRow("folderName","root","英文學習")];
    await assert.rejects(publish("國際新聞"), /BBC_FIREBASE_CATEGORY_TARGET_INVALID/);
    assert.equal(Boolean(uploadUrl),false,"Unresolved category must fail before Storage upload");
    categoryDocs.push(folderRow("folderName","international","國際局勢與戰爭"),folderRow("folderParent","international","root"));
    await assert.rejects(publish("國際新聞"), /BBC_FIREBASE_HTTP_412/);
    assert.ok(uploadUrl, "Storage upload adapter was reached");
    assert.equal(uploadUrl.searchParams.get("ifGenerationMatch"), "0");
    assert.equal(uploadUrl.searchParams.get("uploadType"), "multipart");
  } finally {
    await new Promise<void>((resolveClose, rejectClose) => stub.close((error) => error ? rejectClose(error) : resolveClose()));
  }
});


import { resolveBbcCategoryFolder } from "./bbc-firebase-sync.js";
test("BBC category resolves existing direct children, never unrelated root or deleted folder", () => {
  const uid="owner";
  const row=(field:string,id:string,value:string)=>({id:field+"_"+id,document:{fields:{ownerId:uid,field,entityId:id,value}}});
  const docs=[row("folderName","root","英文學習"),row("folderName","wrong","健康與醫療"),row("folderName","health","健康與生活"),row("folderParent","health","root"),row("folderName","archive","整理紀錄"),row("folderParent","archive","root"),row("folderName","nested","健康與生活"),row("folderParent","nested","archive"),row("folderName","pending","BBC News 待分類"),row("folderParent","pending","root")];
  assert.equal(resolveBbcCategoryFolder(docs,uid,"健康與醫療").id,"health");
  assert.equal(resolveBbcCategoryFolder(docs,uid,"科技與科學").id,"pending");
  assert.equal(resolveBbcCategoryFolder([...docs,row("folderDeleted","health","1")],uid,"健康與醫療").id,"pending");
  assert.throws(()=>resolveBbcCategoryFolder(docs.filter(d=>d.id!=="folderName_root"),uid,"健康與醫療"),/ROOT_INVALID/);
});

test("Historical international category resolves only a unique active direct child",()=>{
  const uid="owner";
  const row=(field:string,id:string,value:string)=>({id:field+"_"+id,document:{fields:{ownerId:uid,field,entityId:id,value}}});
  const root=[row("folderName","root","英文學習")];
  const target=[row("folderName","international","國際局勢與戰爭"),row("folderParent","international","root")];
  const docs=[...root,...target];
  assert.equal(resolveBbcCategoryFolder(docs,uid,"國際新聞").id,"international");
  assert.equal(resolveBbcCategoryFolder(docs,uid,"國際局勢與戰爭").id,"international");
  assert.throws(()=>resolveBbcCategoryFolder(root,uid,"國際新聞"),/CATEGORY_TARGET_INVALID/);
  assert.throws(()=>resolveBbcCategoryFolder([...docs,row("folderDeleted","international","1")],uid,"國際新聞"),/CATEGORY_TARGET_INVALID/);
  assert.throws(()=>resolveBbcCategoryFolder([...docs,row("folderName","duplicate","國際局勢與戰爭"),row("folderParent","duplicate","root")],uid,"國際新聞"),/CATEGORY_TARGET_INVALID/);
  assert.throws(()=>resolveBbcCategoryFolder([...root,row("folderName","archive","整理紀錄"),row("folderParent","archive","root"),row("folderName","nested","國際局勢與戰爭"),row("folderParent","nested","archive")],uid,"國際新聞"),/CATEGORY_TARGET_INVALID/);
});
