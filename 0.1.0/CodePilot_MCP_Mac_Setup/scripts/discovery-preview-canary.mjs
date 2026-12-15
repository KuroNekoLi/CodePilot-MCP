// Metadata-only public channel canary. No production endpoint, media or paid requests.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCoordinatorServer} from "../dist/coordinator/server.js";
import {previewYoutubeSourcesRemote} from "../dist/coordinator/bbc-client.js";
import Database from "better-sqlite3";
if(process.argv[2]!=="--local-only")throw Error("LOCAL_CANARY_OPT_IN_REQUIRED");
const dir=await mkdtemp(join(tmpdir(),"discovery-preview-live-")),path=join(dir,"db.sqlite"),admin=randomBytes(32).toString("hex");
const server=createCoordinatorServer({databasePath:path,artifactDirectory:join(dir,"artifacts"),adminToken:admin});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
try{
 const baseUrl="http://127.0.0.1:"+server.address().port;
 const r=await fetch(baseUrl+"/api/v1/admin/workers",{method:"POST",headers:{"x-coordinator-admin-token":admin,"content-type":"application/json","idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify({worker_id:"discovery-live",device_id:"fixture",runtime_id:"fixture",session_id:"fixture",instance_id:"fixture",platform:"win32",capabilities:["bbc.pipeline"]})});
 assert.equal(r.status,201);const issued=await r.json();
 const result=await previewYoutubeSourcesRemote({baseUrl,workerId:"discovery-live",token:issued.token,timeoutMs:30000},{sourceIds:process.argv.length>3?process.argv.slice(3):["cna","dw","abc-australia"],limit:6,perChannel:2});
 const db=new Database(path,{readonly:true});
 try{assert.equal(db.prepare("SELECT COUNT(*) AS n FROM coordinator_jobs").get().n,0);}finally{db.close();}
 console.log(JSON.stringify({mode:result.mode,sourceResults:result.sourceResults,selected:result.selected.map(c=>({source:c.sourceName,region:c.region,title:c.title,publishedAt:c.publishedAt,acquisitionAuthorized:c.acquisitionAuthorized})),counts:result.counts,excluded:result.excluded,queued:0}));
}finally{await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
