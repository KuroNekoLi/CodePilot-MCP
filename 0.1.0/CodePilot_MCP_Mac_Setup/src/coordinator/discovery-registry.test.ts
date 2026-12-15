import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {randomBytes} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {initDiscoveryRegistry,readDiscoveryRegistry,updateDiscoveryRegistry,previewDiscovery,type DiscoveryCandidate} from "./discovery-registry.js";
import {createCoordinatorServer} from "./server.js";
import {previewYoutubeSourcesRemote,type RemoteConfig} from "./bbc-client.js";
import {openCoordinatorDatabase} from "./store.js";

const now=Date.parse("2026-12-15T08:00:00Z");
const stamp=new Date(now).toISOString();
function entry(sourceId:string,n:number,extra:Partial<DiscoveryCandidate>={}):DiscoveryCandidate{return {sourceId,externalId:"Video"+String(n).padStart(6,"0"),title:"News report "+n,publishedAt:stamp,...extra};}
test("registry defaults cover fourteen distinct channels plus RSS and original, and edits survive restart",()=>{
 const dir=mkdtempSync(join(tmpdir(),"discovery-registry-")),path=join(dir,"db.sqlite");
 let db=new Database(path);
 try{
  initDiscoveryRegistry(db);
  const r=readDiscoveryRegistry(db);assert.equal(r.sources.filter(s=>s.adapter==="youtube").length,14);assert.equal(r.sources.length,16);
  const modified=r.sources.map(s=>s.sourceId==="reuters"?{...s,enabled:false,dailyQuota:1}:s);
  const next=updateDiscoveryRegistry(db,{expectedRevision:1,sources:modified},now);assert.equal(next.revision,2);
  assert.throws(()=>updateDiscoveryRegistry(db,{expectedRevision:1,sources:r.sources}),/REVISION_CONFLICT/);
  assert.throws(()=>updateDiscoveryRegistry(db,{expectedRevision:2,sources:[...modified,modified[0]]}),/DUPLICATE/);
  assert.throws(()=>updateDiscoveryRegistry(db,{expectedRevision:2,sources:modified.map(s=>s.adapter==="youtube"&&s.sourceId==="reuters"?{...s,channelId:"UC"+"a".repeat(22)}:s)}),/IDENTITY_CONFLICT/);
  db.close();db=new Database(path);initDiscoveryRegistry(db);
  assert.equal(readDiscoveryRegistry(db).revision,2);
  assert.equal(readDiscoveryRegistry(db).sources.find(s=>s.sourceId==="reuters")?.enabled,false);
 }finally{if(db.open)db.close();rmSync(dir,{recursive:true,force:true});}
});
test("diversity, exact title/story dedupe, quota, official caption hint, live/date filters and no acquisition",()=>{
 const db=new Database(":memory:");
 try{
  initDiscoveryRegistry(db);const r=readDiscoveryRegistry(db);
  const pool=[
   ...Array.from({length:6},(_,i)=>entry("bbc-news",i+1)),
   entry("cna",7,{captionHint:"official_en"}),entry("dw",8),entry("al-jazeera",9),entry("abc-australia",10),
   entry("reuters",11,{title:"Same story",storyKey:"event-1"}),entry("ap",12,{title:"Different headline",storyKey:"event-1"}),
   entry("wsj",13,{title:"  NEWS REPORT 1!"}),entry("cnn",14,{liveStatus:"is_live"}),
   entry("cnn",15,{publishedAt:"2026-12-14T15:59:59Z"}),entry("cnn",16,{publishedAt:null}),entry("cnn",17,{publishedAt:"2026-12-16T00:00:00Z"}),
   entry("bbc-learning",18),entry("voa-learning",19,{publishedAt:"2024-12-25T00:00:00Z"}),entry("reuters",20,{title:"GRAPHIC CONTENT: graphic footage"}),
  ];
  const result=previewDiscovery(r,{revision:r.revision,limit:20,candidates:pool,todayOnly:true},now);
  assert.ok(result.counts.regions>=4);assert.ok(result.counts.publishers>=6);
  assert.equal(result.selected.filter(c=>c.sourceId==="bbc-news").length<=2,true);
  assert.equal(result.selected.filter(c=>c.storyKey==="event-1").length,1);
  assert.equal(result.selected.filter(c=>c.externalId==="Video000014").length,0);
  assert.equal(result.excluded.date,4);assert.equal(result.excluded.graphic_title,1);assert.ok((result.excluded.duplicate??0)>=1);
  assert.equal(result.selected[0]?.sourceId,"cna");
  assert.ok(result.selected.every(c=>!c.acquisitionAuthorized&&!c.publicationAuthorized));
  assert.deepEqual(previewDiscovery(r,{revision:r.revision,limit:20,candidates:[...pool].reverse(),todayOnly:true},now).selected,result.selected);
  assert.throws(()=>previewDiscovery(r,{revision:0,limit:1,candidates:[]},now));
  const beginner=previewDiscovery(r,{revision:1,limit:10,candidates:pool,targetLevel:"A1"},now);
  assert.ok(beginner.selected.some(c=>c.sourceId==="voa-learning"));assert.ok(beginner.selected.every(c=>["bbc-learning","voa-learning"].includes(c.sourceId)));
 }finally{db.close();}
});
test("authenticated HTTP preview reads dynamic registry and does not enqueue any new media",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"source-discovery-http-")),path=join(dir,"db.sqlite"),admin=randomBytes(32).toString("hex");
 const server=createCoordinatorServer({databasePath:path,artifactDirectory:join(dir,"artifacts"),adminToken:admin});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 try{
  const a=server.address();assert.ok(a&&typeof a!=="string");
  const baseUrl="http://127.0.0.1:"+a.port,adminUrl=baseUrl+"/api/v1/admin/discovery-registry",headers={"x-coordinator-admin-token":admin,"content-type":"application/json"};
  assert.equal((await fetch(adminUrl)).status,401);
  const r=await fetch(adminUrl,{headers}).then(x=>x.json()) as {revision:number;sources:any[]};
  const worker=await fetch(baseUrl+"/api/v1/admin/workers",{method:"POST",headers:{...headers,"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify({worker_id:"discovery-test",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["bbc.pipeline"]})});
  assert.equal(worker.status,201);const issued=await worker.json() as any;
  const remote:RemoteConfig={baseUrl,workerId:"discovery-test",token:issued.token,timeoutMs:30000};
  const update=await fetch(adminUrl,{method:"PUT",headers,body:JSON.stringify({expectedRevision:r.revision,sources:r.sources.map(s=>s.sourceId==="reuters"?{...s,enabled:false}:s)})});assert.equal(update.status,200);
  assert.equal((await fetch(adminUrl,{method:"PUT",headers,body:JSON.stringify({expectedRevision:r.revision,sources:r.sources})})).status,409);
  const seen:string[]=[];
  const result=await previewYoutubeSourcesRemote(remote,{sourceIds:["cna","dw","abc-australia"],perChannel:1},channel=>{
   seen.push(channel.name);return {raw_count:1,entries:[{id:"Video"+String(seen.length).padStart(6,"0"),title:channel.name+" fixture",source_url:"https://www.youtube.com/",source_channel_id:channel.id,published_at:new Date().toISOString()}]};
  });
  assert.equal(seen.length,3);assert.equal((result.selected as unknown[]).length,3);
  await assert.rejects(()=>previewYoutubeSourcesRemote(remote,{sourceIds:["reuters"]}),/DISCOVERY_SOURCE_INVALID/);
  const db=openCoordinatorDatabase(path);try{assert.equal((db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get() as {n:number}).n,0);}finally{db.close();}
 }finally{await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
