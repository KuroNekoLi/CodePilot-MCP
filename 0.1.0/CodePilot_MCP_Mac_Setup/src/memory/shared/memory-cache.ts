import Database from "better-sqlite3";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { canonicalClaim, type Claim } from "./central-store.js";
import type { WorkspaceIdentity, RepositoryBinding } from "./repository-identity.js";
import { scrubMemoryText } from "../retrieval/redaction.js";

export type CacheScope=Readonly<{binding:RepositoryBinding;account_id:string;enrollment_id:string;generation:number}>;
export type CachedRecord=Readonly<{memory_id:string;repository_key:string;status:"approved";version:number;claim:Claim;historical:true;usable_as_current_fact:false}>;
type Event={seq:number;type:"upsert";record:CachedRecord}|{seq:number;type:"tombstone";memory_id:string;version:number};
type State={cursor:number;epoch:string|null;high_water:number};
export type DeltaRequest=Readonly<{repository_key:string;after:number;limit:number;epoch?:string}>;
export type DeltaTransport=(request:DeltaRequest)=>Promise<unknown>;
export class SyncFailure extends Error {
  constructor(readonly kind:"offline"|"denied"|"invalid"|"reset_required"){super("MEMORY_SYNC_"+kind.toUpperCase());}
}
const APP=0x4d434833,TTL=300000,ID=/^[A-Za-z0-9_-]{1,100}$/,KEY=/^repo_[a-f0-9]{64}$/;
function invalid():never{throw new SyncFailure("invalid");}
function obj(value:unknown):Record<string,unknown>{if(!value||typeof value!=="object"||Array.isArray(value))invalid();return value as Record<string,unknown>;}
function exact(o:Record<string,unknown>,keys:string[]){if(Object.keys(o).length!==keys.length||keys.some(k=>!Object.hasOwn(o,k)))invalid();}
function str(v:unknown,pattern=ID):string{if(typeof v!=="string"||!pattern.test(v))invalid();return v;}
function int(v:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number{if(typeof v!=="number"||!Number.isSafeInteger(v)||v<min||v>max)invalid();return v;}
function parsePage(raw:unknown,repo:string,state:State,limit:number){
  const p=obj(raw);exact(p,["repository_key","epoch","access_valid_for_ms","events","next_after","high_water","has_more"]);
  if(p.repository_key!==repo)invalid();
  const epoch=str(p.epoch),high=int(p.high_water),next=int(p.next_after),ttl=int(p.access_valid_for_ms,1,TTL);
  if(state.epoch!==null&&state.epoch!==epoch)throw new SyncFailure("reset_required");
  if(high<state.high_water||high<state.cursor)throw new SyncFailure("reset_required");
  if(!Array.isArray(p.events)||p.events.length>limit||next!==state.cursor+p.events.length||next>high||
     p.has_more!==(next<high)||(next<high&&p.events.length===0))invalid();
  const events:Event[]=p.events.map((raw,i)=>{
    const e=obj(raw),seq=int(e.seq,1);if(seq!==state.cursor+i+1)invalid();
    if(e.type==="upsert"){
      exact(e,["seq","type","record"]);const r=obj(e.record);exact(r,["memory_id","repository_key","status","version","claim","historical","usable_as_current_fact"]);
      if(r.repository_key!==repo||r.status!=="approved"||r.historical!==true||r.usable_as_current_fact!==false)invalid();
      let claim:Claim;try{claim=canonicalClaim(r.claim as Claim);}catch{invalid();}
      return {seq,type:"upsert",record:{memory_id:str(r.memory_id),repository_key:repo,status:"approved",version:int(r.version,2),claim,historical:true,usable_as_current_fact:false}};
    }
    if(e.type!=="tombstone")invalid();
    exact(e,["seq","type","memory_id","version"]);return {seq,type:"tombstone",memory_id:str(e.memory_id),version:int(e.version,3)};
  });
  return {epoch,high,next,ttl,events,more:next<high};
}
function sameWorkspace(a:WorkspaceIdentity,b:WorkspaceIdentity){
  return a.device_id===b.device_id&&a.project_id===b.project_id&&a.approval_id===b.approval_id&&a.locator.host===b.locator.host&&a.locator.full_name===b.locator.full_name;
}
function scopeKey(s:CacheScope){
  const w=s.binding.workspace,r=s.binding.repository;
  for(const v of [w.device_id,w.project_id,w.approval_id,s.account_id,s.enrollment_id,r.tenant_id])str(v);
  int(s.generation,1);str(r.repository_key,KEY);
  if(w.locator.full_name!==r.full_name||w.locator.host!==r.host)invalid();
  return JSON.stringify([w.device_id,w.project_id,w.approval_id,w.locator.host,w.locator.full_name,r.repository_key,r.tenant_id,s.account_id,s.enrollment_id,s.generation]);
}
export class MemoryCache {
  private readonly db:Database.Database;
  private readonly scopeId:string;
  private readonly repo:string;
  private leaseUntil=0;
  private wallUntil=0;
  private lastOnline=0;
  private leaseCursor=-1;
  private leaseEpoch:string|null=null;
  private syncActive=false;
  private invalidation=0;
  private offline=true;
  // One cache per enrolled workspace. Read leases are process-local, never
  // restored after restart. The on-disk cursor is durable.
  constructor(path:string,private readonly scope:CacheScope,private readonly workspace:()=>Promise<WorkspaceIdentity>,
    private readonly clock:{wall:()=>number;mono:()=>number}={wall:Date.now,mono:()=>performance.now()}){
    this.scope=structuredClone(scope);this.scopeId=scopeKey(this.scope);this.repo=this.scope.binding.repository.repository_key;
    const target=resolve(path);mkdirSync(dirname(target),{recursive:true,mode:0o700});
    try{closeSync(openSync(target,"wx",0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
    for(const file of [target,target+"-wal",target+"-shm"]){
      try{const st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||(process.platform!=="win32"&&(st.mode&0o077)!==0))invalid();}
      catch(e){if(file===target||(e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
    }
    this.db=new Database(target,{timeout:5000});
    try{
      const app=Number(this.db.pragma("application_id",{simple:true})),v=Number(this.db.pragma("user_version",{simple:true}));
      const occupied=Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get());
      if((app===0&&(occupied||v!==0))||(app!==0&&(app!==APP||v!==1)))invalid();
      this.db.pragma("journal_mode = WAL");this.db.pragma("busy_timeout = 5000");this.db.pragma("secure_delete = ON");
      if(app===0)this.db.transaction(()=>{
        this.db.exec("CREATE TABLE cache_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL,epoch TEXT,cursor INTEGER NOT NULL,high_water INTEGER NOT NULL); CREATE TABLE cached_claims (id TEXT PRIMARY KEY,version INTEGER NOT NULL,record_json TEXT);");
        this.db.prepare("INSERT INTO cache_state VALUES(1,?,NULL,0,0)").run(this.scopeId);
        this.db.pragma("application_id = "+APP);this.db.pragma("user_version = 1");
      }).immediate();
      this.state();
    }catch(e){this.db.close();throw e;}
  }
  private state():State{
    const row=this.db.prepare("SELECT scope,epoch,cursor,high_water FROM cache_state WHERE singleton=1").get() as State&{scope:string};
    if(!row||row.scope!==this.scopeId)invalid();return {epoch:row.epoch,cursor:row.cursor,high_water:row.high_water};
  }
  assertProject(projectId:string,approvalId:string){
    if(this.scope.binding.workspace.project_id!==projectId||this.scope.binding.workspace.approval_id!==approvalId)
      throw new SyncFailure("denied");
  }
  status(){const s=this.state();return {...s,repository_key:this.repo,offline:this.offline,readable:this.readable(s)};}
  private readable(s:State){return !this.syncActive&&this.leaseCursor===s.cursor&&this.leaseEpoch===s.epoch&&s.cursor===s.high_water&&
    this.clock.mono()<this.leaseUntil&&this.clock.wall()>=this.lastOnline&&this.clock.wall()<this.wallUntil;}
  invalidate(){this.leaseUntil=0;this.wallUntil=0;this.leaseCursor=-1;this.leaseEpoch=null;this.offline=true;++this.invalidation;}
  close(){this.invalidate();this.db.close();}
  private async checkWorkspace(){
    try{if(!sameWorkspace(this.scope.binding.workspace,await this.workspace()))throw new SyncFailure("denied");}
    catch{this.invalidate();throw new SyncFailure("denied");}
  }
  private apply(before:State,page:ReturnType<typeof parsePage>){
    this.db.transaction(()=>{
      const current=this.state();
      if(JSON.stringify(current)!==JSON.stringify(before))invalid();
      for(const e of page.events){
        const id=e.type==="upsert"?e.record.memory_id:e.memory_id;
        const v=e.type==="upsert"?e.record.version:e.version;
        const old=this.db.prepare("SELECT version,record_json FROM cached_claims WHERE id=?").get(id) as {version:number;record_json:string|null}|undefined;
        if((e.type==="upsert"&&old)||(e.type==="tombstone"&&(!old||old.record_json===null||v!==old.version+1)))invalid();
        this.db.prepare("INSERT INTO cached_claims VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,record_json=excluded.record_json").run(id,v,e.type==="upsert"?JSON.stringify(e.record):null);
      }
      this.db.prepare("UPDATE cache_state SET epoch=?,cursor=?,high_water=? WHERE singleton=1").run(page.epoch,page.next,page.high);
    }).immediate();
  }
  // No automatic rollback/reset on epoch mismatch. An explicit trusted local
  // recovery operation can discard the projection and replay from zero.
  resetProjection(){
    if(this.syncActive)invalid();this.invalidate();
    this.db.transaction(()=>{this.state();this.db.exec("DELETE FROM cached_claims; UPDATE cache_state SET epoch=NULL,cursor=0,high_water=0 WHERE singleton=1");}).immediate();
  }
  async refresh(transport:DeltaTransport,limit=50,maxPages=20){
    int(limit,1,100);int(maxPages,1,100);
    if(this.syncActive)invalid();this.syncActive=true;
    const generation=this.invalidation;
    let applied=false;
    try{
      await this.checkWorkspace();
      for(let i=0;i<maxPages;i++){
        const before=this.state(),startMono=this.clock.mono(),startWall=this.clock.wall();
        const raw=await transport({repository_key:this.repo,after:before.cursor,limit,...(before.epoch?{epoch:before.epoch}:{})});
        await this.checkWorkspace();
        if(generation!==this.invalidation)throw new SyncFailure("denied");
        const page=parsePage(raw,this.repo,before,limit);
        if(page.events.length||before.epoch!==page.epoch||before.high_water!==page.high){
          this.apply(before,page);applied=true;this.leaseCursor=-1;
        }
        if(!page.more){
          const remaining=Math.min(page.ttl-(this.clock.mono()-startMono),page.ttl-(this.clock.wall()-startWall));
          if(remaining<=0||this.clock.wall()<startWall)throw new SyncFailure("denied");
          this.leaseUntil=this.clock.mono()+remaining;this.wallUntil=this.clock.wall()+remaining;
          this.lastOnline=this.clock.wall();this.leaseCursor=page.next;this.leaseEpoch=page.epoch;this.offline=false;
          return {complete:true,cursor:page.next,high_water:page.high};
        }
      }
      this.invalidate();const state=this.state();return {complete:false,cursor:state.cursor,high_water:state.high_water};
    }catch(e){
      const error=e instanceof SyncFailure?e:new SyncFailure("invalid");
      if(error.kind!=="offline"||applied)this.invalidate();
      else this.offline=true;
      throw error;
    }finally{this.syncActive=false;}
  }
  async search(query:string,limit=10){
    if(typeof query!=="string"||!query.trim()||query.length>500||scrubMemoryText(query)!==query)invalid();
    int(limit,1,20);await this.checkWorkspace();
    const generation=this.invalidation;
    const result=this.db.transaction(()=>{
      const s=this.state();if(!this.readable(s))throw new SyncFailure("denied");
      const normalized=query.normalize("NFKC").toLowerCase().trim();
      // Exact substring fallback; shared results remain a distinct historical
      // group instead of changing the legacy lexical/semantic ranking.
      const rows=this.db.prepare("SELECT record_json FROM cached_claims WHERE record_json IS NOT NULL AND instr(lower(record_json),?)>0 ORDER BY id LIMIT ?").all(normalized,limit) as {record_json:string}[];
      return {repository_key:this.repo,memories:rows.map(r=>JSON.parse(r.record_json) as CachedRecord),cursor:s.cursor,
        epoch:s.epoch,cached:true,stale:true,offline:this.offline,historical:true,usable_as_current_fact:false};
    })();
    await this.checkWorkspace();
    if(generation!==this.invalidation||!this.readable(this.state())||this.state().cursor!==result.cursor||this.state().epoch!==result.epoch)throw new SyncFailure("denied");
    return result;
  }
}
