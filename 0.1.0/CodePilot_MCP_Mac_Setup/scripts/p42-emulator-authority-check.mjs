/** Offline feasibility observations; private documents only. Never register as a Publisher. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dayWindow } from "../dist/coordinator/schedule-policy.js";
import { FirebaseOwnerClient, catalogV3ProjectionEvidence } from "../dist/workflows/bbc-firebase-sync.js";

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
const name = "projects/demo-codepilot-p42/databases/(default)/documents";
const base = "http://127.0.0.1:" + port + "/v1/" + name;
const collection = "p42AuthorityProbe";
const guard = collection + "/" + randomUUID();
const slot = collection + "/" + randomUUID();
const path = () => collection + "/" + randomUUID();
const state = {grantRevision:1, cancelled:false, fence:1, permit:"consumed", manual:false, capacity:1};
const write = (doc, value, updateTime) => ({
  update:{name:name + "/" + doc,fields:{json:{stringValue:JSON.stringify(value)}}},
  currentDocument:updateTime ? {updateTime} : {exists:false},
});
async function commit(writes) {
  const response = await fetch(base + ":commit",{method:"POST",headers:{authorization:"Bearer owner","content-type":"application/json"},
    body:JSON.stringify({writes}),redirect:"error",signal:AbortSignal.timeout(8000)});
  return {status:response.status, value:await response.json()};
}
async function get(doc,owner=true) {
  const response = await fetch(base + "/" + doc,{headers:owner?{authorization:"Bearer owner"}:{},redirect:"error",
    signal:AbortSignal.timeout(8000)});
  return {status:response.status,value:await response.json()};
}
function ns(value) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  assert.ok(m,"expected normalized service timestamp");
  return BigInt(Date.parse(m[1] + "Z")) * 1000000n + BigInt((m[2] ?? "").padEnd(9,"0"));
}
// Sensitivity analysis on the private view. All inputs are exact instants. There is no promotion write.
function visible(t,{due,dayEnd,deadline,lease,permit}) {
  return due <= t && t < dayEnd && t < deadline && t < lease && t < permit;
}
assert.equal((await commit([write(guard,state)])).status,200);
const initial = (await get(guard)).value;
for (const [fact,value] of [["grantRevision",2],["cancelled",true],["fence",2],["permit","revoked"],["manual",true]]) {
  const parked = (await get(guard)).value;
  const changed = {...state,[fact]:value};
  assert.equal((await commit([write(guard,changed,parked.updateTime)])).status,200);
  const candidate = path();
  const stale = await commit([write(guard,state,parked.updateTime),write(candidate,{private:true})]);
  assert.ok([400,409].includes(stale.status),JSON.stringify(stale));
  assert.equal((await get(candidate)).status,404);
  const current = (await get(guard)).value;
  assert.equal((await commit([write(guard,state,current.updateTime)])).status,200);
  console.log(JSON.stringify({case:fact,staleResponse:stale.value.error.status,partialWrites:0}));
}
const last = (await get(guard)).value;
const contestants = [path(),path()];
const results = await Promise.all(contestants.map(id => commit([
  write(guard,{...state,capacity:0},last.updateTime),write(slot,{candidate:id}),write(id,{private:true}),
])));
assert.equal(results.filter(r => r.status === 200).length,1);
const winner = results.findIndex(r => r.status === 200);
const receipt = results[winner].value;
const win = (await get(contestants[winner])).value;
const pointer = (await get(slot)).value;
assert.equal(JSON.parse(pointer.fields.json.stringValue).candidate,contestants[winner]);
assert.equal((await get(contestants[1-winner])).status,404);
assert.equal((await get(contestants[winner],false)).status,403);
assert.equal(initial.name,name + "/" + guard);
const actual = ns(win.createTime);
assert.equal(actual,ns(win.updateTime));
assert.equal(actual,ns(receipt.commitTime));
assert.equal(actual,ns(pointer.createTime));
const bounds = {due:actual - 1n,dayEnd:actual + 9n,deadline:actual + 1n,lease:actual + 2n,permit:actual + 3n};
assert.ok(visible(actual,bounds));
for (const field of ["deadline","lease","permit","dayEnd"]) {
  assert.equal(visible(actual,{...bounds,[field]:actual}),false);
  assert.equal(visible(actual,{...bounds,[field]:actual - 1n}),false);
}
const midnight = BigInt(dayWindow("2026-12-12").deadlineMs) * 1000000n;
const dates = {due:midnight - 100n,dayEnd:midnight,deadline:midnight + 10n,lease:midnight + 10n,permit:midnight + 10n};
assert.equal(visible(midnight - 1n,dates),true);
assert.equal(visible(midnight,dates),false);
console.log(JSON.stringify({case:"two same-version CAS submissions for one private slot",responses:results.map(r=>r.status),
  candidateAndSlot:1,orphanCandidates:0,anonymousKnownId:403,observedCommitTime:receipt.commitTime,
  observedCreateTime:win.createTime,lateView:"hidden",timeMatrix:"inclusive due; exclusive deadline, lease, permit, Taipei midnight",
  timeEvidence:"same sample in this emulator; deadline vectors evaluate a view offline",officialPublications:0}));

// Independently seeded Catalog fixture, disjoint from all private candidates.
const uid = "catalog-fixture", id = "bbc_catalogDemo", inboxId = "p42-inbox";
const identity = {service:"fixture",publication_id:"catalog-only",generation:1};
const payload = "a".repeat(64);
const expected = {materialId:id,title:"Lesson",assetId:"asset",mediaHash:"b".repeat(64),mediaBytes:10,
  subtitleHash:"c".repeat(64),subtitleBytes:5,learningHash:"d".repeat(64),learningBytes:6,documentId:"learning",
  folderId:null,rootId:null,folderName:null};
const statePath = "syncV3/catalogState", inboxPath = "publicationProjectionInbox/" + inboxId;
const inbox = {protocolVersion:3,ownerId:uid,inboxId,materialId:id,publicationId:identity.publication_id,
  publicationGeneration:1,payloadHash:payload,status:"COMPLETED",projectionGeneration:4,projectionSequence:1};
const snapshot = {schemaVersion:1,epoch:4,revision:1,highWater:1,folders:[],standaloneSubtitles:[],tombstones:[],
  materials:[{id,displayName:expected.title,assetId:expected.assetId,sha256:expected.mediaHash,byteLength:10,folderIds:[],
    subtitleTracks:["en","zh-TW"].map(languageTag=>({languageTag,sha256:expected.subtitleHash,byteLength:5,cueProjection:"bilingual"})),
    learningManifest:{documentId:expected.documentId,sha256:expected.learningHash,byteLength:6}}]};
const fsBase = "http://127.0.0.1:" + port;
const cfg = {uid,project:"demo-codepilot-p42",bucket:"demo-codepilot-p42-private",firestoreBase:fsBase};
const localOnly = (url,init) => {
  assert.equal(url.origin,fsBase);
  return fetch(url,{...init,redirect:"error",signal:AbortSignal.timeout(8000)});
};
const seeder = new FirebaseOwnerClient(cfg,"owner",localOnly);
const reader = new FirebaseOwnerClient(cfg,"owner",localOnly);
const catalogPath = key => ["users",uid,...key.split("/")];
const docs = [["syncV3/manifest",{protocolVersion:3,status:"ACTIVE"}],[statePath,
  {protocolVersion:3,domain:"catalog",ready:true,generation:4,revision:1,retentionFloor:0,snapshotGeneration:4,partitionCount:1}],
  [inboxPath,inbox],[statePath+"/snapshots/g4-p00",{protocolVersion:3,domain:"catalog",generation:4,partitionCount:1,index:0,snapshot}]];
await seeder.commitDocuments(docs.map(([key,fields])=>({path:catalogPath(key),previous:null,fields})));
const proof = () => catalogV3ProjectionEvidence({readDoc:reader.readDoc.bind(reader)},uid,expected,identity,inboxId,payload);
assert.match(await proof(),/^[a-f0-9]{64}$/);
const projectionReadCount = reader.readBudget().point_read_attempts;
const previous = await seeder.readDoc(catalogPath(inboxPath));
await seeder.commitDocuments([{path:catalogPath(inboxPath),previous,fields:{...inbox,status:"PENDING"}}]);
assert.equal(await proof(),null);
console.log(JSON.stringify({case:"Catalog V3 projection readback",completed:"digest",pending:null,projectionReadCount,
  readerWrites:0,catalogCredit:0,environment:"emulator with pre-seeded independent Catalog dataset"}));
