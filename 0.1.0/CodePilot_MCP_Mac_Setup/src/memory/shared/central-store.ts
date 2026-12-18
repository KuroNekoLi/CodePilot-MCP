import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { scrubMemoryText } from "../retrieval/redaction.js";
import { resolveRepositoryIdentity, type RepositoryIdentity } from "./repository-identity.js";
import { verifyMigrationManifest, type MigrationManifest } from "./migration.js";

const APP_ID=0x4d454d33;
const keyPattern=/^repo_[a-f0-9]{64}$/;
const idPattern=/^[A-Za-z0-9_-]{1,100}$/;
const shaPattern=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hash=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
type Status="candidate"|"approved"|"rejected"|"withdrawn";
export type Principal=Readonly<{tenant_id:string;device_id:string;account_id:string;enrollment_id:string;generation:number}>;
export type Grant=Principal & {repository:RepositoryIdentity;access:"read"|"write";reviewer:boolean;expires_at:number};
export type Claim=Readonly<{kind:"incident"|"architecture_decision"|"implementation"|"verification"|"task_closeout";title:string;
  problem:string;decision:string;changes:string;verification:string;limitations:string;observed_at:string;
  scope:"repository"|"commit";commit_sha?:string}>;
type RecordRow={id:string;repository_key:string;fingerprint:string;claim_json:string;status:Status;version:number;device_id:string;account_id:string};
type GrantRow={tenant_id:string;device_id:string;account_id:string;enrollment_id:string;generation:number;repository_key:string;access:string;reviewer:number;expires_at:number;revoked:number};
function fail(code:string):never{throw Error(code);}
function checkId(value:unknown):asserts value is string{if(typeof value!=="string"||!idPattern.test(value))fail("MEMORY_INVALID_INPUT");}
function integer(value:unknown,min:number,max:number):asserts value is number{if(typeof value!=="number"||!Number.isSafeInteger(value)||value<min||value>max)fail("MEMORY_INVALID_INPUT");}
function clean(value:unknown,max:number):string{
  if(typeof value!=="string"||!value.trim()||value.length>max||scrubMemoryText(value)!==value)fail("MEMORY_INVALID_CLAIM");
  return value.trim();
}
export function canonicalClaim(input:Claim):Claim{
  if(!input||typeof input!=="object"||Array.isArray(input))fail("MEMORY_INVALID_CLAIM");
  const allowed=new Set(["kind","title","problem","decision","changes","verification","limitations","observed_at","scope","commit_sha"]);
  if(Object.keys(input).some(k=>!allowed.has(k)))fail("MEMORY_INVALID_CLAIM");
  if(!["incident","architecture_decision","implementation","verification","task_closeout"].includes(input.kind)||
     !["repository","commit"].includes(input.scope)||typeof input.observed_at!=="string"||
     !Number.isFinite(Date.parse(input.observed_at)))fail("MEMORY_INVALID_CLAIM");
  if(input.scope==="commit"&&(typeof input.commit_sha!=="string"||!shaPattern.test(input.commit_sha)))fail("MEMORY_INVALID_CLAIM");
  if(input.scope==="repository"&&input.commit_sha!==undefined)fail("MEMORY_INVALID_CLAIM");
  return {kind:input.kind,title:clean(input.title,200),problem:clean(input.problem,700),decision:clean(input.decision,700),
    changes:clean(input.changes,700),verification:clean(input.verification,600),limitations:clean(input.limitations,500),
    observed_at:new Date(input.observed_at).toISOString(),scope:input.scope,
    ...(input.commit_sha?{commit_sha:input.commit_sha}:{})};
}
function expose(row:RecordRow){return {memory_id:row.id,repository_key:row.repository_key,status:row.status,version:row.version,
  claim:JSON.parse(row.claim_json) as Claim,historical:true,usable_as_current_fact:false};}
function checkedRepository(repo:RepositoryIdentity){
  const expected=resolveRepositoryIdentity(repo.tenant_id,{host:"github.com",full_name:repo.full_name},
    {id:repo.repository_id,full_name:repo.full_name,can_read:true});
  if(expected.repository_key!==repo.repository_key||repo.provider!=="github"||repo.host!=="github.com")fail("MEMORY_INVALID_REPOSITORY");
}
export class CentralMemoryStore{
  private readonly db:Database.Database;
  constructor(path:string,private readonly now:()=>number=Date.now){
    const target=resolve(path);mkdirSync(dirname(target),{recursive:true,mode:0o700});
    try{closeSync(openSync(target,"wx",0o600));}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
    for(const file of [target,target+"-wal",target+"-shm"]){
      try{const st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)fail("MEMORY_DATABASE_PATH_UNSAFE");
        if(process.platform!=="win32"&&(st.mode&0o077)!==0)fail("MEMORY_DATABASE_PATH_PERMISSIONS");
      }catch(e){if(file===target||(e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
    }
    this.db=new Database(target,{timeout:5000});
    try{
      const app=Number(this.db.pragma("application_id",{simple:true})),version=Number(this.db.pragma("user_version",{simple:true}));
      const occupied=Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get());
      if((app!==0&&app!==APP_ID)||(app===0&&(occupied||version!==0))||version>3||(app===APP_ID&&![1,2,3].includes(version)))
        fail("MEMORY_DATABASE_SCHEMA_UNSUPPORTED");
      this.db.pragma("journal_mode = WAL");this.db.pragma("foreign_keys = ON");this.db.pragma("busy_timeout = 5000");
      if(app===0)this.db.transaction(()=>{
        this.db.exec(`
          CREATE TABLE repositories (repository_key TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, high_water INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE grants (enrollment_id TEXT PRIMARY KEY, repository_key TEXT NOT NULL REFERENCES repositories(repository_key),
            tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, account_id TEXT NOT NULL, generation INTEGER NOT NULL,
            access TEXT NOT NULL CHECK(access IN ('read','write')), reviewer INTEGER NOT NULL CHECK(reviewer IN (0,1)),
            expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)));
          CREATE TABLE claims (id TEXT PRIMARY KEY, repository_key TEXT NOT NULL REFERENCES repositories(repository_key),
            fingerprint TEXT NOT NULL, claim_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('candidate','approved','rejected','withdrawn')),
            version INTEGER NOT NULL, device_id TEXT NOT NULL, account_id TEXT NOT NULL, UNIQUE(repository_key,fingerprint));
          CREATE INDEX candidates_idx ON claims(repository_key,status,id);
          CREATE TABLE journal (repository_key TEXT NOT NULL REFERENCES repositories(repository_key), seq INTEGER NOT NULL,
            memory_id TEXT NOT NULL REFERENCES claims(id), event_json TEXT NOT NULL, PRIMARY KEY(repository_key,seq));
          CREATE TABLE requests (enrollment_id TEXT NOT NULL REFERENCES grants(enrollment_id), request_id TEXT NOT NULL,
            digest TEXT NOT NULL, response_json TEXT NOT NULL, PRIMARY KEY(enrollment_id,request_id));
          CREATE TABLE reviews (review_id TEXT PRIMARY KEY, memory_id TEXT NOT NULL REFERENCES claims(id), enrollment_id TEXT NOT NULL REFERENCES grants(enrollment_id),
            action TEXT NOT NULL, version INTEGER NOT NULL, reviewed_at INTEGER NOT NULL);
        `);
        this.db.pragma("application_id = "+APP_ID);this.db.pragma("user_version = 1");
      }).immediate();
      if(Number(this.db.pragma("user_version",{simple:true}))===1)this.db.transaction(()=>{
        this.db.exec("CREATE TABLE sync_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch TEXT NOT NULL)");
        this.db.prepare("INSERT INTO sync_identity VALUES(1,?)").run(randomUUID());
        this.db.pragma("user_version = 2");
      }).immediate();
      if(Number(this.db.pragma("user_version",{simple:true}))===2)this.db.transaction(()=>{
        this.db.exec(`CREATE TABLE migration_origins (
          repository_key TEXT NOT NULL REFERENCES repositories(repository_key),
          device_id TEXT NOT NULL, project_id TEXT NOT NULL, legacy_memory_id TEXT NOT NULL,
          memory_id TEXT NOT NULL REFERENCES claims(id), origin_json TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
          PRIMARY KEY(repository_key,device_id,project_id,legacy_memory_id));
          CREATE INDEX migration_memory_idx ON migration_origins(repository_key,memory_id);`);
        this.db.pragma("user_version = 3");
      }).immediate();
    }catch(e){this.db.close();throw e;}
  }
  close(){this.db.close();}
  // Trusted server-side operator only. No HTTP route for grant installation.
  // This does not validate a remote OwnerProof or issue a device credential.
  installGrant(grant:Grant):void{
    checkedRepository(grant.repository);
    for(const v of [grant.tenant_id,grant.device_id,grant.account_id,grant.enrollment_id])checkId(v);
    integer(grant.generation,1,Number.MAX_SAFE_INTEGER);integer(grant.expires_at,1,Number.MAX_SAFE_INTEGER);
    if(grant.tenant_id!==grant.repository.tenant_id||!["read","write"].includes(grant.access)||
       typeof grant.reviewer!=="boolean"||grant.expires_at<=this.now()||(grant.reviewer&&grant.access!=="write"))
       fail("MEMORY_INVALID_GRANT");
    this.db.transaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO repositories(repository_key,tenant_id) VALUES(?,?)").run(grant.repository.repository_key,grant.tenant_id);
      const row=this.db.prepare("SELECT tenant_id FROM repositories WHERE repository_key=?").get(grant.repository.repository_key) as {tenant_id:string};
      if(row.tenant_id!==grant.tenant_id)fail("MEMORY_ACCESS_DENIED");
      if(this.db.prepare("SELECT 1 FROM grants WHERE enrollment_id=?").get(grant.enrollment_id))fail("MEMORY_GRANT_EXISTS");
      const previous=this.db.prepare("SELECT MAX(generation) AS generation FROM grants WHERE repository_key=? AND device_id=?").get(grant.repository.repository_key,grant.device_id) as {generation:number|null};
      if(previous.generation!==null&&grant.generation<=previous.generation)fail("MEMORY_GRANT_GENERATION_STALE");
      this.db.prepare("UPDATE grants SET revoked=1 WHERE repository_key=? AND device_id=?").run(grant.repository.repository_key,grant.device_id);
      this.db.prepare("INSERT INTO grants(enrollment_id,repository_key,tenant_id,device_id,account_id,generation,access,reviewer,expires_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(grant.enrollment_id,grant.repository.repository_key,grant.tenant_id,grant.device_id,grant.account_id,grant.generation,grant.access,+grant.reviewer,grant.expires_at);
    }).immediate();
  }
  revokeGrant(enrollmentId:string):void{
    checkId(enrollmentId);
    this.db.transaction(()=>{if(this.db.prepare("UPDATE grants SET revoked=1 WHERE enrollment_id=? AND revoked=0").run(enrollmentId).changes!==1)fail("MEMORY_ACCESS_DENIED");}).immediate();
  }
  private authorize(principal:Principal,repo:string,access:"read"|"write"|"review"):GrantRow{
    if(!principal||!keyPattern.test(repo))fail("MEMORY_ACCESS_DENIED");
    const g=this.db.prepare("SELECT * FROM grants WHERE enrollment_id=? AND repository_key=?").get(principal.enrollment_id,repo) as GrantRow|undefined;
    if(!g||g.revoked||g.expires_at<=this.now()||g.tenant_id!==principal.tenant_id||g.device_id!==principal.device_id||
      g.account_id!==principal.account_id||g.generation!==principal.generation||
      (access!=="read"&&g.access!=="write")||(access==="review"&&!g.reviewer))fail("MEMORY_ACCESS_DENIED");
    return g;
  }
  private replay<T>(g:GrantRow,requestId:string,digest:string,fn:()=>T):T{
    checkId(requestId);
    const existing=this.db.prepare("SELECT digest,response_json FROM requests WHERE enrollment_id=? AND request_id=?").get(g.enrollment_id,requestId) as {digest:string;response_json:string}|undefined;
    if(existing){if(existing.digest!==digest)fail("MEMORY_IDEMPOTENCY_CONFLICT");return JSON.parse(existing.response_json) as T;}
    const result=fn();
    this.db.prepare("INSERT INTO requests VALUES(?,?,?,?)").run(g.enrollment_id,requestId,digest,JSON.stringify(result));return result;
  }
  capture(principal:Principal,repo:string,requestId:string,input:Claim){
    return this.db.transaction(()=>{
      const g=this.authorize(principal,repo,"write"),claim=canonicalClaim(input),fingerprint=hash(claim);
      return this.replay(g,requestId,hash(["capture",repo,fingerprint]),()=>{
        const existing=this.db.prepare("SELECT * FROM claims WHERE repository_key=? AND fingerprint=?").get(repo,fingerprint) as RecordRow|undefined;
        if(existing)return {memory_id:existing.id,duplicate:true,recorded:true};
        const id=randomUUID();
        this.db.prepare("INSERT INTO claims VALUES(?,?,?,?,?,?,?,?)").run(id,repo,fingerprint,JSON.stringify(claim),"candidate",1,g.device_id,g.account_id);
        return {memory_id:id,duplicate:false,recorded:true};
      });
    }).immediate();
  }
  // Trusted operator-only migration entry point, no public HTTP route. An
  // explicit reviewer grant is required. Import is candidate-only and atomic
  // for the selected repository; exact existing claims are never overwritten.
  stageMigration(principal:Principal,repository:RepositoryIdentity,manifest:MigrationManifest){
    checkedRepository(repository);
    const canonical=verifyMigrationManifest(repository,manifest),repo=repository.repository_key;
    return this.db.transaction(()=>{
      const g=this.authorize(principal,repo,"review");
      return canonical.entries.map(({claim,origin})=>{
        const fingerprint=hash(claim),originJson=JSON.stringify(origin);
        const existing=this.db.prepare("SELECT memory_id,origin_json FROM migration_origins WHERE repository_key=? AND device_id=? AND project_id=? AND legacy_memory_id=?")
          .get(repo,origin.device_id,origin.project_id,origin.memory_id) as {memory_id:string;origin_json:string}|undefined;
        if(existing){
          const row=this.row(repo,existing.memory_id);
          if(existing.origin_json!==originJson||row.fingerprint!==fingerprint)fail("MEMORY_MIGRATION_SOURCE_CONFLICT");
          return {legacy_memory_id:origin.memory_id,memory_id:row.id,status:row.status,duplicate:true};
        }
        let row=this.db.prepare("SELECT * FROM claims WHERE repository_key=? AND fingerprint=?").get(repo,fingerprint) as RecordRow|undefined;
        const duplicate=Boolean(row);
        if(!row){
          const id=randomUUID();
          this.db.prepare("INSERT INTO claims VALUES(?,?,?,?,?,?,?,?)").run(id,repo,fingerprint,JSON.stringify(claim),"candidate",1,g.device_id,g.account_id);
          row=this.row(repo,id);
        }
        if(row.status==="rejected"||row.status==="withdrawn")fail("MEMORY_MIGRATION_TERMINAL_CONFLICT");
        this.db.prepare("INSERT INTO migration_origins VALUES(?,?,?,?,?,?,?)")
          .run(repo,origin.device_id,origin.project_id,origin.memory_id,row.id,originJson,canonical.manifest_sha256);
        return {legacy_memory_id:origin.memory_id,memory_id:row.id,status:row.status,duplicate};
      });
    }).immediate();
  }
  migrationReadback(principal:Principal,repo:string,memoryId:string){
    return this.db.transaction(()=>{
      this.authorize(principal,repo,"review");const record=expose(this.row(repo,memoryId));
      const rows=this.db.prepare("SELECT origin_json,manifest_sha256 FROM migration_origins WHERE repository_key=? AND memory_id=? ORDER BY device_id,project_id,legacy_memory_id").all(repo,memoryId) as {origin_json:string;manifest_sha256:string}[];
      return {record,origins:rows.map(row=>({origin:JSON.parse(row.origin_json) as unknown,manifest_sha256:row.manifest_sha256}))};
    }).immediate();
  }
  private row(repo:string,id:string):RecordRow{
    checkId(id);
    const row=this.db.prepare("SELECT * FROM claims WHERE repository_key=? AND id=?").get(repo,id) as RecordRow|undefined;
    if(!row)fail("MEMORY_NOT_FOUND");return row;
  }
  get(principal:Principal,repo:string,id:string){
    return this.db.transaction(()=>{
      const g=this.authorize(principal,repo,"read"),row=this.row(repo,id);
      if(row.status!=="approved"&&!g.reviewer&&(row.device_id!==g.device_id||row.account_id!==g.account_id))fail("MEMORY_NOT_FOUND");
      return expose(row);
    }).immediate();
  }
  candidates(principal:Principal,repo:string,after="",limit=50){
    if(after)checkId(after);integer(limit,1,100);
    return this.db.transaction(()=>{
      this.authorize(principal,repo,"review");
      const rows=this.db.prepare("SELECT * FROM claims WHERE repository_key=? AND status='candidate' AND id>? ORDER BY id LIMIT ?").all(repo,after,limit+1) as RecordRow[];
      const items=rows.slice(0,limit);return {items:items.map(expose),next_after:rows.length>limit?items.at(-1)!.id:null};
    }).immediate();
  }
  review(principal:Principal,repo:string,id:string,requestId:string,expectedVersion:number,action:"approve"|"reject"|"withdraw"){
    checkId(id);integer(expectedVersion,1,Number.MAX_SAFE_INTEGER-1);
    if(!["approve","reject","withdraw"].includes(action))fail("MEMORY_INVALID_INPUT");
    return this.db.transaction(()=>{
      const g=this.authorize(principal,repo,"review");
      return this.replay(g,requestId,hash(["review",repo,id,expectedVersion,action]),()=>{
        const row=this.row(repo,id);
        if(row.version!==expectedVersion)fail("MEMORY_VERSION_CONFLICT");
        if((action==="withdraw"?row.status!=="approved":row.status!=="candidate"))fail("MEMORY_INVALID_TRANSITION");
        const status:Status=action==="approve"?"approved":action==="reject"?"rejected":"withdrawn",version=row.version+1;
        this.db.prepare("UPDATE claims SET status=?,version=? WHERE id=?").run(status,version,id);
        const reviewId=randomUUID();
        this.db.prepare("INSERT INTO reviews VALUES(?,?,?,?,?,?)").run(reviewId,id,g.enrollment_id,action,version,this.now());
        if(status==="approved"||status==="withdrawn"){
          this.db.prepare("UPDATE repositories SET high_water=high_water+1 WHERE repository_key=?").run(repo);
          const {high_water:seq}=this.db.prepare("SELECT high_water FROM repositories WHERE repository_key=?").get(repo) as {high_water:number};
          const event=status==="approved"?{seq,type:"upsert",record:expose({...row,status,version})}:{seq,type:"tombstone",memory_id:id,version};
          this.db.prepare("INSERT INTO journal VALUES(?,?,?,?)").run(repo,seq,id,JSON.stringify(event));
        }
        return {memory_id:id,review_id:reviewId,status,version};
      });
    }).immediate();
  }
  changes(principal:Principal,repo:string,after=0,limit=50,expectedEpoch?:string){
    integer(after,0,Number.MAX_SAFE_INTEGER);integer(limit,1,100);
    return this.db.transaction(()=>{
      const grant=this.authorize(principal,repo,"read");
      const {epoch}=this.db.prepare("SELECT epoch FROM sync_identity WHERE singleton=1").get() as {epoch:string};
      if(expectedEpoch!==undefined&&expectedEpoch!==epoch)fail("MEMORY_EPOCH_MISMATCH");
      const {high_water:highWater}=this.db.prepare("SELECT high_water FROM repositories WHERE repository_key=?").get(repo) as {high_water:number};
      if(after>highWater)fail("MEMORY_CURSOR_INVALID");
      const rows=this.db.prepare("SELECT seq,event_json FROM journal WHERE repository_key=? AND seq>? ORDER BY seq LIMIT ?").all(repo,after,limit) as {seq:number;event_json:string}[];
      const next=rows.at(-1)?.seq??after;
      return {repository_key:repo,epoch,access_valid_for_ms:Math.max(0,Math.min(300000,grant.expires_at-this.now())),events:rows.map(row=>JSON.parse(row.event_json) as unknown),next_after:next,high_water:highWater,has_more:next<highWater};
    }).immediate();
  }
}
