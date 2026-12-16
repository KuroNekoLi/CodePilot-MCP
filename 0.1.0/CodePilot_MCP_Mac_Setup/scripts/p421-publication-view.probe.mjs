/** Bounded offline examination. No application entry point, Firebase auth discovery or remote host. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

const [port, nativeReceipt, mediaFile] = process.argv.slice(2);
assert.match(port ?? "", /^[1-9][0-9]{3,4}$/);
assert.ok(Number(port) <= 65535);
const base = "http://127.0.0.1:" + port + "/v1/projects/demo-codepilot-p42/databases/(default)/documents";
const name = base.slice(base.indexOf("/v1/") + 4);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const raw = await readFile(nativeReceipt);
assert.equal(sha(raw),"1f2bc44c9b85d93ae3a1588f1fe86c01df9077e78bbd91fcd75452e0beee351a");
const source = JSON.parse(raw).summaries.find(row => row.route === "ASR").coordinator;
const bytes = await readFile(mediaFile);
const media = source.privateObjects.find(item => item.role === "media");
assert.equal(sha(bytes),media.sha256);
assert.equal(bytes.length,media.sizeBytes);
const fixture = {receipt:source.privateReceiptSha256,media:media.sha256,bytes:media.sizeBytes};
const ctrl = id => "p421Scope/" + id;
const attempt = id => "p421PrivateAttempts/" + id;
let writes = 0, reads = 0;
const pass = (test, details={}) => console.log(JSON.stringify({test,...details}));
async function get(path, anonymous=false) {
  reads++;
  const res = await fetch(base + "/" + path,{headers:anonymous?{}:{authorization:"Bearer owner"},
    redirect:"error",signal:AbortSignal.timeout(8000)});
  if (anonymous) return res.status;
  if (res.status === 404) return null;
  assert.equal(res.status,200,await errorText(res));
  const doc = await res.json();
  assert.equal(doc.name,name+"/"+path);
  return {body:JSON.parse(doc.fields.json.stringValue),created:doc.createTime,version:doc.updateTime};
}
async function errorText(res) { return res.ok ? "" : await res.clone().text(); }
const put = (path,value,version) => ({update:{name:name+"/"+path,fields:{json:{stringValue:JSON.stringify(value)}}},
  currentDocument:version ? {updateTime:version} : {exists:false}});
async function commit(ops) {
  writes++;
  const res = await fetch(base+":commit",{method:"POST",headers:{authorization:"Bearer owner","content-type":"application/json"},
    body:JSON.stringify({writes:ops}),redirect:"error",signal:AbortSignal.timeout(8000)});
  const data = await res.json();
  if (!res.ok) throw Error(data.error.status);
  return data;
}
function nanos(value) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!m) throw Error("INVALID_SERVICE_TIMESTAMP");
  return BigInt(Date.parse(m[1]+"Z"))*1000000n + BigInt((m[2]??"").padEnd(9,"0"));
}
const dayOf = ms => new Date(ms + 28800000).toISOString().slice(0,10);
function dayBounds(date) {
  const start = Date.parse(date+"T00:00:00+08:00");
  return {start,end:start+86400000};
}

// Sole interpretation of immutable decision evidence for this probe. Missing or contradictory evidence retains a hold.
function predicate(doc, expected) {
  if (!doc || doc.created !== doc.version || !isDeepStrictEqual(doc.body,expected)) return {status:"UNKNOWN"};
  const t = nanos(doc.created), {day,due,deadline,leaseUntil,permitUntil} = expected;
  const {start,end} = dayBounds(day);
  const ms = v => BigInt(v)*1000000n;
  if (t < ms(start) || t < ms(due) || t >= ms(end) || t >= ms(deadline) || t >= ms(leaseUntil) || t >= ms(permitUntil))
    return {status:"INVALID"};
  const binding = {scope:expected.scope,publication:expected.id,material:expected.material,day,receipt:expected.fixture.receipt,
    grantRevision:expected.revision,fence:expected.fence,effectTime:doc.created};
  return {status:"VALID",pointer:binding,debit:binding};
}
async function inspect(expected) {
  let doc;
  try { doc = await get(attempt(expected.id)); } catch { return {status:"UNKNOWN"}; }
  return predicate(doc,expected);
}
async function createScope(size=5) {
  const id=randomUUID(), path=ctrl(id);
  const res=await commit([put(path,{revision:1,active:true,cancel:false,manual:false,fence:1,slots:{},materials:{},
    tickets:{},limit:size,catalogRevision:1,readerFence:1})]);
  return {id,path,day:dayOf(Date.parse(res.commitTime))};
}
async function change(s,patch) {
  const g=await get(s.path);
  await commit([put(s.path,{...g.body,...patch},g.version)]);
}
function proposal(s, material, options={}) {
  const day=options.day??s.day, {start,end}=dayBounds(day);
  return {scope:s.id,id:randomUUID(),material,fixture,revision:1,fence:1,day,due:start,deadline:end,
    leaseUntil:end,permitUntil:end,...options};
}
function authorized(g,p) {
  return g.active && !g.cancel && !g.manual && g.revision===p.revision && g.fence===p.fence;
}
async function reserve(s,p) {
  const row=await get(s.path), g=row.body;
  assert.equal(p.scope,s.id);
  if (!authorized(g,p)) throw Error("AUTHORITY");
  if (g.tickets[p.id]) throw Error("PERMIT_ALREADY_CONSUMED");
  for (const [day,ids] of Object.entries(g.slots)) {
    if (day < p.day) for (const id of ids) {
      if ((await inspect(g.tickets[id])).status==="UNKNOWN") throw Error("CARRY");
    }
  }
  const prior=g.materials[p.material];
  if (prior && (await inspect(g.tickets[prior])).status!=="INVALID") throw Error("MATERIAL_RESERVED");
  const slots=g.slots[p.day]??[];
  let free=slots.length;
  for (let i=0;i<slots.length;i++) {
    if ((await inspect(g.tickets[slots[i]])).status==="INVALID") { free=i; break; }
  }
  if (free>=g.limit) throw Error("CAPACITY_RESERVED");
  slots[free]=p.id;
  g.slots[p.day]=slots;
  g.materials[p.material]=p.id;
  g.tickets[p.id]=p;
  await commit([put(s.path,g,row.version)]);
  // Only the reserving process receives this one-shot call. Reopening exposes inspect() only.
  let sent=false;
  return async (beforeSend=async()=>{})=>{
    if (sent) throw Error("PERMIT_ALREADY_CONSUMED");
    sent=true;
    const gate=await get(s.path);
    if (!isDeepStrictEqual(gate.body.tickets[p.id],p) || !authorized(gate.body,p)) throw Error("AUTHORITY");
    await beforeSend();
    // CAS serializes non-time conditions. The private attempt's creation is the model's sole effect point.
    return commit([put(s.path,gate.body,gate.version),put(attempt(p.id),p)]);
  };
}
async function known(s,material) {
  const g=(await get(s.path)).body, id=g.materials[material];
  if (!id) return null;
  const view=await inspect(g.tickets[id]);
  return view.status==="VALID"?view.pointer:null;
}
async function download(s,material) {
  const pointer=await known(s,material);
  return pointer && pointer.receipt===fixture.receipt ? bytes : null;
}
const s=await createScope(1);
const expired=proposal(s,"same-material",{deadline:dayBounds(s.day).start});
const lateSend=await reserve(s,expired);
assert.equal((await inspect(expired)).status,"UNKNOWN");
await assert.rejects(reserve(s,proposal(s,"waiting")),/CAPACITY_RESERVED/);
await lateSend();
const readStart=writes;
assert.equal((await inspect(expired)).status,"INVALID");
assert.equal(writes,readStart);
assert.equal(await known(s,expired.material),null);
assert.equal(await download(s,expired.material),null);
pass("invalid private row is invisible and has no debit");
const good=proposal(s,expired.material);
const send=await reserve(s,good);
await send(); // caller discards commit response
const before=writes, recovered=await inspect(good), replay=await inspect(good);
assert.equal(recovered.status,"VALID");
assert.deepEqual(recovered,replay);
assert.deepEqual(recovered.pointer,recovered.debit);
assert.equal(await get(attempt(good.id),true),403);
assert.equal(sha(await download(s,good.material)),fixture.media);
assert.equal(writes,before);
await assert.rejects(reserve(s,good),/PERMIT_ALREADY_CONSUMED/);
await assert.rejects(reserve(s,proposal(s,good.material)),/MATERIAL_RESERVED/);
await assert.rejects(reserve(s,proposal(s,"different-material")),/CAPACITY_RESERVED/);
pass("invalid slot and material reused; one valid pointer/debit; distinct publication rejected; ACK lost recovered read-only",
  {recoveredAt:recovered.pointer.effectTime,mediaBytes:bytes.length,reconciliationWrites:0});
await change(s,{active:false,revision:2});
assert.deepEqual(await inspect(good),recovered);
pass("subsequent revocation preserves earlier decision");
const bounds=dayBounds(s.day), exact=new Date(bounds.start+3600000).toISOString();
for (const field of ["deadline","leaseUntil","permitUntil"]) {
  const p={...good,[field]:Date.parse(exact)}, row={body:p,created:exact,version:exact};
  assert.equal(predicate(row,p).status,"INVALID");
  const prior=new Date(Date.parse(exact)-1).toISOString().replace("999Z","999999999Z");
  assert.equal(predicate({...row,created:prior,version:prior},p).status,"VALID");
}
pass("strict deadline, lease and permit equality; one nanosecond earlier accepted");
const oldScope=await createScope(1), yesterday=dayOf(dayBounds(oldScope.day).start-1);
const crossed=proposal(oldScope,"cross-day",{day:yesterday});
await (await reserve(oldScope,crossed))();
assert.equal((await inspect(crossed)).status,"INVALID");
await (await reserve(oldScope,proposal(oldScope,"cross-day")))();
pass("cross-day stored attempt is invalid; same material reusable next day");
for (const [scenario,patch] of [["owner revision",{revision:2}],["cancel",{cancel:true}],["stale fence",{fence:2}],
  ["grant revoked",{active:false}],["manual priority",{manual:true}]]) {
  const scope=await createScope(1), p=proposal(scope,"parked"), dispatch=await reserve(scope,p);
  await assert.rejects(dispatch(()=>change(scope,patch)),/FAILED_PRECONDITION|ABORTED/);
  assert.equal((await get(attempt(p.id))),null);
  const n=writes;
  assert.equal((await inspect(p)).status,"UNKNOWN");
  assert.equal(writes,n);
  await assert.rejects(dispatch(),/PERMIT_ALREADY_CONSUMED/);
  pass(scenario+" serialized before candidate; no private create");
}
const held=await createScope(1), never=proposal(held,"unknown");
await reserve(held,never);
await assert.rejects(reserve(held,proposal(held,"another")),/CAPACITY_RESERVED/);
const next=dayOf(dayBounds(held.day).end);
await assert.rejects(reserve(held,proposal(held,"tomorrow",{day:next})),/CARRY/);
assert.equal(await download(held,"unknown"),null);
pass("missing attempt retains possible effect across day; no new permit or download");
const race=await createScope(1), contenders=["one","two"].map(key=>proposal(race,key));
const results=await Promise.allSettled(contenders.map(p=>reserve(race,p)));
assert.equal(results.filter(row=>row.status==="fulfilled").length,1);
for (const row of results) {
  if (row.status==="fulfilled") await row.value();
  else assert.match(row.reason.message,/FAILED_PRECONDITION|ABORTED|CAPACITY_RESERVED/);
}
const views=await Promise.all(contenders.map(p=>known(race,p.material)));
assert.equal(views.filter(Boolean).length,1);
pass("two submitters race for last capacity; one valid material");
const duplicates=await createScope(5);
const first=proposal(duplicates,"one-video");
await (await reserve(duplicates,first))();
const other=proposal(duplicates,first.material,{day:dayOf(dayBounds(duplicates.day).end)});
await assert.rejects(reserve(duplicates,other),/MATERIAL_RESERVED/);
pass("new day, free slots, new publication ID; existing material remains unique");
const verified=await get(race.path);
const sample={revision:verified.body.catalogRevision,readerFence:verified.body.readerFence};
await change(race,{catalogRevision:sample.revision+1});
const proofPath="p421TestProofs/"+randomUUID();
await assert.rejects(commit([put(race.path,verified.body,verified.version),put(proofPath,sample)]),
  /FAILED_PRECONDITION|ABORTED/);
assert.equal(await get(proofPath),null);
pass("I04 old catalog revision cannot linearize a recognition; no credit");
console.log(JSON.stringify({summary:"bounded probe passed",reads,commitsAttempted:writes,realFirebase:false,
  fixture:fixture.receipt,realCatalogCredit:0,modelTime:"service createTime for offline view only"}));
