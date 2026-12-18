import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, stat, rm, readFile as readFileAsync } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import { canonicalLearningPublication, configureBbcFirebaseOwner, publishBbcArtifacts, publishContentArtifacts, prepareAudioContentCandidate, syncBbcJobToFirebase, publicationProjectionPlan, requireCatalogV3, catalogV3ProjectionEvidence } from "./bbc-firebase-sync.js";
import {contentIdentity} from "../publisher/content-identity.js";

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

for(const sourceKind of ["youtube","authentic","original"] as const)test("Storage uploads enforce create-only generation preconditions and reject conflicts: "+sourceKind, async () => {
  const sourceRoot = join(process.cwd(), "test", "fixtures", "coordinator-publication");
  const fixtureRoot = join(scratch, "adapter-fixture-"+sourceKind);
  await mkdir(fixtureRoot, { recursive: true });
  const videoId = "DemoBbc01AA";
  const stem=sourceKind==="youtube"?`BBC [${videoId}]`:"Source-neutral audio";
  const mediaPath=join(fixtureRoot,stem+".m4a");
  const subtitlePath=join(fixtureRoot,stem+".srt");
  const learningPath=join(fixtureRoot,stem+".learning.json");
  // Optional operator-provided real canary inputs. The HTTP backend below is
  // always localhost, never a live Firebase project. CI retains synthetic fixtures.
  const realRoot=sourceKind==="authentic"?process.env.AUTHENTIC_CANARY_FIXTURES:sourceKind==="original"?process.env.ORIGINAL_CANARY_FIXTURES:undefined;
  if(realRoot){
    const name=sourceKind==="authentic"?"voa-replica":"A1-peru-antarctica";
    await Promise.all([
      copyFile(join(realRoot,name+".m4a"),mediaPath),
      copyFile(join(realRoot,name+".srt"),subtitlePath),
      copyFile(join(realRoot,...(sourceKind==="authentic"?["deliverables"]:[]),name+".learning.json"),learningPath)
    ]);
    console.log("REAL_CANARY_ARTIFACTS "+sourceKind);
  }else{
    execFileSync(process.env.FFMPEG_PATH ?? "ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=8", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", "-y", mediaPath]);
    await Promise.all([
      copyFile(join(sourceRoot, `${videoId}.srt`), subtitlePath),
      copyFile(join(sourceRoot, `${videoId}.learning.json`), learningPath),
    ]);
  }
  const fixtureBytes = await Promise.all([mediaPath, subtitlePath, learningPath].map((path) => readFileAsync(path)));
  const media = fixtureBytes[0]!, subtitle = fixtureBytes[1]!, learning = fixtureBytes[2]!;
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const canonicalLearning=canonicalLearningPublication(learning,digest(learning));
  let uploadUrl: URL | undefined;
  let existingIdentity = false;
  let categoryDocs: Array<{name:string;fields:Record<string,unknown>}> = [];
  const folderRow = (field:string,id:string,value:string) => ({name:"projects/adapter-test-project/databases/(default)/documents/users/adapter-test-owner/libraryChanges/"+field+"_"+id,fields:{ownerId:{stringValue:"adapter-test-owner"},field:{stringValue:field},entityId:{stringValue:id},value:{stringValue:value}}});

  // Simulate immutable pre-existing objects and Firestore atomic write preconditions.
  let fullPublication=false,allowGenerationReservation=false,revision=0,competingFolder=false,categoryQueries=0;
  let snapshotReads=0,fences=0,rollbacks=0,changeBeforeFence=false,changeAtCommit=false;
  let transactionReadVersion:string|undefined;
  const snapshotSuffix="/syncV3/categoryTaxonomy";
  const db=new Map<string,{name:string;fields:Record<string,unknown>;updateTime:string}>();
  const batches:Array<Array<{update:{name:string;fields:Record<string,any>};currentDocument:{exists?:boolean;updateTime?:string}}>>=[];
  const uid="adapter-test-owner";
  const commonIdentity={schemaVersion:1,sourceId:"fixture",languageLevel:"A1",revision:"v1",access:{scope:"private",ownerId:uid}};
  const unified=sourceKind==="youtube"?null:contentIdentity(sourceKind==="authentic"?{...commonIdentity,productionType:"authentic",acquisitionType:"rss",externalId:"fixture-episode"}:{...commonIdentity,productionType:"ai_generated",acquisitionType:"tts",topicId:"fixture-story"});
  const materialId=unified?.ref.materialId??"bbc_"+videoId,assetId=materialId+"_"+digest(media).slice(0,20),releaseId=unified?.ref.releaseId??"shadow-r1";
  const objects=new Map([
    ["users/"+uid+"/assets/"+assetId+"/"+digest(media),{bytes:media,metadata:{ownerId:uid,assetId,sha256:digest(media)}}],
    ["users/"+uid+"/subtitles/"+materialId+"/"+digest(subtitle),{bytes:subtitle,metadata:{ownerId:uid,sha256:digest(subtitle)}}],
    ["users/"+uid+"/learning/"+materialId+"/"+canonicalLearning.sha256,{bytes:canonicalLearning.bytes,metadata:{ownerId:uid,sha256:canonicalLearning.sha256}}],
  ]);
  const stub = createServer((req, res) => {
    if(fullPublication||(allowGenerationReservation&&
      (req.url?.includes("/publicationGenerations/")||req.url?.endsWith("/documents:commit")))){
      const url=new URL(req.url??"/","http://127.0.0.1/");
      const send=(status:number,value:unknown)=>res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(value));
      if(req.method==="GET"&&url.pathname.startsWith("/v0/b/")){
        const path=decodeURIComponent(url.pathname.split("/o/")[1]??"");const obj=objects.get(path);
        if(!obj){send(404,{});return;}
        if(url.searchParams.get("alt")==="media"){res.writeHead(200).end(obj.bytes);return;}
        send(200,{name:path,size:String(obj.bytes.length),metadata:obj.metadata});return;
      }

      if(req.method==="GET"&&url.pathname.startsWith("/v1/projects/")){
        const key=decodeURIComponent(url.pathname.slice(4));
        const doc=db.get(key);
        if(key.endsWith(snapshotSuffix)){
          snapshotReads++;
          assert.equal(url.searchParams.has("transaction"),false,"transaction reads use BatchGet");
        }
        send(doc?200:404,doc??{});return;
      }
      if(req.method==="POST"&&url.pathname.endsWith("/documents:batchGet")){
        const chunks:Buffer[]=[];req.on("data",chunk=>chunks.push(Buffer.from(chunk)));req.on("end",()=>{
          const body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
          assert.equal(body.transaction,"fixture-transaction");
          assert.equal(body.documents.length,1);
          const key=body.documents[0];assert.ok(key.endsWith(snapshotSuffix));
          const doc=db.get(key);snapshotReads++;
          if(changeBeforeFence&&doc){changeBeforeFence=false;doc.updateTime=new Date(1800000000000+ ++revision).toISOString();}
          transactionReadVersion=doc?.updateTime;
          send(200,[doc?{found:doc,readTime:doc.updateTime}:{missing:key,readTime:"2026-01-01T00:00:00Z"}]);
        });return;
      }
      if(req.method==="POST"&&url.pathname.endsWith("/documents:beginTransaction")){
        fences++;transactionReadVersion=undefined;req.resume();req.on("end",()=>send(200,{transaction:"fixture-transaction"}));return;
      }
      if(req.method==="POST"&&url.pathname.endsWith("/documents:rollback")){
        rollbacks++;req.resume();req.on("end",()=>send(200,{}));return;
      }
      if(req.method==="POST"&&url.pathname.endsWith("/documents:commit")){
        const chunks:Buffer[]=[];req.on("data",chunk=>chunks.push(Buffer.from(chunk)));req.on("end",()=>{
          const body=JSON.parse(Buffer.concat(chunks).toString("utf8")) as {writes:typeof batches[number];transaction?:string};
          if(body.transaction){
            assert.equal(body.transaction,"fixture-transaction");
            const snapshot=[...db.values()].find(d=>d.name.endsWith(snapshotSuffix));
            if(changeAtCommit&&snapshot){changeAtCommit=false;snapshot.updateTime=new Date(1800000000000+ ++revision).toISOString();}
            if(!snapshot||snapshot.updateTime!==transactionReadVersion){send(409,{});return;}
          }
          if(competingFolder&&body.writes.some(w=>w.update.fields.field?.stringValue==="folderName")){
            // Model the other BBC publication winning immediately before our atomic commit.
            competingFolder=false;
            for(const w of body.writes.filter(w=>["folderName","folderParent"].includes(w.update.fields.field?.stringValue)))
              db.set(w.update.name,{...w.update,updateTime:new Date(1800000000000+ ++revision).toISOString()});
          }
          const ok=body.writes.every(w=>{const current=db.get(w.update.name);return w.currentDocument.exists===false?!current:current?.updateTime===w.currentDocument.updateTime;});
          if(!ok){send(409,{});return;}
          batches.push(body.writes);
          for(const w of body.writes)db.set(w.update.name,{...w.update,updateTime:new Date(1800000000000+ ++revision).toISOString()});
          send(200,{});
        });return;
      }
    }

    if (existingIdentity && req.method === "GET" && req.url?.includes("/materialIdentities/")) {
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({fields:{
        schemaVersion:{integerValue:"1"},ownerId:{stringValue:"adapter-test-owner"},
        sha256:{stringValue:digest(media)},materialId:{stringValue:"existing-material"},
      },updateTime:"2026-01-01T00:00:00Z"}));
      return;
    }
    if (req.method === "POST" && req.url?.endsWith("/users/adapter-test-owner:runQuery")) {
      categoryQueries++;
      const chunks:Buffer[]=[];
      req.on("data",chunk=>chunks.push(Buffer.from(chunk)));
      req.on("end",()=>{
        const query=JSON.parse(Buffer.concat(chunks).toString("utf8")).structuredQuery;
        assert.deepEqual(query.from,[{collectionId:"libraryChanges"}]);
        assert.equal(query.where.fieldFilter.field.fieldPath,"field");
        assert.equal(query.where.fieldFilter.op,"IN");
        const fields=query.where.fieldFilter.value.arrayValue.values.map((v:{stringValue:string})=>v.stringValue);
        assert.deepEqual(fields,["folderName","folderParent","folderDeleted"]);
        const candidates=fullPublication?[...db.values()].filter(d=>d.name.includes("/libraryChanges/")):categoryDocs;
        const rows=candidates.filter(d=>fields.includes((d.fields.field as {stringValue:string})?.stringValue));
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(rows.map(document=>({document}))));
      });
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
    const provider=()=>"adapter-test-token";
    const commonJob={title:"Synthetic BBC publication",category:null,media_path:mediaPath,subtitle_path:subtitlePath,learning_content_path:learningPath,media_hash:digest(media),subtitle_hash:digest(subtitle),learning_content_hash:digest(learning),quality_review_status:"PASSED"};
    const candidate=unified?await prepareAudioContentCandidate({...commonJob,content_identity:unified.identity,checkpoint_json:JSON.stringify({content_identity:unified.identity})},fixtureRoot):null;
    if(candidate){assert.equal(candidate.publicationAuthorized,false);assert.equal(candidate.ref.materialId,materialId);}
    const publish=(category:string|null=null,decision?:unknown,requireCategory=false,requireReadOnlyAtomicCategorySnapshot=false,contentCandidate?:import("./bbc-firebase-sync.js").BbcPublicationContext["contentCandidate"])=>{
      // These are explicitly synthetic reviews in an isolated HTTP adapter test.
      const job={...commonJob,category,checkpoint_json:JSON.stringify({quality_gate:{subtitle_reviewed:true,learning_reviewed:true,content_validation:true,...(unified?{native_validation:true}:{})},category_resolution:decision,...(unified?{content_identity:unified.identity,content_publication_manifest_sha256:candidate!.manifestSha256}:{})})};
      const context={
        target:{project:"adapter-test-project",bucket:"adapter-test-bucket",uid,firestoreBase:base,storageBase:base,storageUploadBase:base},
        requireCategory,requireReadOnlyAtomicCategorySnapshot,...(contentCandidate?{contentCandidate}:{}),
        publisherIdentity:{service:"adapter-test",publication_id:"adapter-test-publication",generation:1},
        credentialProvider:provider,artifactProvider:{root:fixtureRoot,resolve:async()=>({media_path:mediaPath,subtitle_path:subtitlePath,learning_content_path:learningPath})}
      };
      return unified?publishContentArtifacts({...job,content_identity:unified.identity},context):publishBbcArtifacts({...job,video_id:videoId},context);
    };
    existingIdentity = true;
    await assert.rejects(publish(), /BBC_FIREBASE_MATERIAL_IDENTITY_CONFLICT/);
    assert.equal(Boolean(uploadUrl), false, "Conflicting canonical material is rejected before Storage upload");
    existingIdentity = false;
    await assert.rejects(publish(null,undefined,true),/CATEGORY_REQUIRED/);
    assert.equal(Boolean(uploadUrl),false);
    categoryDocs=[folderRow("folderName","root","英文學習")];
    await assert.rejects(publish("國際新聞"), /BBC_FIREBASE_CATEGORY_TARGET_INVALID/);
    assert.equal(Boolean(uploadUrl),false,"Unresolved category must fail before Storage upload");
    categoryDocs.push(folderRow("folderName","international","國際局勢與戰爭"),folderRow("folderParent","international","root"));
    allowGenerationReservation=true;
    await assert.rejects(publish("國際新聞"), /BBC_FIREBASE_HTTP_412/);
    assert.ok(uploadUrl, "Storage upload adapter was reached");
    assert.equal(uploadUrl.searchParams.get("ifGenerationMatch"), "0");
    assert.equal(uploadUrl.searchParams.get("uploadType"), "multipart");
    // Actual publication code, simulated HTTP service: create a folder and its material together.
    fullPublication=true;allowGenerationReservation=false;uploadUrl=undefined;
    for(const row of categoryDocs)db.set(row.name,{...row,updateTime:"2026-01-01T00:00:00Z"});
    const snapshot=bbcCategoryTaxonomy(categoryDocs.map(row=>({id:row.name.split("/").at(-1)!,document:{fields:Object.fromEntries(Object.entries(row.fields).map(([k,v])=>[k,(v as {stringValue:string}).stringValue]))}})),uid);
    const decision={mode:"create",category:"語言與溝通",taxonomy_hash:snapshot.taxonomy_hash,reason:"現有國際分類不適合本教材的語言與溝通主題"};
    const target={project:"adapter-test-project",bucket:"adapter-test-bucket",uid,firestoreBase:base};
    const beforeTaxonomy=categoryQueries;
    const [tax1,tax2]=await Promise.all([listBbcCategoryTaxonomy(target,provider),listBbcCategoryTaxonomy(target,provider)]);
    assert.deepEqual(tax1,tax2);
    await listBbcCategoryTaxonomy(target,provider);
    assert.equal(categoryQueries-beforeTaxonomy,1,"advisory cache coalesces concurrent calls and caches completed query");
    tax1.categories.push("mutated");
    assert.deepEqual(await listBbcCategoryTaxonomy(target,provider),tax2,"caller mutation cannot corrupt cached taxonomy");
    await listBbcCategoryTaxonomy(target,()=>"adapter-test-token");
    assert.equal(categoryQueries-beforeTaxonomy,2,"different credential provider must not share a cache");
    // V3 taxonomy endpoint uses the four projected partitions, not runQuery.
    const prefix="projects/adapter-test-project/databases/(default)/documents/users/"+uid+"/";
    const put=(path:string,fields:Record<string,unknown>)=>db.set(prefix+path,{name:prefix+path,fields,updateTime:"2026-01-01T00:00:00Z"});
    const encode=(v:any):any=>v===null?{nullValue:null}:typeof v==="number"?{integerValue:String(v)}:typeof v==="boolean"?{booleanValue:v}:typeof v==="string"?{stringValue:v}:Array.isArray(v)?{arrayValue:{values:v.map(encode)}}:{mapValue:{fields:Object.fromEntries(Object.entries(v).map(([k,val])=>[k,encode(val)]))}};
    const putEncoded=(path:string,fields:Record<string,unknown>)=>put(path,encode(fields).mapValue.fields);
    putEncoded("syncV3/manifest",{protocolVersion:3,status:"ACTIVE"});
    putEncoded("syncV3/catalogState",{protocolVersion:3,domain:"catalog",ready:true,generation:4,revision:9,retentionFloor:0,snapshotGeneration:4,partitionCount:4});
    const folderRecords=[{id:"root",name:tax2.root,parentId:null},{id:"international",name:tax2.categories[0],parentId:"root"}];
    for(let i=0;i<4;i++){
      const folders=folderRecords.filter(f=>createHash("sha256").update("folders\n"+f.id).digest().readUInt32BE(0)%4===i);
      putEncoded("syncV3/catalogState/snapshots/g4-p0"+i,{protocolVersion:3,domain:"catalog",generation:4,partitionCount:4,index:i,snapshot:{schemaVersion:1,epoch:4,revision:9,highWater:9,folders,tombstones:[]}});
    }
    const beforeSnapshot=categoryQueries;
    assert.deepEqual(await listBbcCategoryTaxonomy(target,provider,3),tax2);
    assert.equal(categoryQueries,beforeSnapshot,"coherent V3 snapshot requires zero canonical queries");
    db.delete(prefix+"syncV3/catalogState/snapshots/g4-p00");
    const fallbackProvider=()=>"adapter-test-token";
    assert.deepEqual(await listBbcCategoryTaxonomy(target,fallbackProvider,3),tax2);
    assert.equal(categoryQueries,beforeSnapshot+1,"missing partition falls back to canonical query");
    for(const key of db.keys())if(key.includes("/syncV3/"))db.delete(key);
    const beforePublication=categoryQueries;
    await assert.rejects(listBbcCategoryTaxonomy(target,provider,3,true),/CATEGORY_SNAPSHOT_REQUIRED/);
    await assert.rejects(publish(decision.category,decision,true,true),/CATEGORY_SNAPSHOT_REQUIRED/);
    assert.equal(categoryQueries,beforePublication,"strict atomic mode never uses fallback taxonomy query");
    let shadow:ReturnType<typeof import("../publisher/content-candidate.js").prepareContentCandidate>|undefined;
    await assert.rejects(publish(decision.category,decision,false,false,{
      ref:{scope:"platform",ownerId:null,materialId,releaseId},
      accept:()=>{throw Error("unexpected shadow callback");}
    }),/CONTENT_SHADOW_SCOPE_MISMATCH/);
    assert.equal(categoryQueries,beforePublication,"wrong scope must fail before catalog query");
    const first=await publish(decision.category,decision,false,false,{
      ref:{scope:"private",ownerId:uid,materialId,releaseId},
      accept:candidate=>{shadow=candidate;}
    });
    assert.ok(shadow,"actual Publisher core emitted a content candidate");
    const manifest=JSON.parse(shadow.manifestJson);
    assert.equal(digest(Buffer.from(shadow.manifestJson)),shadow.manifestSha256);
    assert.equal(digest(Buffer.from(shadow.indexJson)),shadow.indexSha256);
    assert.equal(manifest.scope,"private");
    assert.equal(manifest.ownerId,uid);
    assert.equal(manifest.artifacts.find((a:{kind:string})=>a.kind==="audio").sha256,digest(media));
    assert.equal(manifest.artifacts.find((a:{kind:string})=>a.kind==="transcript").sha256,digest(subtitle));
    assert.equal(manifest.artifacts.find((a:{kind:string})=>a.kind==="learning").sha256,canonicalLearning.sha256);
    assert.ok(JSON.parse(shadow.indexJson).postings.length>0);
    console.log("PUBLISHER_SHADOW_CONTRACT_PASS");
    assert.equal(categoryQueries-beforePublication,2,"publication always has canonical planning and readback queries");
    const afterCreation=categoryQueries;
    const refreshed=await listBbcCategoryTaxonomy(target,provider);
    assert.equal(categoryQueries-afterCreation,1,"successful folder creation invalidates advisory taxonomy");
    assert.ok(refreshed.categories.includes(decision.category));
    assert.equal(first.readback.learning_content,canonicalLearning.sha256);
    assert.equal(first.readback.reviewed_learning_content,digest(learning));
    assert.equal(first.readback.learning_document_id,canonicalLearning.documentId);
    const currentLearning=[...db.values()].find(d=>d.name.endsWith("/learningDocuments/current"))!;
    assert.equal((currentLearning.fields.sha256 as any).stringValue,canonicalLearning.sha256);
    assert.equal((currentLearning.fields.documentId as any).stringValue,canonicalLearning.documentId);
    assert.equal(first.firebase_sync_status,"VERIFIED");assert.deepEqual(first.skipped,["media","subtitle","learning_content"]);assert.deepEqual(first.uploaded,[]);
    assert.equal(uploadUrl,undefined);
    const provision=batches.find(batch=>batch.some(w=>w.update.fields.field?.stringValue==="folderName"))!;
    assert.ok(provision);
    const folder=provision.find(w=>w.update.fields.field?.stringValue==="folderName")!;
    const id=folder.update.fields.entityId.stringValue;
    const parent=provision.find(w=>w.update.fields.field?.stringValue==="folderParent")!;
    const material=provision.find(w=>w.update.fields.field?.stringValue==="materialFolders")!;
    assert.equal(folder.currentDocument.exists,false);assert.equal(parent.currentDocument.exists,false);
    assert.equal(parent.update.fields.entityId.stringValue,id);assert.equal(parent.update.fields.value.stringValue,"root");
    assert.equal(material.update.fields.value.stringValue,JSON.stringify([id]));
    assert.ok(provision.some(w=>w.update.name.endsWith("/materials/"+materialId)));
    const before=batches.filter(batch=>batch.some(w=>w.update.fields.field?.stringValue==="folderName")).length;
    const retry=await publish(decision.category,decision);
    assert.equal(retry.firebase_sync_status,"VERIFIED");
    assert.equal(batches.filter(batch=>batch.some(w=>w.update.fields.field?.stringValue==="folderName")).length,before,"retry must reuse the existing folder");
    assert.equal([...db.values()].filter(row=>(row.fields.field as any)?.stringValue==="folderName"&&(row.fields.value as any)?.stringValue===decision.category).length,1);
    // Fresh isolated simulated state. Another publisher creates the same deterministic folder.
    db.clear();batches.length=0;
    for(const row of categoryDocs)db.set(row.name,{...row,updateTime:"2026-01-01T00:00:00Z"});
    competingFolder=true;
    await assert.rejects(publish(decision.category,decision),/BBC_FIREBASE_HTTP_409/);
    assert.equal([...db.keys()].some(name=>name.endsWith("/materials/"+materialId)),false,"losing batch must not partially publish material");
    assert.equal([...db.values()].filter(row=>(row.fields.field as any)?.stringValue==="folderName"&&(row.fields.value as any)?.stringValue===decision.category).length,1);
    const recovered=await publish(decision.category,decision);
    assert.equal(recovered.firebase_sync_status,"VERIFIED");
    assert.equal([...db.values()].filter(row=>(row.fields.field as any)?.stringValue==="folderName"&&(row.fields.value as any)?.stringValue===decision.category).length,1);
    assert.equal(batches.some(batch=>batch.some(w=>w.update.fields.field?.stringValue==="folderName")),false,"loser reuses winner's folder");
    // Activate the same single-document contract the ELP backend writes.
    const records=[...db.values()].filter(d=>d.name.includes("/libraryChanges/")&&String((d.fields.field as any)?.stringValue).startsWith("folder")).map(d=>{
      const v=Object.fromEntries(Object.entries(d.fields).map(([k,x])=>[k,(x as any).stringValue??Number((x as any).integerValue)]));
      return {...v,ownerId:uid,schemaVersion:1,revision:1,opId:"a".repeat(36)};
    });
    const atomic=atomicCategoryFields(uid,records,1);
    putEncoded("syncV3/categoryTaxonomy",atomic);
    const snapshotKey=prefix+"syncV3/categoryTaxonomy";
    const beforeAtomicQuery=categoryQueries,beforeAtomicRead=snapshotReads,beforeFences=fences;
    const atomicProvider=()=>"adapter-test-token";
    const atomicTaxonomy=await listBbcCategoryTaxonomy(target,atomicProvider,3,true);
    assert.equal(snapshotReads-beforeAtomicRead,1,"cold atomic taxonomy is one document read");
    assert.equal(categoryQueries,beforeAtomicQuery);
    assert.ok(atomicTaxonomy.categories.includes(decision.category));
    const beforePublishReads=snapshotReads;
    const beforeSnapshotTime=db.get(snapshotKey)!.updateTime;
    const existing=await publish(decision.category,decision,true,true);
    assert.equal(existing.firebase_sync_status,"VERIFIED");
    assert.equal(categoryQueries,beforeAtomicQuery,"no full category query for existing folder");
    assert.equal(snapshotReads-beforePublishReads,3,"plan, transactional fence and readback");
    assert.equal(fences-beforeFences,1);
    assert.equal(db.get(snapshotKey)!.updateTime,beforeSnapshotTime,"ordinary publication never rewrites taxonomy");
    const priorRollbacks=rollbacks,priorBatches=batches.length;
    changeBeforeFence=true;
    await assert.rejects(publish(decision.category,decision),/CATEGORY_SNAPSHOT_CHANGED/);
    assert.equal(rollbacks,priorRollbacks+1);
    assert.equal(batches.length,priorBatches,"stale plan cannot commit material changes");
    changeAtCommit=true;
    await assert.rejects(publish(decision.category,decision),/HTTP_409/);
    assert.equal(rollbacks,priorRollbacks+2);
    const newCategory="Language science";
    const newDecision={mode:"create",category:newCategory,taxonomy_hash:atomicTaxonomy.taxonomy_hash,reason:"A genuinely different topic needs its own folder."};
    const beforeDeniedWrites=batches.length;
    await assert.rejects(publish(newCategory,newDecision,true,true),/CATEGORY_SNAPSHOT_READ_ONLY/);
    assert.equal(batches.length,beforeDeniedWrites,"read-only category mode cannot provision or write a category");
    const created=await publish(newCategory,newDecision);
    assert.equal(created.firebase_sync_status,"VERIFIED");
    assert.equal(categoryQueries,beforeAtomicQuery,"new category also avoids full query");
    const latest=db.get(snapshotKey)!;
    const latestFields=Object.fromEntries(Object.entries(latest.fields).map(([k,v])=>[k,(v as any).stringValue??Number((v as any).integerValue)]));
    const decoded=decodeAtomicCategorySnapshot(uid,{fields:latestFields,updateTime:latest.updateTime});
    assert.equal(decoded.revision,2);
    assert.ok(bbcCategoryTaxonomy(decoded.rows,uid).categories.includes(newCategory));
    assert.ok(batches.at(-1)?.some(w=>w.update.name===snapshotKey),"folder source and snapshot share atomic commit");


  } finally {
    await new Promise<void>((resolveClose, rejectClose) => stub.close((error) => error ? rejectClose(error) : resolveClose()));
  }
});


import { resolveBbcCategoryFolder, bbcCategoryTaxonomy, planBbcCategoryFolder, CategoryReadCoalescer, listBbcCategoryTaxonomy, readV3CategoryTaxonomy, atomicCategoryFields, decodeAtomicCategorySnapshot } from "./bbc-firebase-sync.js";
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

test("Automatic categories reuse normalized names, provision deterministically, reject stale snapshots and tombstones",()=>{
  const uid="owner";
  const row=(field:string,id:string,value:string,ownerId=uid)=>({id:field+"_"+id,document:{fields:{ownerId,field,entityId:id,value}}});
  const root=[row("folderName","root","英文學習")];
  const existing=[...root,row("folderName","tech","科技與人工智慧"),row("folderParent","tech","root"),row("folderName","pending","BBC News 待分類"),row("folderParent","pending","root"),row("folderName","foreign","不應顯示","other")];
  const taxonomy=bbcCategoryTaxonomy(existing,uid);
  assert.deepEqual(taxonomy.categories,["BBC News 待分類","科技與人工智慧"]);
  assert.equal(taxonomy.root,"英文學習");
  assert.equal(taxonomy.taxonomy_hash,bbcCategoryTaxonomy([...existing].reverse(),uid).taxonomy_hash);
  const name="語言與溝通";
  const decision={mode:"create",category:name,taxonomy_hash:taxonomy.taxonomy_hash,reason:"現有分類均不適合本教材的核心語言溝通議題"};
  const planned=planBbcCategoryFolder(existing,uid,name,decision);
  assert.equal(planned.provision,true);assert.equal(planned.rootId,"root");assert.match(planned.id,/^bbc_cat_[a-f0-9]{64}$/);
  assert.deepEqual(planBbcCategoryFolder([...existing].reverse(),uid,name,decision),planned);
  const created=[...existing,row("folderName",planned.id,name),row("folderParent",planned.id,"root")];
  assert.deepEqual(planBbcCategoryFolder(created,uid,name,decision),{id:planned.id,name,rootId:"root"});
  const mixed=[...existing,row("folderName","english","ＡＩ  Ethics"),row("folderParent","english","root")];
  assert.equal(planBbcCategoryFolder(mixed,uid,"AI Ethics",null).id,"english");
  assert.throws(()=>planBbcCategoryFolder([...existing,row("folderName","other","藝術"),row("folderParent","other","root")],uid,name,decision),/TAXONOMY_STALE/);
  assert.throws(()=>planBbcCategoryFolder(existing,uid,name,{...decision,reason:"short"}),/DECISION_INVALID/);
  for(const invalid of ["英文學習","a/b","a／b","..",""])assert.throws(()=>planBbcCategoryFolder(existing,uid,invalid,decision),/CATEGORY_INVALID/);
  const deleted=[...created,row("folderDeleted",planned.id,"1")];
  assert.throws(()=>planBbcCategoryFolder(deleted,uid,name,{...decision,taxonomy_hash:bbcCategoryTaxonomy(deleted,uid).taxonomy_hash}),/CATEGORY_ID_CONFLICT/);
  assert.throws(()=>planBbcCategoryFolder([...created,row("folderName","duplicate",name),row("folderParent","duplicate","root")],uid,name,decision),/CATEGORY_TARGET_INVALID/);
  assert.throws(()=>bbcCategoryTaxonomy([...existing,row("folderName","root2","英文學習")],uid),/ROOT_INVALID/);
});


test("publication source metadata is optional, normalized and preserves existing values",async()=>{
  const {publicationSourceMetadata}=await import("./bbc-firebase-sync.js");
  const metadata=publicationSourceMetadata({source_channel_id:"UC16niRr50-MSBwiO3YDb3RA",published_at:"2026-12-06T12:00:00Z"});
  assert.deepEqual(metadata,{sourceChannelId:"UC16niRr50-MSBwiO3YDb3RA",sourceChannelName:"BBC News",publishedAt:"2026-12-06T12:00:00.000Z",publishedAtPrecision:"estimated"});
  assert.deepEqual(publicationSourceMetadata({published_at:"not-a-date"}),{});
  assert.deepEqual(publicationSourceMetadata({published_at:"2026-12-08T00:00:00Z"},{publishedAt:"2026-12-06T12:00:00Z",publishedAtPrecision:"exact"}),{publishedAt:"2026-12-06T12:00:00Z",publishedAtPrecision:"exact"});
});

test("Catalog readback rejects partial publication and inconsistent cursor", async ()=>{
  const {catalogProjectionEvidence}=await import("./bbc-firebase-sync.js");
  const expected={materialId:"bbc_demo",title:"Lesson",assetId:"asset",mediaHash:"a".repeat(64),mediaBytes:100,
    subtitleHash:"b".repeat(64),subtitleBytes:20,learningHash:"c".repeat(64),learningBytes:30,
    documentId:"doc",folderId:"law",rootId:"root",folderName:"Law"};
  const item={id:expected.materialId,displayName:expected.title,assetId:expected.assetId,sha256:expected.mediaHash,
    byteLength:100,folderIds:["law"],subtitleTracks:["en","zh-TW"].map(languageTag=>({
      languageTag,sha256:expected.subtitleHash,byteLength:20,cueProjection:"bilingual"})),
    learningManifest:{documentId:"doc",sha256:expected.learningHash,byteLength:30}};
  const catalog={epoch:1,revision:12,highWater:12,materials:[item],folders:[
    {id:"root",parentId:null},{id:"law",parentId:"root",name:"Law"}]};
  const state={epoch:1,catalogRevision:12,catalogReady:true};
  assert.match(catalogProjectionEvidence(catalog,state,expected)??"",/^[a-f0-9]{64}$/);
  for(const incomplete of [{...item,folderIds:[]},{...item,subtitleTracks:[item.subtitleTracks[0]]},{...item,learningManifest:null}]) {
    assert.equal(catalogProjectionEvidence({...catalog,materials:[incomplete]},state,expected),null);
  }
  assert.equal(catalogProjectionEvidence(catalog,{...state,catalogRevision:13},expected),null);
  assert.equal(catalogProjectionEvidence(catalog,{...state,catalogReady:false},expected),null);
  assert.equal(catalogProjectionEvidence({...catalog,folders:[catalog.folders[0]]},state,expected),null);
});

test("canonical learning publication preserves semantic identity and reviewed source evidence", () => {
  const raw=Buffer.from('{ "z": [2, {"b":"中文","a":1}], "a": true }\n');
  const expected=Buffer.from('{"a":true,"z":[2,{"a":1,"b":"中文"}]}');
  const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
  const result=canonicalLearningPublication(raw,digest(raw));
  assert.deepEqual(result.bytes,expected);
  assert.equal(result.sha256,digest(expected));
  assert.equal(result.documentId,digest(Buffer.from('["learning-document-v1",'+expected.toString("utf8")+']')));
  assert.throws(()=>canonicalLearningPublication(raw,digest(expected)),/REVIEWED_HASHES_REQUIRED/);
  assert.deepEqual(canonicalLearningPublication(expected,digest(expected)),result);
});


test("V3 publication plan routes only changed canonical source writes and fences prior routes",async()=>{
  const uid="fixture-owner",materialId="bbc_demo",inboxId="inbox-demo",payloadHash="a".repeat(64);
  const identity={service:"fixture",publication_id:"pub-demo",generation:2};
  const prior={fields:{protocolVersion:3},updateTime:"2026-12-09T00:00:00.000Z"};
  const readPaths:string[]=[];
  const client={readDoc:async(path:readonly string[])=>{readPaths.push(path.join("/"));return path.at(-1)===createHash("sha256").update("materials/"+materialId).digest("hex")?prior:null;}};
  const writes=[
    {path:["users",uid,"materials",materialId],fields:{materialId},previous:null},
    {path:["users",uid,"materials",materialId,"subtitleTracks","en"],fields:{},previous:null},
    {path:["users",uid,"libraryChanges","materialFolders_"+materialId],fields:{},previous:null},
    {path:["users",uid,"mediaAssets","asset"],fields:{},previous:null},
    {path:["users",uid,"publicationGenerations",materialId],fields:{},previous:null},
  ];
  const plan=await publicationProjectionPlan(client,uid,materialId,identity,inboxId,payloadHash,writes);
  assert.equal(plan.length,4);assert.equal(readPaths.length,3);
  assert.deepEqual(plan[0]?.previous,prior);
  const inbox=plan.at(-1)!;
  assert.equal(inbox.previous,null);assert.equal(inbox.fields.status,"PENDING");
  assert.deepEqual(inbox.fields.sourcePaths,["materials/"+materialId,"materials/"+materialId+"/subtitleTracks/en","libraryChanges/materialFolders_"+materialId]);
  await assert.rejects(publicationProjectionPlan(client,uid,materialId,identity,inboxId,payloadHash,[...writes,
    {path:["users","foreign","materials",materialId],fields:{},previous:null}]),/SCOPE_INVALID/);
});

test("V3 readback requires active manifest, exact inbox identity and coherent partitions",async()=>{
  const uid="fixture-owner",materialId="bbc_demo",inboxId="inbox-demo",payloadHash="a".repeat(64);
  const identity={service:"fixture",publication_id:"pub-demo",generation:2};
  const expected={materialId,title:"Lesson",assetId:"asset",mediaHash:"b".repeat(64),mediaBytes:10,
    subtitleHash:"c".repeat(64),subtitleBytes:5,learningHash:"d".repeat(64),learningBytes:6,documentId:"learning",
    folderId:null,rootId:null,folderName:null};
  const state={protocolVersion:3,domain:"catalog",ready:true,generation:4,revision:1,retentionFloor:0,snapshotGeneration:4,partitionCount:1};
  const docs=new Map<string,Record<string,unknown>>([
    ["syncV3/manifest",{protocolVersion:3,status:"ACTIVE"}],
    ["syncV3/catalogState",state],
    ["publicationProjectionInbox/"+inboxId,{protocolVersion:3,ownerId:uid,inboxId,materialId,publicationId:identity.publication_id,publicationGeneration:2,payloadHash,status:"COMPLETED",projectionGeneration:4,projectionSequence:1}],
    ["syncV3/catalogState/snapshots/g4-p00",{protocolVersion:3,domain:"catalog",generation:4,partitionCount:1,index:0,
      snapshot:{schemaVersion:1,epoch:4,revision:1,highWater:1,folders:[],standaloneSubtitles:[],tombstones:[],
        materials:[{id:materialId,displayName:expected.title,assetId:expected.assetId,sha256:expected.mediaHash,byteLength:10,folderIds:[],
          subtitleTracks:["en","zh-TW"].map(languageTag=>({languageTag,sha256:expected.subtitleHash,byteLength:5,cueProjection:"bilingual"})),
          learningManifest:{documentId:expected.documentId,sha256:expected.learningHash,byteLength:6}}]}}]
  ]);
  const client={readDoc:async(path:readonly string[])=>{const v=docs.get(path.slice(2).join("/"));return v?{fields:v}:null;}};
  const proof=()=>catalogV3ProjectionEvidence(client,uid,expected,identity,inboxId,payloadHash);
  assert.match((await proof())??"",/^[a-f0-9]{64}$/);
  docs.set("syncV3/manifest",{protocolVersion:3,status:"STAGING"});
  await assert.rejects(requireCatalogV3(client,uid),/NOT_ACTIVE/);
  docs.set("syncV3/manifest",{protocolVersion:3,status:"ACTIVE"});
  docs.get("publicationProjectionInbox/"+inboxId)!.status="PENDING";
  assert.equal(await proof(),null);
  docs.get("publicationProjectionInbox/"+inboxId)!.status="COMPLETED";
  docs.get("publicationProjectionInbox/"+inboxId)!.publicationGeneration=1;
  await assert.rejects(proof(),/IDENTITY_MISMATCH/);
});

test("category read coalescer bounds advisory TTL and never caches completed planning reads",async()=>{
  let now=1000,loads=0;
  const c=new CategoryReadCoalescer<number>(()=>now);
  const load=async()=>++loads;
  const [a,b]=await Promise.all([c.read("owner",load,60_000),c.read("owner",load,60_000)]);
  assert.equal(a.value,1);assert.equal(b.value,1);assert.equal(loads,1);
  now+=59_999;assert.equal((await c.read("owner",load,60_000)).value,1);
  now++;assert.equal((await c.read("owner",load,60_000)).value,2);
  assert.equal((await c.read("different-owner",load,60_000)).value,3);
  c.invalidate("owner");assert.equal((await c.read("owner",load,60_000)).value,4);
  const [p1,p2]=await Promise.all([c.read("plan",load),c.read("plan",load)]);
  assert.equal(p1.value,5);assert.equal(p2.value,5);
  assert.equal((await c.read("plan",load)).value,6);
  await assert.rejects(c.read("failure",async()=>{throw new Error("temporary");},60_000),/temporary/);
  assert.equal((await c.read("failure",load,60_000)).value,7);
});
test("invalidated in-flight taxonomy result cannot overwrite the new entry",async()=>{
  const c=new CategoryReadCoalescer<number>();
  let finish!:(value:number)=>void;
  const old=c.read("owner",()=>new Promise<number>(resolve=>{finish=resolve;}),60_000);
  await Promise.resolve();
  c.invalidate("owner");
  assert.equal((await c.read("owner",async()=>2,60_000)).value,2);
  finish(1);assert.equal((await old).value,1);
  assert.equal((await c.read("owner",async()=>3,60_000)).value,2);
});

test("snapshot taxonomy validates partition membership, tombstones and revision fence",async()=>{
  const uid="fixture-owner",root={id:"root",name:"英文學習",parentId:null},child={id:"child",name:"News",parentId:"root"};
  const state={protocolVersion:3,domain:"catalog",ready:true,generation:4,revision:9,retentionFloor:0,snapshotGeneration:4,partitionCount:4};
  const docs=new Map<string,Record<string,unknown>>([["syncV3/manifest",{protocolVersion:3,status:"ACTIVE"}],["syncV3/catalogState",state]]);
  const partition=(id:string)=>createHash("sha256").update("folders\n"+id).digest().readUInt32BE(0)%4;
  for(let i=0;i<4;i++)docs.set("syncV3/catalogState/snapshots/g4-p0"+i,{protocolVersion:3,domain:"catalog",generation:4,partitionCount:4,index:i,snapshot:{schemaVersion:1,epoch:4,revision:9,highWater:9,folders:[root,child].filter(f=>partition(f.id)===i),tombstones:[]}});
  let reads=0,stateReads=0,changed=false;
  const client={readDoc:async(path:readonly string[],mask?:readonly string[])=>{
    reads++;
    const key=path.slice(2).join("/");
    if(key.includes("/snapshots/")){assert.ok(mask?.includes("snapshot.folders"));assert.ok(!mask?.includes("snapshot.materials"));}
    const value=docs.get(key);
    if(key==="syncV3/catalogState"&&++stateReads===2&&changed)return {fields:{...state,revision:10}};
    return value?{fields:structuredClone(value)}:null;
  }};
  const taxonomy=await readV3CategoryTaxonomy(client,uid);
  assert.deepEqual(taxonomy.categories,["News"]);assert.equal(reads,8);
  const canonical=[root,child].flatMap(f=>[{id:"folderName_"+f.id,document:{fields:{ownerId:uid,field:"folderName",entityId:f.id,value:f.name}}},...(f.parentId?[{id:"folderParent_"+f.id,document:{fields:{ownerId:uid,field:"folderParent",entityId:f.id,value:f.parentId}}}]:[])]);
  assert.deepEqual(taxonomy,bbcCategoryTaxonomy(canonical,uid));
  const part=docs.get("syncV3/catalogState/snapshots/g4-p0"+partition(child.id))!;
  const snap=part.snapshot as {folders:unknown[];tombstones:unknown[]};
  snap.tombstones.push({scope:"folders",id:child.id,revision:9});
  await assert.rejects(readV3CategoryTaxonomy(client,uid),/SNAPSHOT_INVALID/);
  snap.tombstones.length=0;
  stateReads=0;changed=true;
  await assert.rejects(readV3CategoryTaxonomy(client,uid),/SNAPSHOT_CHANGED/);
});

test("atomic taxonomy rejects foreign, malformed and duplicate records instead of falling back",()=>{
  const uid="fixture-owner";
  const row={ownerId:uid,schemaVersion:1,field:"folderName",entityId:"root",value:"English",revision:1,opId:"a".repeat(36)};
  const fields=atomicCategoryFields(uid,[row],1);
  assert.equal(decodeAtomicCategorySnapshot(uid,{fields,updateTime:"2026-12-11T00:00:00Z"}).rows.length,1);
  assert.throws(()=>atomicCategoryFields(uid,[row,row],1),/SNAPSHOT_INVALID/);
  assert.throws(()=>atomicCategoryFields(uid,[{...row,ownerId:"foreign"}],1),/SNAPSHOT_INVALID/);
  assert.throws(()=>decodeAtomicCategorySnapshot(uid,{fields:{...fields,recordsJson:"bad"},updateTime:"now"}),/SNAPSHOT_INVALID/);
  assert.throws(()=>decodeAtomicCategorySnapshot(uid,{fields}),/SNAPSHOT_INVALID/);
});

test("platform catalog scope targets platformCatalog/v1, ownerId platform and platform storage prefix",async()=>{
  const {
    targetCatalogScope,
    targetCatalogOwner,
    targetRootSegments,
    targetStoragePrefix,
    requireCatalogV3:requireV3,
    publicationProjectionPlan:projectionPlan,
    readCatalogV3Projection:readV3Projection,
    listBbcCategoryTaxonomy:listTaxonomy,
    atomicCategoryFields:atomicFields,
  }=await import("./bbc-firebase-sync.js");
  const target={project:"elp-test",bucket:"elp-bucket",uid:"legacy-uid",catalogScope:"platform" as const};
  assert.equal(targetCatalogScope(target),"platform");
  assert.equal(targetCatalogOwner(target),"platform");
  assert.deepEqual(targetRootSegments(target),["platformCatalog","v1"]);
  assert.equal(targetStoragePrefix(target),"platform");

  const inboxId="inbox_plat_1",materialId="bbc_plat123",publicationId="pub_plat_1",payloadHash="a".repeat(64);
  const identity={service:"firebase-publisher",publication_id:publicationId,generation:2};
  const taxRows=[
    {ownerId:"platform",schemaVersion:1,field:"folderName",entityId:"root",value:"英文學習",revision:1,opId:"a".repeat(36)},
    {ownerId:"platform",schemaVersion:1,field:"folderName",entityId:"tech",value:"科技與人工智慧",revision:1,opId:"b".repeat(36)},
    {ownerId:"platform",schemaVersion:1,field:"folderParent",entityId:"tech",value:"root",revision:1,opId:"c".repeat(36)},
  ];
  const expected={
    materialId,title:"Shared BBC Report",assetId:"bbc_plat123_asset",mediaHash:"b".repeat(64),mediaBytes:100,
    subtitleHash:"c".repeat(64),subtitleBytes:20,learningHash:"d".repeat(64),learningBytes:30,
    documentId:"doc_1",folderId:"tech",rootId:"root",folderName:"科技與人工智慧",
  };
  const docs=new Map<string,Record<string,unknown>>([
    ["platformCatalog/v1/syncV3/manifest",{protocolVersion:3,status:"ACTIVE"}],
    ["platformCatalog/v1/syncV3/catalogState",{protocolVersion:3,domain:"catalog",ready:true,generation:1,revision:5,retentionFloor:0,snapshotGeneration:1,partitionCount:1}],
    ["platformCatalog/v1/syncV3/categoryTaxonomy",atomicFields("platform",taxRows,1)],
    ["platformCatalog/v1/publicationProjectionInbox/"+inboxId,{protocolVersion:3,ownerId:"platform",inboxId,materialId,publicationId,publicationGeneration:2,payloadHash,status:"COMPLETED",projectionGeneration:1,projectionSequence:5}],
    ["platformCatalog/v1/syncV3/catalogState/snapshots/g1-p00",{
      protocolVersion:3,domain:"catalog",generation:1,partitionCount:1,index:0,
      snapshot:{
        schemaVersion:1,epoch:1,revision:5,highWater:5,standaloneSubtitles:[],tombstones:[],
        folders:[{id:"root",name:"英文學習",parentId:null},{id:"tech",name:"科技與人工智慧",parentId:"root"}],
        materials:[{id:materialId,displayName:expected.title,assetId:expected.assetId,sha256:expected.mediaHash,byteLength:100,folderIds:["tech"],
          subtitleTracks:["en","zh-TW"].map(languageTag=>({languageTag,sha256:expected.subtitleHash,byteLength:20,cueProjection:"bilingual"})),
          learningManifest:{documentId:expected.documentId,sha256:expected.learningHash,byteLength:30}}],
      },
    }],
  ]);
  const readPaths:string[]=[];
  const client={readDoc:async(path:readonly string[])=>{
    const key=path.join("/");
    readPaths.push(key);
    assert.ok(key.startsWith("platformCatalog/v1/"),`Expected platformCatalog/v1 read, got ${key}`);
    const value=docs.get(key);
    return value?{fields:value,updateTime:"2026-12-18T00:00:00Z"}:null;
  }};
  assert.equal((await requireV3(client,target)).revision,5);
  const plan=await projectionPlan(client,target,materialId,identity,inboxId,payloadHash,[
    {path:["platformCatalog","v1","materials",materialId],fields:{ownerId:"platform"},previous:null},
    {path:["platformCatalog","v1","libraryChanges","materialTitle_"+materialId],fields:{ownerId:"platform"},previous:null},
  ]);
  assert.ok(plan.some(w=>w.path.join("/")===`platformCatalog/v1/publicationProjectionInbox/${inboxId}`&&w.fields.ownerId==="platform"));
  assert.ok(plan.some(w=>w.path[0]==="platformCatalog"&&w.path[1]==="v1"&&w.path[2]==="publicationProjectionRoutes"));
  const readback=await readV3Projection(client,target,expected,identity,inboxId,payloadHash);
  assert.ok(readback?.projectionDigest);

  // Verify HTTP listBbcCategoryTaxonomy against platformCatalog/v1 atomic snapshot without reading users/<uid>.
  const baseUrl=(await new Promise<string>(resolve=>{
    const srv=createServer((req,res)=>{
      const url=req.url??"";
      assert.ok(!url.includes("/users/"),`Unexpected user-scoped read: ${url}`);
      if(url.includes("/platformCatalog/v1/syncV3/categoryTaxonomy")){
        const f=atomicFields("platform",taxRows,1);
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({
          name:"projects/elp-test/databases/(default)/documents/platformCatalog/v1/syncV3/categoryTaxonomy",
          updateTime:"2026-12-18T00:00:00Z",
          fields:{schemaVersion:{integerValue:String(f.schemaVersion)},ownerId:{stringValue:f.ownerId},status:{stringValue:f.status},revision:{integerValue:String(f.revision)},recordsJson:{stringValue:f.recordsJson}},
        }));
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0,"127.0.0.1",()=>{
      const addr=srv.address() as {port:number};
      setImmediate(()=>resolve(`http://127.0.0.1:${addr.port}`));
    });
    (globalThis as any).__platTaxSrv=srv;
  }));
  try{
    const tax=await listTaxonomy({...target,firestoreBase:baseUrl},()=>"tok-plat",3,true);
    assert.deepEqual(tax.categories,["科技與人工智慧"]);
  }finally{
    await new Promise<void>(r=>(globalThis as any).__platTaxSrv.close(()=>r()));
  }
  assert.ok(readPaths.length>0);
});
