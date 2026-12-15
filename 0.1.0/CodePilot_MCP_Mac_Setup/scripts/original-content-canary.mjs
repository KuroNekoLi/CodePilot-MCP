// Explicit opt-in, one real provider request; never connects to production Coordinator.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {mkdir,mkdtemp,copyFile,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {createCoordinatorServer} from "../dist/coordinator/server.js";
import {contentIdentity,contentWorkflowDefinition} from "../dist/coordinator/content-core.js";
import {coordinatorRequest,getRemoteJob,listArtifactsRemote,listQualityReceiptsRemote,downloadArtifactRemote} from "../dist/coordinator/bbc-client.js";
import {recordOriginalTopic,recordReviewedFacts,recordReviewedScript,generateOriginalAudio,vertexTts} from "../dist/workflows/original-content.js";
const project=process.env.ORIGINAL_CANARY_PROJECT, root=process.env.ORIGINAL_CANARY_ROOT;
if(process.argv[2]!=="--live-once"||!project||!root)throw Error("ORIGINAL_CANARY_EXPLICIT_OPT_IN_REQUIRED");
await mkdir(root,{recursive:true});
const dir=await mkdtemp(join(resolve(root),"original-live-"));
const source="https://elperuano.pe/noticia/310990--bap-carrasco-zarpo-hacia-la-antartida-para-investigar-el-fenomeno-el-nino";
const durationSource="https://elperuano.pe/noticia/310989-presidenta-fujimori-investigacion-en-la-antartida-permitira-anticiparnos-a-fenomenos-como-el-nino";
const topic={topicId:"peru-antar-20261214",title:"A ship goes to Antarctica",sources:[
 {url:source,publisher:"El Peruano",publishedAt:"2026-12-14T13:53:00-05:00",evidence:"The Peruvian research vessel Carrasco departed for Antarctica to study ocean and climate conditions related to El Nino."},
 {url:durationSource,publisher:"El Peruano",publishedAt:"2026-12-14T14:00:00-05:00",evidence:"The scientific campaign is planned to last 94 days."}
],facts:[
 {id:"f1",text:"A research ship from Peru left for Antarctica on December 14.",sourceUrls:[source]},
 {id:"f2",text:"The research concerns the sea and weather.",sourceUrls:[source,durationSource]},
 {id:"f3",text:"The expedition is planned to last 94 days.",sourceUrls:[durationSource]}
]};
const review={approved:true,reviewer:"agent-canary-review",notes:"Checked against official El Peruano reporting dated December 14, 2026. Original simple-language paraphrase. Structural A1 candidate, not certified CEFR."};
const admin=randomBytes(32).toString("hex");
const server=createCoordinatorServer({databasePath:join(dir,"db.sqlite"),artifactDirectory:join(dir,"artifacts"),adminToken:admin,originalGenerationEnabled:true});
process.env.BBC_WORKFLOW_ARTIFACT_DIRECTORY=join(dir,"cache");
await new Promise(r=>server.listen(0,"127.0.0.1",r));
let calls=0;
try{
 const addr=server.address(),baseUrl="http://127.0.0.1:"+addr.port;
 const post=async(path,body)=>{
  const r=await fetch(baseUrl+"/api/v1"+path,{method:"POST",headers:{"content-type":"application/json","x-coordinator-admin-token":admin,"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify(body)});
  if(r.status!==201)throw Error("CANARY_ADMIN_HTTP_"+r.status);return r.json();
 };
 await post("/admin/workflows",contentWorkflowDefinition("original-content-v1"));
 const provision=await post("/admin/workers",{worker_id:"original-canary",device_id:"local-canary",runtime_id:"local-canary",session_id:"local-canary",instance_id:"local-canary",platform:"win32",capabilities:["workflow.original-content-v1","artifact.read","artifact.write","content.discover","content.fact.review","content.script.generate","content.audio.generate","content.align"]});
 const remote={baseUrl,workerId:"original-canary",token:provision.token,timeoutMs:30000};
 const identity=contentIdentity({schemaVersion:1,sourceId:"elp-original-canary",productionType:"ai_generated",acquisitionType:"tts",topicId:topic.topicId,languageLevel:"A1",revision:"v1",access:{scope:"private",ownerId:"canary-owner"}});
 const route="/workflows/original-content-v1/jobs";
 const request=(path,body)=>coordinatorRequest(remote,path,{method:"POST",headers:{"idempotency-key":randomBytes(16).toString("hex")},body:JSON.stringify(body)});
 await request(route,{jobs:[{job_key:identity.jobKey,title:topic.title,checkpoint:{content_identity:identity.identity}}]});
 const claim=async(stage)=>{
  const {job}=await request(route+"/claim",{job_key:identity.jobKey,lease_ms:300000});assert.equal(job.stage,stage);return [job.job_id,job.fencing_token];
 };
 await recordOriginalTopic(remote,...await claim("TOPIC_DISCOVERY"),topic);
 await recordReviewedFacts(remote,...await claim("FACT_VERIFICATION"),topic,review);
 const scriptLease=await claim("SCRIPT_GENERATION");
 const {job}=await getRemoteJob(remote,...scriptLease);
 const script={level:"A1",title:topic.title,factSha256:job.checkpoint.fact_sha256,turns:[
 {speaker:"Alex",text:"A big ship from Peru is going to Antarctica.",factIds:["f1"]},
 {speaker:"Maya",text:"When did it leave?",factIds:[]},
 {speaker:"Alex",text:"It left on December fourteenth.",factIds:["f1"]},
 {speaker:"Maya",text:"Why are they going there?",factIds:[]},
 {speaker:"Alex",text:"They want to learn about the sea and the weather.",factIds:["f2"]},
 {speaker:"Maya",text:"Is it a long trip?",factIds:[]},
 {speaker:"Alex",text:"Yes. The plan is ninety-four days. That is about three months.",factIds:["f3"]},
 {speaker:"Maya",text:"Wow! I hope they have a good trip.",factIds:[]}
 ]};
 await recordReviewedScript(remote,...scriptLease,script,review);
 const audioLease=await claim("AUDIO_GENERATION");
 const tts=vertexTts(project);
 await generateOriginalAudio(remote,...audioLease,async payload=>{if(++calls!==1)throw Error("CANARY_DUPLICATE_CALL");return tts(payload);});
 assert.equal(calls,1);
 const alignment=await claim("ALIGNMENT");
 const saved=(await getRemoteJob(remote,...alignment)).job;
 const {artifacts}=await listArtifactsRemote(remote,...alignment);
 const {receipts}=await listQualityReceiptsRemote(remote,...alignment);
 const g=saved.checkpoint.generation_usage;
 assert.ok(artifacts.some(a=>a.artifact_type==="generated_audio"&&a.sha256===g.rawSha256));
 assert.ok(artifacts.some(a=>a.artifact_type==="media"&&a.sha256===g.mediaSha256));
 assert.ok(receipts.some(r=>r.receipt_type==="generation_usage"));
 const audio=await downloadArtifactRemote(remote,...alignment,g.mediaSha256);
 const mediaPath=join(dir,"A1-peru-antarctica.m4a");
 await copyFile(audio.local_cache_path,mediaPath);
 const summary={status:"PASS",calls,stage:saved.stage,durationMs:saved.checkpoint.media_evidence.durationMs,mediaBytes:audio.size_bytes,mediaSha256:g.mediaSha256,usage:g.usage,mediaPath,artifactCount:artifacts.length,receiptCount:receipts.length};
 await writeFile(join(dir,"canary-receipt.json"),JSON.stringify(summary,null,2));
 console.log(JSON.stringify(summary));
}catch(error){
 console.log(JSON.stringify({status:"FAIL",calls,dir,error:error instanceof Error?error.message.split("\n")[0].slice(0,160):"UNKNOWN"}));
 process.exitCode=1;
}finally{await new Promise(r=>server.close(r));}
