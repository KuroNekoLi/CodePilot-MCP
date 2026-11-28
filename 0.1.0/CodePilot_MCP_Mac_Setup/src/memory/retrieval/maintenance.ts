import Database from "better-sqlite3";
import { open } from "node:fs/promises";
import { z } from "zod";
import { getApprovedProject, requireProjectWriteAccess, resolveProjectFilePath } from "../../workspace/registry.js";
import { getDatabasePath, openDatabase } from "../tasks.js";
import { replaceProjectAliases } from "./aliases.js";
import { lexicalIndexStatus, resetLexicalIndex, syncLexicalIndex } from "./lexical-index.js";
import { scrubMemoryText } from "./redaction.js";

const glossarySchema = z.strictObject({
  schema_version: z.literal(1),
  aliases: z.array(z.strictObject({
    canonical: z.string().trim().min(1).max(80), alias: z.string().trim().min(1).max(80),
    locale: z.string().regex(/^[a-zA-Z0-9-]{2,24}$/u), status: z.enum(["approved", "disabled"]).default("approved"),
  })).max(512),
});
const MAX_GLOSSARY_BYTES = 128 * 1024;

export async function readLexicalIndexStatus(projectId: string) {
  await getApprovedProject(projectId);
  let db: Database.Database;
  try {
    db = new Database(getDatabasePath(), { readonly: true, fileMustExist: true, timeout: 5000 });
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_CANTOPEN") return { ready: false, reason: "database_unavailable" };
    throw error;
  }
  try {
    return db.transaction(() => lexicalIndexStatus(db, projectId))();
  } finally { db.close(); }
}

export async function backfillLexicalIndex(projectId: string, reset = false) {
  await requireProjectWriteAccess(projectId);
  const db = openDatabase();
  try {
    if (reset) {
      if (db.pragma("quick_check", { simple: true }) !== "ok" || (db.pragma("foreign_key_check") as unknown[]).length) {
        throw new Error("MEMORY_DATABASE_INTEGRITY_CHECK_FAILED");
      }
      return { queued: resetLexicalIndex(db, projectId) };
    }
    return syncLexicalIndex(db, projectId, 256);
  } finally { db.close(); }
}

export async function importMemoryAliases(projectId: string, glossaryPath: string, mode: "replace" | "merge" = "replace") {
  const project=await requireProjectWriteAccess(projectId);
  const { realFile, normalized } = await resolveProjectFilePath(projectId, glossaryPath);
  if (scrubMemoryText(normalized) !== normalized) throw new Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  const file = await open(realFile, "r");
  let glossary: z.infer<typeof glossarySchema>;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_GLOSSARY_BYTES) throw new Error("INVALID_MEMORY_ALIAS_GLOSSARY");
    const buffer = Buffer.alloc(MAX_GLOSSARY_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await file.read(buffer, read, buffer.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    if (read > MAX_GLOSSARY_BYTES) throw new Error("MEMORY_ALIAS_GLOSSARY_TOO_LARGE");
    const raw = buffer.toString("utf8", 0, read);
    try {
      const result = glossarySchema.safeParse(JSON.parse(raw));
      if (!result.success) throw new Error("INVALID_MEMORY_ALIAS_GLOSSARY");
      glossary = result.data;
    } catch { throw new Error("INVALID_MEMORY_ALIAS_GLOSSARY"); }
  } finally { await file.close(); }
  if (glossary.aliases.some(({ canonical, alias }) => scrubMemoryText(canonical) !== canonical || scrubMemoryText(alias) !== alias)) {
    throw new Error("MEMORY_SENSITIVE_CONTENT_REJECTED");
  }
  const confirmed=await requireProjectWriteAccess(projectId);
  if(confirmed.approval_id!==project.approval_id||confirmed.canonical_root!==project.canonical_root)throw Error("MEMORY_ALIAS_SCOPE_CHANGED");
  const db = openDatabase();
  try {
    return replaceProjectAliases(db, projectId, glossary.aliases, normalized, mode);
  } finally { db.close(); }
}


// Legacy index is retained for API compatibility. This local maintenance
// command repairs derived rows only; the default preview never opens writable.
export async function repairLegacyIndex(projectId:string,apply=false){
  if(apply)await requireProjectWriteAccess(projectId);else await getApprovedProject(projectId);
  const db=apply?openDatabase():new Database(getDatabasePath(),{readonly:true,fileMustExist:true,timeout:1000});
  try{
    const work=()=>{
      const inspect=()=>{
        const expected=db.prepare("SELECT count(*) FROM memories WHERE project_id=?").pluck().get(projectId) as number;
        const indexed=db.prepare("SELECT count(*) FROM memories_fts WHERE project_id=?").pluck().get(projectId) as number;
        const orphan=db.prepare("SELECT count(*) FROM memories_fts f LEFT JOIN memories m ON m.id=f.memory_id AND m.project_id=f.project_id WHERE f.project_id=? AND m.id IS NULL").pluck().get(projectId) as number;
        const missing=db.prepare("SELECT count(*) FROM memories m LEFT JOIN (SELECT DISTINCT memory_id FROM memories_fts WHERE project_id=?) f ON m.id=f.memory_id WHERE m.project_id=? AND f.memory_id IS NULL").pluck().get(projectId,projectId) as number;
        const duplicates=db.prepare("SELECT coalesce(sum(n-1),0) FROM (SELECT count(*) n FROM memories_fts WHERE project_id=? GROUP BY memory_id HAVING count(*)>1)").pluck().get(projectId) as number;
        let content_mismatch=0;
        for(const row of db.prepare("SELECT m.title,m.body,f.title AS indexed_title,f.body AS indexed_body FROM memories m JOIN memories_fts f ON m.id=f.memory_id AND m.project_id=f.project_id WHERE m.project_id=?").iterate(projectId) as Iterable<{title:string;body:string;indexed_title:string;indexed_body:string}>){
          if(scrubMemoryText(row.title)!==row.indexed_title||scrubMemoryText(row.body)!==row.indexed_body)content_mismatch++;
        }
        return {expected,indexed,orphan,missing,duplicates,content_mismatch};
      };
      const before=inspect();
      if(!apply)return {dry_run:true,before};
      if(db.pragma("quick_check",{simple:true})!=="ok"||(db.pragma("foreign_key_check") as unknown[]).length)throw Error("MEMORY_DATABASE_INTEGRITY_CHECK_FAILED");
      db.prepare("DELETE FROM memories_fts WHERE project_id=?").run(projectId);
      const insert=db.prepare("INSERT INTO memories_fts(memory_id,project_id,title,body) VALUES(?,?,?,?)");
      let afterId="";
      for(;;){
        const batch=db.prepare("SELECT id,title,body FROM memories WHERE project_id=? AND id>? ORDER BY id LIMIT 256").all(projectId,afterId) as Array<{id:string;title:string;body:string}>;
        if(!batch.length)break;
        for(const row of batch)insert.run(row.id,projectId,scrubMemoryText(row.title),scrubMemoryText(row.body));
        afterId=batch[batch.length-1]!.id;
      }
      const after=inspect();
      if(after.orphan||after.missing||after.duplicates||after.content_mismatch||after.indexed!==after.expected)throw Error("MEMORY_LEGACY_INDEX_REPAIR_FAILED");
      return {dry_run:false,before,after};
    };
    const tx=db.transaction(work);
    return apply?tx.immediate():tx();
  }finally{db.close();}
}
