import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp,mkdir,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { approveProjectRegistration,requestProjectRegistration } from "../../workspace/registry.js";
import { proposeMemory,reviewMemory } from "../decisions.js";
import { readApprovedWorkspace } from "./workspace-binding.js";
import { queryEngineeringMemoryWithShared } from "./shared-query.js";
import { CentralMemoryStore,type Claim,type Grant } from "./central-store.js";
import { createCentralMemoryHandler } from "./central-api.js";
import { bindWorkspace,resolveRepositoryIdentity,type WorkspaceIdentity } from "./repository-identity.js";
import { MemoryCache,SyncFailure,type DeltaTransport,type CacheScope } from "./memory-cache.js";
import { createDeltaTransport } from "./delta-client.js";
const locator={host:"github.com" as const,full_name:"owner/repo"};
const repo=resolveRepositoryIdentity("team_a",locator,{id:"123",full_name:"owner/repo",can_read:true});
const grant=(device:string,reviewer=false):Grant=>({tenant_id:"team_a",device_id:device,account_id:"42",
 enrollment_id:device+"_1",generation:1,repository:repo,access:"write",reviewer,expires_at:400000});
const mac=grant("mac"),win=grant("win"),owner=grant("owner",true);
const claim:Claim={kind:"incident",title:"Idle sync",problem:"Excess reads",decision:"Avoid unnecessary reads",
 changes:"Check due work",verification:"Historical source reviewed",limitations:"Not a current fact",observed_at:"2026-12-01T00:00:00Z",scope:"repository"};
function scope(g:Grant):CacheScope{return {binding:bindWorkspace({device_id:g.device_id,project_id:"p_"+g.device_id,approval_id:"a_"+g.device_id,locator},repo),account_id:g.account_id,enrollment_id:g.enrollment_id,generation:g.generation};}
async function fixture(run:(f:{store:CentralMemoryStore;macCache:MemoryCache;winCache:MemoryCache;dir:string;clock:{wall:number;mono:number};local:{mac:WorkspaceIdentity;win:WorkspaceIdentity};transport:(g:Grant)=>DeltaTransport;add:(title:string)=>string})=>Promise<void>){
 const dir=await mkdtemp(join(tmpdir(),"memory-cache-"));const clock={wall:1000,mono:1000};const store=new CentralMemoryStore(join(dir,"central.db"),()=>clock.wall);
 const local={mac:scope(mac).binding.workspace,win:scope(win).binding.workspace};
 const clocks={wall:()=>clock.wall,mono:()=>clock.mono};
 const macCache=new MemoryCache(join(dir,"mac.db"),scope(mac),async()=>local.mac,clocks);
 const winCache=new MemoryCache(join(dir,"win.db"),scope(win),async()=>local.win,clocks);
 try{
  for(const g of [mac,win,owner])store.installGrant(g);
  const transport=(g:Grant):DeltaTransport=>async req=>{try{return store.changes(g,req.repository_key,req.after,req.limit,req.epoch);}
    catch(e){throw new SyncFailure(e instanceof Error&&e.message==="MEMORY_ACCESS_DENIED"?"denied":"reset_required");}};
  const add=(title:string)=>{const id=store.capture(mac,repo.repository_key,"c_"+title.replace(/ /g,"_"),{...claim,title}).memory_id;
    store.review(owner,repo.repository_key,id,"r_"+title.replace(/ /g,"_"),1,"approve");return id;};
  await run({store,macCache,winCache,dir,clock,local,transport,add});
 }finally{macCache.close();winCache.close();store.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
}
test("two independent caches share approved claims and propagate tombstones",()=>fixture(async f=>{
 const id=f.add("Idle sync");await f.macCache.refresh(f.transport(mac));await f.winCache.refresh(f.transport(win));
 assert.equal((await f.macCache.search("idle")).memories[0]?.memory_id,id);
 assert.equal((await f.winCache.search("idle")).memories[0]?.memory_id,id);
 f.store.review(owner,repo.repository_key,id,"withdraw",2,"withdraw");
 await f.winCache.refresh(f.transport(win));assert.equal((await f.winCache.search("idle")).memories.length,0);
 assert.equal(f.winCache.status().cursor,2);
}));
test("bounded pages persist cursor and restart requires online reauthorization",()=>fixture(async f=>{
 f.add("Idle one");f.add("Idle two");f.add("Idle three");
 assert.deepEqual(await f.winCache.refresh(f.transport(win),1,1),{complete:false,cursor:1,high_water:3});
 await assert.rejects(f.winCache.search("idle"),/DENIED/);
 const restarted=new MemoryCache(join(f.dir,"win.db"),scope(win),async()=>f.local.win,{wall:()=>f.clock.wall,mono:()=>f.clock.mono});
 try{assert.equal(restarted.status().cursor,1);await assert.rejects(restarted.search("idle"),/DENIED/);
  const offsets:number[]=[];await restarted.refresh(async req=>{offsets.push(req.after);return f.transport(win)(req);},1);
  assert.deepEqual(offsets,[1,2]);assert.equal((await restarted.search("idle")).memories.length,3);
  await assert.rejects(f.winCache.search("idle"),/DENIED/);
 }finally{restarted.close();}
}));
test("offline cache expires and is explicitly stale; denial and local grant change invalidate",()=>fixture(async f=>{
 f.add("Idle sync");await f.winCache.refresh(f.transport(win));
 await assert.rejects(f.winCache.refresh(async()=>{throw new SyncFailure("offline");}),/OFFLINE/);
 const cached=await f.winCache.search("idle");assert.equal(cached.offline,true);assert.equal(cached.stale,true);assert.equal(cached.usable_as_current_fact,false);
 f.clock.mono+=300001;await assert.rejects(f.winCache.search("idle"),/DENIED/);
 await f.winCache.refresh(f.transport(win));f.local.win={...f.local.win,approval_id:"changed"};
 await assert.rejects(f.winCache.search("idle"),/DENIED/);
 f.local.win=scope(win).binding.workspace;await f.winCache.refresh(f.transport(win));
 f.store.revokeGrant(win.enrollment_id);await assert.rejects(f.winCache.refresh(f.transport(win)),/DENIED/);
 await assert.rejects(f.winCache.search("idle"),/DENIED/);
}));
test("foreign page, sequence gap, invalid record and partial transaction fail closed",()=>fixture(async f=>{
 f.add("Idle one");f.add("Idle two");
 const page=f.store.changes(win,repo.repository_key);
 for(const bad of [{...page,repository_key:"repo_"+"f".repeat(64)},{...page,next_after:3},
   {...page,events:[page.events[0],{seq:2,type:"tombstone",memory_id:"missing",version:3}]}]){
  await assert.rejects(f.winCache.refresh(async()=>bad),/INVALID/);
  assert.equal(f.winCache.status().cursor,0);await assert.rejects(f.winCache.search("idle"),/DENIED/);
 }
 await f.winCache.refresh(f.transport(win));assert.equal((await f.winCache.search("idle")).memories.length,2);
}));
test("epoch mismatch and high water regression require explicit reset",()=>fixture(async f=>{
 f.add("Idle sync");await f.winCache.refresh(f.transport(win));
 const before=f.winCache.status();
 await assert.rejects(f.winCache.refresh(async()=>({...f.store.changes(win,repo.repository_key,before.cursor),epoch:"different"})),/RESET_REQUIRED/);
 assert.equal(f.winCache.status().cursor,1);await assert.rejects(f.winCache.search("idle"),/DENIED/);
 f.winCache.resetProjection();assert.equal(f.winCache.status().cursor,0);
 await f.winCache.refresh(f.transport(win));assert.equal((await f.winCache.search("idle")).memories.length,1);
 await assert.rejects(f.winCache.refresh(async()=>({...f.store.changes(win,repo.repository_key,1),high_water:0})),/RESET_REQUIRED/);
}));
test("scope change and concurrent invalidation cannot expose an old projection",()=>fixture(async f=>{
 f.add("Idle sync");await f.winCache.refresh(f.transport(win));
 assert.throws(()=>new MemoryCache(join(f.dir,"win.db"),scope(mac),async()=>f.local.mac),/INVALID/);
 assert.throws(()=>f.winCache.assertProject("p_mac","a_mac"),/DENIED/);
 let release:()=>void=()=>{},entered:()=>void=()=>{};
 const gate=new Promise<void>(r=>{release=r;}),start=new Promise<void>(r=>{entered=r;});
 const syncing=f.winCache.refresh(async req=>{entered();await gate;return f.transport(win)(req);});await start;
 f.winCache.invalidate();release();await assert.rejects(syncing,/DENIED/);
 await assert.rejects(f.winCache.search("idle"),/DENIED/);
}));
test("real HTTP delta client sync and server revocation",()=>fixture(async f=>{
 f.add("Idle sync");
 const server=createServer(createCentralMemoryHandler(f.store,async()=>win));
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 try{const addr=server.address();assert.ok(addr&&typeof addr==="object");
  const delta=createDeltaTransport(path=>fetch("http://127.0.0.1:"+addr.port+path,{redirect:"error",signal:AbortSignal.timeout(5000)}));
  await f.winCache.refresh(delta);assert.equal((await f.winCache.search("idle")).memories.length,1);
  f.store.revokeGrant(win.enrollment_id);await assert.rejects(f.winCache.refresh(delta),/DENIED/);
  await assert.rejects(f.winCache.search("idle"),/DENIED/);
 }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
}));

test("existing memory query retains local results and exposes shared history only with explicit opt-in",()=>fixture(async f=>{
 const prior=process.env.CODEPILOT_DATA_DIR;process.env.CODEPILOT_DATA_DIR=join(f.dir,"local-runtime");
 const root=join(f.dir,"query-repo");let cache:MemoryCache|undefined;
 try{
  await mkdir(root);const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{stdio:"ignore"});
  git("init","-q","-b","main");git("remote","add","origin","https://github.com/owner/repo.git");
  await writeFile(join(root,"a.txt"),"Idle sync local fixture");
  git("add",".");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  const project=await approveProjectRegistration((await requestProjectRegistration(root)).request_id);
  const projectId=project.project_id;
  const local=await proposeMemory({project_id:projectId,title:"Idle sync local",body:"Idle sync local fixture",category:"api_fact",source_kind:"file",source_ref:"a.txt",confidence:1,sensitivity:"internal",scope:"project",evidence:[{path:"a.txt"}]});
  await reviewMemory(local.memory_id,"approve");
  const workspace=async()=>(await readApprovedWorkspace("win",projectId)).identity;
  cache=new MemoryCache(join(f.dir,"query-cache.db"),{...scope(win),binding:bindWorkspace(await workspace(),repo)},workspace,{wall:()=>f.clock.wall,mono:()=>f.clock.mono});
  const sharedId=f.add("Idle sync");await cache.refresh(f.transport(win));
  const disabled=await queryEngineeringMemoryWithShared(projectId,"Idle sync",{shared:cache});
  assert.equal(disabled.shared_status,"disabled");assert.equal(disabled.shared,null);
  const combined=await queryEngineeringMemoryWithShared(projectId,"Idle sync",{include_historical:true,shared:cache});
  assert.ok(combined.local.memories.some(m=>m.memory_id===local.memory_id));
  assert.ok(combined.shared?.memories.some(m=>m.memory_id===sharedId&&m.usable_as_current_fact===false));
  assert.ok(!combined.local.memories.some(m=>m.memory_id===sharedId));
  cache.invalidate();
  const unavailable=await queryEngineeringMemoryWithShared(projectId,"Idle sync",{include_historical:true,shared:cache});
  assert.equal(unavailable.shared_status,"unavailable");assert.ok(unavailable.local.memories.some(m=>m.memory_id===local.memory_id));
 }finally{cache?.close();if(prior===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prior;}
}));
