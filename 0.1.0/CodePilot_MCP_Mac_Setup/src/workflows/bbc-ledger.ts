import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export type BbcLedgerReceipt = { video_id: string; firebase_sync_receipt_sha256: string; status: "FIREBASE_VERIFIED"; row_sha256: string; link_count: 1 };
function parse(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = "", quoted = false, closed = false;
  const end = () => { row.push(field); field = ""; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; closed = true; }
      else field += c;
    } else if (c === ",") end();
    else if (c === "\r" || c === "\n") { if (c === "\r" && text[i+1] === "\n") i++; end(); rows.push(row); row = []; }
    else if (closed) throw new Error("BBC_CSV_MALFORMED");
    else if (c === '"') { if (field) throw new Error("BBC_CSV_MALFORMED"); quoted = true; }
    else field += c;
  }
  if (quoted) throw new Error("BBC_CSV_MALFORMED");
  if (row.length || field || closed) { end(); rows.push(row); }
  if (!rows.length || rows.some(r => r.length !== rows[0]!.length)) throw new Error("BBC_CSV_MALFORMED");
  return rows;
}
function regular(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("BBC_LEDGER_PATH_UNSAFE");
  return stat;
}
function load(csv: string, links: string, id: string) {
  regular(csv); regular(links);
  const bytes = readFileSync(csv), linksBytes = readFileSync(links);
  const text = bytes.toString("utf8"), bom = text.startsWith("\ufeff");
  const rows = parse(bom ? text.slice(1) : text);
  const head = rows[0]!;
  if (new Set(head).size !== head.length) throw new Error("BBC_CSV_DUPLICATE_HEADERS");
  const idCol = head.indexOf("video_id"), status = head.indexOf("status"), notes = head.indexOf("notes"), url = head.indexOf("url");
  if ([idCol,status,notes,url].some(n => n < 0)) throw new Error("BBC_CSV_SCHEMA_INVALID");
  const matches = rows.slice(1).filter(r => r[idCol] === id);
  if (matches.length !== 1) throw new Error("BBC_CSV_ROW_NOT_UNIQUE");
  const canonical = new URL("https://www.youtube.com/watch"); canonical.searchParams.set("v",id);
  if (matches[0]![url] !== canonical.href) throw new Error("BBC_CSV_URL_MISMATCH");
  if (linksBytes.toString("utf8").split(/\r?\n/).filter(line => line.trim() === canonical.href).length !== 1) throw new Error("BBC_LINK_NOT_UNIQUE");
  return {bytes,linksBytes,rows,row:matches[0]!,status,notes,bom,newline:text.includes("\r\n")?"\r\n":"\n"};
}
function checkedReceipt(row: string[], status: number, notes: number, id: string, receipt: string): BbcLedgerReceipt {
  if (row[status] !== "FIREBASE_VERIFIED" || !row[notes]!.includes(receipt)) throw new Error("BBC_CSV_VERIFICATION_REQUIRED");
  return {video_id:id,firebase_sync_receipt_sha256:receipt,status:"FIREBASE_VERIFIED",row_sha256:sha(Buffer.from(JSON.stringify(row))),link_count:1};
}
export function reconcileBbcLedger(id:string, receipt:string, csv=process.env.BBC_PROGRESS_CSV ?? join(homedir(),"Desktop","BBCNews_progress.csv"), links=process.env.BBC_LINKS_FILE ?? join(homedir(),"Desktop","BBCNews_links.txt")): BbcLedgerReceipt {
  if (!/^[\w-]{6,20}$/.test(id) || !/^[a-f0-9]{64}$/.test(receipt)) throw new Error("BBC_CSV_RECEIPT_INVALID");
  const lock=csv+".codepilot.lock", tmp=csv+".tmp-"+randomUUID();
  const fd=openSync(lock,"wx",0o600);
  try {
    const x=load(csv,links,id), oldSha=sha(x.bytes), note=x.row[x.notes]!;
    if (x.row[x.status] !== "FIREBASE_VERIFIED" || !note.includes(receipt)) {
      x.row[x.status]="FIREBASE_VERIFIED";
      if (!note.includes(receipt)) x.row[x.notes]=note+(note?"; ":"")+"receipt_sha256="+receipt;
      const output=Buffer.from((x.bom?"\ufeff":"")+x.rows.map(r=>r.map(v=>'"'+v.replace(/"/g,'""')+'"').join(",")).join(x.newline)+x.newline);
      const backup=csv+".backup-reconcile-"+oldSha.slice(0,16);
      if (!existsSync(backup)) writeFileSync(backup,x.bytes,{flag:"wx",mode:0o600});
      regular(backup);
      if (sha(readFileSync(backup))!==oldSha) throw new Error("BBC_CSV_BACKUP_MISMATCH");
      const staged=openSync(tmp,"wx",regular(csv).mode & 0o777);
      try {writeFileSync(staged,output);fsyncSync(staged);} finally {closeSync(staged);}
      if (!readFileSync(csv).equals(x.bytes) || !readFileSync(links).equals(x.linksBytes)) throw new Error("BBC_CSV_CONCURRENT_CHANGE");
      renameSync(tmp,csv);
    }
    const verified=load(csv,links,id);
    return checkedReceipt(verified.row,verified.status,verified.notes,id,receipt);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); closeSync(fd);unlinkSync(lock); }
}
