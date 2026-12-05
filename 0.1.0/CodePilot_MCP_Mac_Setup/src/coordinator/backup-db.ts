import Database from "better-sqlite3";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const source=resolve(process.env.WORKFLOW_COORDINATOR_DATA_DIR??".workflow-coordinator-data","coordinator.sqlite3");
const target=resolve(process.argv[2]??"");
if(!process.argv[2]||source===target)throw new Error("COORDINATOR_BACKUP_TARGET_REQUIRED");
mkdirSync(dirname(target),{recursive:true,mode:0o700});
const db=new Database(source,{readonly:true,fileMustExist:true});
try{
  await db.backup(target);
  if(process.platform!=="win32")chmodSync(target,0o600);
  console.log(JSON.stringify({database_backup:target,consistent:true,created_at:new Date().toISOString()}));
}finally{db.close();}
