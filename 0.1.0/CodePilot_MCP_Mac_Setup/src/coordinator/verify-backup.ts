import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const dbPath=resolve(process.argv[2]??""),artifactRoot=process.argv[3]?resolve(process.argv[3]):null;
if(!process.argv[2])throw new Error("COORDINATOR_RESTORE_VERIFY_PATH_REQUIRED");
const db=new Database(dbPath,{readonly:true,fileMustExist:true});
try{
  const integrity=db.pragma("integrity_check") as Array<{integrity_check:string}>;
  if(integrity.length!==1||integrity[0]?.integrity_check!=="ok")throw new Error("COORDINATOR_RESTORE_INTEGRITY_FAILED");
  const expected=db.prepare("SELECT sha256,size_bytes,storage_key FROM coordinator_artifacts").all() as Array<{sha256:string;size_bytes:number;storage_key:string}>;
  let verifiedArtifacts=0;
  if(artifactRoot){
    for(const item of expected){const path=join(artifactRoot,item.storage_key),stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==item.size_bytes)throw new Error("COORDINATOR_RESTORE_ARTIFACT_INVALID");const bytes=await import("node:fs/promises").then(fs=>fs.readFile(path));if(createHash("sha256").update(bytes).digest("hex")!==item.sha256)throw new Error("COORDINATOR_RESTORE_ARTIFACT_HASH_MISMATCH");verifiedArtifacts++;}
    const folders=readdirSync(artifactRoot,{withFileTypes:true});if(folders.some(entry=>entry.isSymbolicLink()))throw new Error("COORDINATOR_RESTORE_SYMLINK_FORBIDDEN");
  }
  console.log(JSON.stringify({database_integrity:"ok",registered_artifacts:expected.length,verified_artifacts:verifiedArtifacts,artifact_hashes_checked:!!artifactRoot}));
}finally{db.close();}
