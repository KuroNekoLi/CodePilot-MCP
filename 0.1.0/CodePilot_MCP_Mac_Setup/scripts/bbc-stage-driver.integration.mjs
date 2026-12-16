
/** Native Windows integration over synthetic metadata and genuine local media. No endpoint or model calls. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createOfflineFixtureDriver } from "./p417-native-fixture.mjs";
import { verifyCoordinatorNative } from "./p416-coordinator-native.mjs";
const exec=promisify(execFile);
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const bin=body=>Buffer.from(JSON.stringify(body),"utf8");
const [root,receiptPath,fixtureRoot,scratch,elp,output]=process.argv.slice(2);
const emulatorPort=process.argv[8];
const checkCandidate=emulatorPort
  ? (await import("./p42-private-candidate-check.mjs")).privateCandidateCheck(Number(emulatorPort))
  : undefined;
const receipt=JSON.parse(await readFile(receiptPath,"utf8"));
for(const t of Object.values(receipt.tools))assert.equal(sha(await readFile(t.path)),t.sha256);
const env={...Object.fromEntries(["SystemRoot","WINDIR","ComSpec","USERPROFILE","LOCALAPPDATA","TEMP","TMP"]
  .filter(key=>process.env[key]).map(key=>[key,process.env[key]])),
  PATH:dirname(process.execPath),PYTHONUTF8:"1",PYTHONDONTWRITEBYTECODE:"1",PYTHON_PATH:receipt.tools.python.path,
  FFMPEG_PATH:receipt.tools.ffmpeg.path,FFPROBE_PATH:receipt.tools.ffprobe.path,YT_DLP_PATH:receipt.tools["yt-dlp"].path,
  BBC_WHISPER_PATH:receipt.tools.whisper.path,BBC_WHISPER_MODEL:receipt.tools.whisperModel.path,
  BBC_ELP_PROJECT_ROOT:elp,BBC_ELP_DART_PATH:receipt.tools.dart.path,
  BBC_RUNTIME_ROOT:root,BBC_STAGE_SCRATCH:scratch,TEMP:scratch,TMP:scratch,BBC_DOWNLOAD_DRIVER:join(root,"skills","youtube-download","workflow.py"),
  BBC_QUALITY_DRIVER:join(root,"scripts","bbc-quality-v3.py")};
const kit=join(root,"skills","learning-content","chatgpt-learning-kit","learning_kit.py");
const summaries=[];
for(const [name,expectedRoute] of [["fixture","ASR"],["caption-fast-path","PUBLISHER"]]){
  const work=await mkdtemp(join(scratch,"full-"));
  try{
    const clip=join(work,"speech.m4a");
    await exec(env.FFMPEG_PATH,["-nostdin","-v","error","-y","-i",join(fixtureRoot,name+".mp3"),"-c:a","aac",clip],{cwd:work});
    const rawCaption=JSON.parse(await readFile(join(fixtureRoot,name+"-caption.json"),"utf8"));
    const channel="UC16niRr50-MSBwiO3YDb3RA",id=rawCaption.video_id,now=Date.now();
    const meta={id,channel_id:channel,title:"Isolated fixture",timestamp:Math.floor(now/1000)-3,
      release_timestamp:Math.floor(now/1000)-3,duration:name==="fixture"?8:90,live_status:"not_live",availability:"public",
      extractor_key:"Youtube",license:"Creative Commons Attribution license (reuse allowed)"};
    const driver=await createOfflineFixtureDriver(env,meta,rawCaption,clip);
    const sources=await driver.discover(AbortSignal.timeout(15_000));
    assert.equal(sources.length,1);
    const source=sources[0],objects=new Map(),history=[],qualities=[];
    const anchor=bin(source);
    let checkpoint={skill_source_sha256:sha(anchor)};
    objects.set(sha(anchor),anchor);
    let route,learningPlan;
    const input=stage=>({intent:{stage,deadlineMs:Date.now()+290_000},source,checkpoint,transcriptPath:route,learningPlan,
      async readArtifact(hash){assert.ok(objects.has(hash),"Only registered evidence");return objects.get(hash);}});
    function persist(stage,result){
      for(const artifact of result.artifacts??[])objects.set(sha(artifact.bytes),artifact.bytes);
      checkpoint={...checkpoint,...result.checkpoint};
      qualities.push(...(result.receipts??[]));
      history.push(stage);
    }
    for(const stage of ["DOWNLOAD","CLASSIFICATION"])persist(stage,await driver.execute(input(stage)));
    route=checkpoint.p415_transcript_route;
    assert.equal(route,expectedRoute);
    const first=await driver.modelInput(input("TRANSCRIPTION"));
    const rationale="Verified against the isolated spoken source and the corresponding timestamp.";
    const reviews=data=>data.map(({id,sha256})=>({id,sha256,accepted:true,rationale}));
    const proof=JSON.parse((await input("TRANSCRIPTION").readArtifact(checkpoint.p415_transcript_sha)).toString("utf8"));
    function srtTime(ms){
      const date=new Date(ms).toISOString();
      return date.slice(11,23).replace(".",",");
    }
    const draft=proof=>proof.segments.map((row,i)=> {
      const chinese=row.text.toLowerCase().includes("opened")?"今天市政府開設了一座公共圖書館。":"學生可以借書並學習新技能。";
      return [i+1,srtTime(row.start_ms)+" --> "+srtTime(row.end_ms),row.text.trim(),chinese].join("\n");
    }).join("\n\n")+"\n";
    const makeFirst=(first,proof)=>({mediaSha256:first.mediaSha256,transcriptSha256:first.transcriptSha256,
      reviews:reviews(first.evidenceRows),bilingualSrt:draft(proof),contextReview:rationale});
    const firstResult=makeFirst(first,proof);
    await assert.rejects(driver.validateCandidate(input("TRANSCRIPTION"),JSON.stringify({...firstResult,reviews:[]})),/COVERAGE_REQUIRED/);
    persist("TRANSCRIPTION",await driver.validateCandidate(input("TRANSCRIPTION"),JSON.stringify(firstResult)));
    persist("SUBTITLE_GENERATION",await driver.execute(input("SUBTITLE_GENERATION")));
    const subtitle=await driver.modelInput(input("SUBTITLE_REVIEW"));
    function makeReview(subtitle){
      const coverage=Object.fromEntries(subtitle.policy.coverage.map(key=>[key,true]));
      coverage.evidence=subtitle.evidence;
      return {reviews:reviews(subtitle.evidenceRows),decision:{policy_version:"bbc-quality-policy-v2",hashes:subtitle.hashes,coverage,issues:[]}};
    }
    const review=makeReview(subtitle);
    await assert.rejects(driver.validateCandidate(input("SUBTITLE_REVIEW"),JSON.stringify({...review,
      decision:{...review.decision,issues:[{id:"i1",location:"cue 1",rationale,evidence:[subtitle.evidence[0]],severity:"P1",disposition:"open"}]}})),/SUBTITLE_REVIEW_REQUIRED/);
    persist("SUBTITLE_REVIEW",await driver.validateCandidate(input("SUBTITLE_REVIEW"),JSON.stringify(review)));
    const srtPath=join(work,"fixture.srt"),kitWork=join(work,"kit");
    await writeFile(srtPath,objects.get(checkpoint.hashes.subtitle));
    const created=JSON.parse((await exec(env.PYTHON_PATH,[kit,"prepare","--work",kitWork,"--srt",srtPath],{env,cwd:work})).stdout);
    assert.equal(created.results.length,1);
    const jobId=created.results[0].jobId;
    const manifest=JSON.parse(await readFile(join(kitWork,"manifest.json"),"utf8"));
    const [chunkId]=manifest.jobs[0].chunks;
    const request=JSON.parse(await readFile(join(kitWork,jobId,chunkId+".request.json"),"utf8"));
    learningPlan={jobId,requests:[request]};
    await driver.modelInput(input("LEARNING_CONTENT_GENERATION"));
    const sentence=request.coreSentences.find(row=>JSON.stringify(row).toLowerCase().includes("library"));
    assert.ok(sentence);
    const candidate={jobId,response:{chunkId,topics:["Libraries"],items:[{kind:"vocabulary",subtype:"word",key:"library",
      displayText:"library",cefrEstimate:"A2",meaningZhTw:"圖書館",explanationZhTw:"可閱讀和借閱圖書的場所。",
      occurrences:[{sentenceId:sentence.sentenceId??sentence.id,matchedText:"library"}],
      generatedExamples:[{english:"We borrowed a book from the library.",zhTw:"我們從圖書館借了一本書。"}],
      details:{lemma:"library",partOfSpeech:"noun",sense:"a place where people can borrow books",collocations:["public library"],wordFamily:[]}}]},
      itemReviews:[{index:0,accepted:true,rationale:"The opening sentence uses the word for a place where books can be borrowed."}]};
    await assert.rejects(driver.validateCandidate(input("LEARNING_CONTENT_GENERATION"),JSON.stringify({...candidate,itemReviews:[]})),/LEARNING_REVIEW_REQUIRED/);
    persist("LEARNING_CONTENT_GENERATION",await driver.validateCandidate(input("LEARNING_CONTENT_GENERATION"),JSON.stringify(candidate)));
    const inputForDart={action:"validate",srtBase64:objects.get(checkpoint.hashes.subtitle).toString("base64"),
      documentBase64:objects.get(checkpoint.hashes.learning_content).toString("base64")};
    const validation=await new Promise((resolve,reject)=>{
      const child=execFile(receipt.tools.dart.path,["--packages="+join(elp,".dart_tool","package_config.json"),
        join(elp,"tool","chatgpt_learning_kit","engine_vm.dart")],{env,encoding:"utf8",timeout:30000,cwd:work},(error,stdout)=>{
          if(error)reject(error);else resolve(JSON.parse(stdout));
        });
      child.stdin.end(JSON.stringify(inputForDart));
    });
    assert.ok(validation.ok);
    assert.equal(validation.result.sha256,checkpoint.hashes.learning_content);
    assert.equal(validation.result.source.originalBytesHash,checkpoint.hashes.subtitle);
    const coordinator=await verifyCoordinatorNative(driver,source,route,work,env,async (input,prompt)=>{
      if(input.intent.stage==="TRANSCRIPTION"){
        const proof=JSON.parse((await input.readArtifact(prompt.transcriptSha256)).toString("utf8"));
        return makeFirst(prompt,proof);
      }
      if(input.intent.stage==="SUBTITLE_REVIEW")return makeReview(prompt);
      assert.equal(input.intent.stage,"LEARNING_CONTENT_GENERATION");
      assert.equal(prompt.plan.jobId,jobId);
      assert.equal(prompt.plan.requests[0].chunkId,chunkId);
      return candidate;
    },{meta,rawCaption,clip:await readFile(clip)},checkCandidate);
    summaries.push({route,coordinator,stages:history,registeredArtifactCount:objects.size,reviewTypes:qualities.map(row=>row.type),
      hashes:checkpoint.hashes,nativeDart:"PASS",fixtureModelResponses:3,liveModels:0});
    console.log(JSON.stringify(summaries.at(-1)));
  }finally{await rm(work,{recursive:true,force:true,maxRetries:8,retryDelay:150});}
}
await writeFile(output,JSON.stringify({summaries,networkSources:0,modelInvocations:0},null,2)+"\n",{flag:"wx"});
