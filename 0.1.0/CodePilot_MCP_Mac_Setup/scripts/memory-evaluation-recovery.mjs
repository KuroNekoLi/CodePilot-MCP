import { mkdtemp,rm,writeFile,realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
const dir=await realpath(await mkdtemp(join(tmpdir(),"codepilot-recovery-eval-")));
const env={...process.env,CODEPILOT_DATA_DIR:join(dir,"data")};
const path=join(dir,"data","memory.sqlite3");
const moduleURL=new URL("../dist/memory/tasks.js",import.meta.url).href;
const start=performance.now();
const children=new Set();
function child(code){
 const p=spawn(process.execPath,["--input-type=module","-e",code],{env,stdio:["ignore","pipe","pipe"]});
 children.add(p);
 let stdout="",stderr="";
 p.stdout.on("data",b=>stdout+=b);p.stderr.on("data",b=>stderr+=b);
 const done=new Promise((resolve,reject)=>{p.once("error",reject);p.once("close",(status,signal)=>{children.delete(p);resolve({status,signal,stdout,stderr});});});
 return {p,done};
}
try{
 const code='import {openDatabase} from '+JSON.stringify(moduleURL)+';const d=openDatabase();console.log(JSON.stringify(d.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all()));d.close();';
 const opened=await Promise.all(Array.from({length:4},()=>child(code).done));
 assert.ok(opened.every(r=>r.status===0),JSON.stringify(opened.map(r=>({status:r.status,error:r.stderr.slice(0,1200)}))));
 assert.ok(opened.every(r=>r.stdout.trim()===opened[0].stdout.trim()));
 // Deliberately kill a separate process while its SQLite transaction is open.
 const writer=child('import {openDatabase} from '+JSON.stringify(moduleURL)+';const db=openDatabase();db.exec("BEGIN IMMEDIATE; CREATE TABLE interrupted_fixture(id INTEGER); INSERT INTO interrupted_fixture VALUES(1)");if(!db.inTransaction)throw Error("NO_TRANSACTION");globalThis.hold=db;console.log("LOCKED");setInterval(()=>{if(!db.inTransaction)throw Error("TRANSACTION_LOST");},100);');
 await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{writer.p.kill("SIGKILL");reject(Error("LOCK_TIMEOUT"));},10000);writer.p.stdout.on("data",b=>{if(b.toString().includes("LOCKED")){clearTimeout(timer);resolve();}});writer.done.then(()=>{clearTimeout(timer);reject(Error("WRITER_EXITED"));});});
 const probe=child('import Database from "better-sqlite3";const db=new Database('+JSON.stringify(path)+',{timeout:100});try{db.exec("BEGIN IMMEDIATE");console.log("unexpected");process.exitCode=1;}catch(e){console.log(e.code);if(e.code!=="SQLITE_BUSY")process.exitCode=1;}finally{db.close();}');
 const busy=await probe.done;assert.equal(busy.status,0,JSON.stringify(busy));assert.equal(busy.stdout.trim(),"SQLITE_BUSY");
 writer.p.kill("SIGKILL");const interrupted=await writer.done;
 assert.ok(interrupted.signal||interrupted.status!==0);
 const db=new Database(path,{readonly:true,fileMustExist:true});
 let integrity,foreignKeys,rolledBack;
 try{integrity=db.pragma("quick_check",{simple:true});foreignKeys=db.pragma("foreign_key_check").length;rolledBack=!db.prepare("SELECT 1 FROM sqlite_master WHERE name='interrupted_fixture'").get();}finally{db.close();}
 assert.equal(integrity,"ok");assert.equal(foreignKeys,0);assert.equal(rolledBack,true);
 const reopened=await child(code).done;assert.equal(reopened.status,0);assert.equal(reopened.stdout.trim(),opened[0].stdout.trim());
 console.log(JSON.stringify({mode:"synthetic_process_recovery",concurrent_open_count:opened.length,concurrent_open_success:opened.filter(r=>r.status===0).length,versions:JSON.parse(opened[0].stdout),busy_status:busy.stdout.trim(),interrupted_ddl_rolled_back:rolledBack,quick_check:integrity,foreign_key_violations:foreignKeys,restart_pass:true,elapsed_ms:performance.now()-start},null,2));
}finally{for(const p of children)p.kill("SIGKILL");await rm(dir,{recursive:true,force:true});}
