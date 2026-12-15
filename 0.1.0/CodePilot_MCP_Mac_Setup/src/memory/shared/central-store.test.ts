import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import Database from "better-sqlite3";
import { CentralMemoryStore, type Grant, type Claim } from "./central-store.js";
import { createCentralMemoryHandler } from "./central-api.js";
import { resolveRepositoryIdentity } from "./repository-identity.js";
const repo=(tenant="team_a",id="123")=>resolveRepositoryIdentity(tenant,{host:"github.com",full_name:"owner/repo"},{id,full_name:"owner/repo",can_read:true});
const a=repo(),b=repo("team_b"),other=repo("team_a","124");
const grant=(device:string,repository=a,access:"read"|"write"="write",reviewer=false,generation=1):Grant=>({
  tenant_id:repository.tenant_id,device_id:device,account_id:"42",enrollment_id:device+"_"+generation,generation,repository,access,reviewer,expires_at:10000});
const mac=grant("mac"),win=grant("win"),owner=grant("owner",a,"write",true),reader=grant("reader",a,"read"),foreign=grant("foreign",b),fork=grant("fork",other);
const claim:Claim={kind:"incident",title:"Idle sync",problem:"Excess reads",decision:"Avoid unnecessary reads",changes:"Check due work",verification:"Historical source reviewed",limitations:"Not a current fact",observed_at:"2026-12-01T00:00:00Z",scope:"repository"};
async function fixture(run:(store:CentralMemoryStore,path:string,clock:{value:number})=>Promise<void>|void){
  const dir=await mkdtemp(join(tmpdir(),"shared-memory-"));const path=join(dir,"memory.sqlite3"),clock={value:1000};
  const store=new CentralMemoryStore(path,()=>clock.value);
  try{for(const g of [mac,win,owner,reader,foreign,fork])store.installGrant(g);await run(store,path,clock);}
  finally{store.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}
test("same repository deduplicates exact claims; foreign and candidate reads isolated",()=>fixture(store=>{
  const x=store.capture(mac,a.repository_key,"req1",claim),y=store.capture(win,a.repository_key,"req2",claim);
  assert.equal(x.memory_id,y.memory_id);assert.equal(y.duplicate,true);
  assert.deepEqual(store.capture(mac,a.repository_key,"req1",claim),x);
  assert.throws(()=>store.capture(mac,a.repository_key,"req1",{...claim,title:"changed"}),/IDEMPOTENCY_CONFLICT/);
  assert.throws(()=>store.get(win,a.repository_key,x.memory_id),/NOT_FOUND/);
  assert.throws(()=>store.get(foreign,a.repository_key,x.memory_id),/ACCESS_DENIED/);
  assert.throws(()=>store.get(fork,other.repository_key,x.memory_id),/NOT_FOUND/);
  assert.throws(()=>store.capture(reader,a.repository_key,"r1",claim),/ACCESS_DENIED/);
  assert.equal(store.changes(win,a.repository_key).high_water,0);
  assert.equal(store.candidates(owner,a.repository_key).items.length,1);
}));
test("review is CAS guarded, journal paginated, tombstone does not resurrect",()=>fixture(store=>{
  const x=store.capture(mac,a.repository_key,"req1",claim);
  assert.throws(()=>store.review(mac,a.repository_key,x.memory_id,"rev",1,"approve"),/ACCESS_DENIED/);
  const r=store.review(owner,a.repository_key,x.memory_id,"rev",1,"approve");
  assert.deepEqual(store.review(owner,a.repository_key,x.memory_id,"rev",1,"approve"),r);
  assert.throws(()=>store.review(owner,a.repository_key,x.memory_id,"stale",1,"withdraw"),/VERSION_CONFLICT/);
  assert.equal(store.get(reader,a.repository_key,x.memory_id).usable_as_current_fact,false);
  store.review(owner,a.repository_key,x.memory_id,"withdraw",2,"withdraw");
  const page=store.changes(win,a.repository_key,0,1);
  assert.equal(page.high_water,2);assert.equal(page.next_after,1);assert.equal(page.has_more,true);
  assert.deepEqual(store.changes(win,a.repository_key,1,1).events,[{seq:2,type:"tombstone",memory_id:x.memory_id,version:3}]);
  assert.throws(()=>store.changes(win,a.repository_key,3),/CURSOR_INVALID/);
  assert.equal(store.capture(win,a.repository_key,"replay",claim).memory_id,x.memory_id);
  assert.throws(()=>store.get(reader,a.repository_key,x.memory_id),/NOT_FOUND/);
  assert.throws(()=>store.review(owner,a.repository_key,x.memory_id,"resurrect",3,"approve"),/INVALID_TRANSITION/);
}));
test("durable grants and events survive a second connection; revocation fences operations",()=>fixture((store,path,clock)=>{
  const x=store.capture(mac,a.repository_key,"req1",claim);store.review(owner,a.repository_key,x.memory_id,"approve",1,"approve");
  const second=new CentralMemoryStore(path,()=>clock.value);
  try{
    assert.equal(second.changes(win,a.repository_key).high_water,1);
    store.revokeGrant(win.enrollment_id);
    assert.throws(()=>second.changes(win,a.repository_key),/ACCESS_DENIED/);
    const next=grant("win",a,"read",false,2);second.installGrant(next);
    assert.equal(store.changes(next,a.repository_key).high_water,1);
    assert.throws(()=>store.installGrant({...win,enrollment_id:"old"}),/GENERATION_STALE/);
    clock.value=10000;assert.throws(()=>second.changes(next,a.repository_key),/ACCESS_DENIED/);
  }finally{second.close();}
}));
test("reject invalid scope, unsafe text and invalid claim shape; rejected candidate stays out of journal",()=>fixture(store=>{
  assert.throws(()=>store.capture(mac,a.repository_key,"a",{...claim,scope:"commit"}),/INVALID_CLAIM/);
  assert.throws(()=>store.capture(mac,a.repository_key,"b",{...claim,problem:"Contact "+"person"+"@"+"example.invalid"}),/INVALID_CLAIM/);
  assert.throws(()=>store.capture(mac,a.repository_key,"c",{...claim,extra:"unknown"} as Claim),/INVALID_CLAIM/);
  const x=store.capture(mac,a.repository_key,"d",{...claim,scope:"commit",commit_sha:"a".repeat(40)});
  store.review(owner,a.repository_key,x.memory_id,"reject",1,"reject");
  assert.equal(store.changes(reader,a.repository_key).high_water,0);
}));
test("refuses unrelated database without creating memory schema",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"other-db-")),path=join(dir,"other.db");const db=new Database(path);db.exec("CREATE TABLE unrelated(id INTEGER)");db.close();
  try{if(process.platform!=="win32"){const {chmod}=await import("node:fs/promises");await chmod(path,0o600);}
    assert.throws(()=>new CentralMemoryStore(path),/SCHEMA_UNSUPPORTED/);
    const check=new Database(path);try{assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),[{name:"unrelated"}]);}finally{check.close();}
  }finally{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
test("real loopback HTTP handler authenticates, validates contracts, never exposes foreign data",()=>fixture(async store=>{
  const server=createServer(createCentralMemoryHandler(store,async req=>{
    // Fixture-only identity switch, never a production authenticator.
    return req.headers["x-fixture-device"]==="mac"?mac:req.headers["x-fixture-device"]==="owner"?owner:req.headers["x-fixture-device"]==="win"?win:null;
  }));
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  try{
    const address=server.address();assert.ok(address&&typeof address==="object");
    const base="http://127.0.0.1:"+address.port+"/v1/repositories/";
    const req=(path:string,device:string,data?:unknown)=>fetch(base+path,{headers:{"x-fixture-device":device,...(data?{"content-type":"application/json"}:{})},...(data?{method:"POST",body:JSON.stringify(data)}:{})});
    assert.equal((await req(a.repository_key+"/changes","none")).status,401);
    assert.equal((await req(b.repository_key+"/changes","mac")).status,403);
    const captured=await req(a.repository_key+"/claims","mac",{request_id:"http1",claim});assert.equal(captured.status,200);
    const {data}=await captured.json() as {data:{memory_id:string}};
    assert.equal((await req(a.repository_key+"/claims/"+data.memory_id,"win")).status,404);
    const approved=await req(a.repository_key+"/claims/"+data.memory_id+"/review","owner",{request_id:"http2",action:"approve",expected_version:1});
    assert.equal(approved.status,200);
    const changes=await req(a.repository_key+"/changes?after=0&limit=1","win");
    assert.equal(changes.status,200);assert.equal((await changes.json() as {data:{high_water:number}}).data.high_water,1);
    assert.equal((await req(a.repository_key+"/changes?after=0&after=1","win")).status,400);
    assert.equal((await req(a.repository_key+"/claims","mac",{request_id:"http3",claim,tenant_id:"team_b"})).status,400);
    assert.equal((await req(a.repository_key+"/claims","mac",{request_id:"huge",claim:{...claim,problem:"x".repeat(17000)}})).status,413);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
}));
