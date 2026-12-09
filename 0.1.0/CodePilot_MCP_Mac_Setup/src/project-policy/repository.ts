import { trustDatabase } from "../trust/store.js";
import { expectedRevisionSchema } from "../security-policy/schema.js";
import { initialProjectPolicy, projectPolicyStateSchema, projectPolicyChangeSchema, type ProjectPolicyState, type ProjectPolicyChange } from "./schema.js";

type OpenDatabase = typeof trustDatabase;
export class ProjectPolicyRepository {
  constructor(private readonly openDatabase: OpenDatabase = trustDatabase) {}
  private withDatabase<T>(op:(db:ReturnType<OpenDatabase>)=>T):T {
    const db=this.openDatabase();
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS development_project_policy (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), data_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS development_project_policy_audit (
          revision INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL,
          scope TEXT NOT NULL, project_id TEXT, check_name TEXT NOT NULL,
          previous_mode TEXT NOT NULL, next_mode TEXT NOT NULL
        ) STRICT;
      `);
      return op(db);
    } finally {db.close();}
  }
  private readState(db:ReturnType<OpenDatabase>):ProjectPolicyState {
    const row=db.prepare("SELECT data_json FROM development_project_policy WHERE singleton=1").get() as {data_json:string}|undefined;
    if(!row)return initialProjectPolicy();
    try{return projectPolicyStateSchema.parse(JSON.parse(row.data_json));}
    catch{throw Error("PROJECT_POLICY_STATE_INVALID");}
  }
  read(){return this.withDatabase(db=>this.readState(db));}
  /** Internal persistence only; an authenticated local owner controller is required for UI integration. */
  update(expectedRevision:number,input:ProjectPolicyChange):ProjectPolicyState {
    expectedRevisionSchema.parse(expectedRevision);
    const change=projectPolicyChangeSchema.parse(input);
    return this.withDatabase(db=>db.transaction(()=>{
      const old=this.readState(db);
      if(old.revision!==expectedRevision)throw Error("PROJECT_POLICY_REVISION_CONFLICT");
      const next=structuredClone(old);
      let previous:string,mode:string;
      if(change.scope==="global"){
        previous=old.global[change.check]?"enabled":"disabled";
        mode=change.enabled?"enabled":"disabled";
        next.global[change.check]=change.enabled;
      }else{
        const overrides=Object.hasOwn(next.projects,change.projectId)?next.projects[change.projectId]!:{};
        previous=overrides[change.check]??"inherit";
        mode=change.mode;
        if(mode==="inherit")delete overrides[change.check];
        else overrides[change.check]=change.mode as "enabled"|"disabled";
        if(Object.keys(overrides).length===0)delete next.projects[change.projectId];
        else Object.defineProperty(next.projects,change.projectId,{value:overrides,enumerable:true,writable:true,configurable:true});
      }
      if(previous===mode)return old;
      next.revision++;
      const checked=projectPolicyStateSchema.parse(next);
      db.prepare("INSERT INTO development_project_policy VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET data_json=excluded.data_json").run(JSON.stringify(checked));
      db.prepare("INSERT INTO development_project_policy_audit VALUES(?,?,?,?,?,?,?)").run(checked.revision,new Date().toISOString(),change.scope,change.scope==="project"?change.projectId:null,change.check,previous,mode);
      return checked;
    }).immediate());
  }
  audit(limit=100){
    if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw Error("PROJECT_POLICY_AUDIT_LIMIT_INVALID");
    return this.withDatabase(db=>db.prepare("SELECT revision,occurred_at,scope,project_id,check_name,previous_mode,next_mode FROM development_project_policy_audit ORDER BY revision DESC LIMIT ?").all(limit));
  }
}
