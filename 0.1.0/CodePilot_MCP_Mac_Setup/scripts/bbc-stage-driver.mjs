/**
 * Single-video Staging driver. Coordinator owns leases, model dispatch and custody.
 * Reuses the checked-in YouTube, V3 media and ELP Kit operations.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
const exec = promisify(execFile);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hashPattern = /^[a-f0-9]{64}$/;
const videoPattern = /^[A-Za-z0-9_-]{11}$/;
const taipeiDay = ms => new Date(ms + 8*3600000).toISOString().slice(0,10);
const MAX_ARTIFACT = 8*1024*1024;

/** Only full, matching video metadata is eligible; flat-list estimates never qualify. */
export function verifiedShortSource(metadata, allowedChannelIds, now, maxSeconds=120) {
  if(!metadata||!Number.isSafeInteger(now)||!Array.isArray(allowedChannelIds)||
    !Number.isSafeInteger(maxSeconds)||maxSeconds<1||maxSeconds>120||
    typeof metadata.id!=="string"||!videoPattern.test(metadata.id)||!allowedChannelIds.includes(metadata.channel_id)||
    metadata.live_status!=="not_live"||metadata.is_live===true||
    metadata.availability!=="public"||typeof metadata.title!=="string"||
    !metadata.title.trim()||metadata.title.length>80||
    !Number.isFinite(metadata.duration)||metadata.duration<1||metadata.duration>maxSeconds||
    !Number.isSafeInteger(metadata.timestamp)||metadata.timestamp<=0)return null;
  // Full extractor timestamp, not upload_date or the estimated flat listing.
  const publishedAtMs=metadata.timestamp*1000;
  if(!Number.isSafeInteger(publishedAtMs)||Math.abs(now)>8.64e15-8*3600000||
    Math.abs(publishedAtMs)>8.64e15-8*3600000||publishedAtMs>now||taipeiDay(publishedAtMs)!==taipeiDay(now))return null;
  if(metadata.release_timestamp!=null&&metadata.release_timestamp!==metadata.timestamp)return null;
  const proof={videoId:metadata.id,channelId:metadata.channel_id,title:metadata.title,
    publishedAtMs,precision:"ACTUAL",playback:"VOD",durationSeconds:metadata.duration,
    evidenceSource:"full-extractor-timestamp",provenanceVerified:true};
  return {...proof,evidenceSha256:sha(Buffer.from(JSON.stringify(proof)))};
}

async function plainFile(path) {
  if(!isAbsolute(path))throw Error("BBC_STAGING_NATIVE_FILE_REQUIRED");
  const stat=await lstat(path);
  if(!stat.isFile()||stat.nlink!==1||await realpath(path)!==resolve(path))
    throw Error("BBC_STAGING_NATIVE_FILE_REQUIRED");
  return stat;
}

/** Runs only already qualified V3 local operations on copied immutable bytes.
 * Returns evidence, not a checkpoint or a quality receipt. A caller must have
 * a distinct review plan before registering any semantic stage result.
 */
export async function createNativeEvidenceDriver(env, scratchRoot) {
  for(const key of ["PYTHON_PATH","FFMPEG_PATH","FFPROBE_PATH","BBC_WHISPER_PATH","BBC_WHISPER_MODEL","BBC_QUALITY_DRIVER"]){
    if(typeof env[key]!=="string")throw Error("BBC_STAGING_NATIVE_PIN_REQUIRED");
    await plainFile(env[key]);
  }
  if(!isAbsolute(scratchRoot)||await realpath(scratchRoot)!==resolve(scratchRoot))
    throw Error("BBC_STAGING_NATIVE_SCRATCH_REQUIRED");
  const childEnv={};
  for(const key of ["SystemRoot","WINDIR","ComSpec","USERPROFILE","LOCALAPPDATA","TEMP","TMP",
    "FFMPEG_PATH","FFPROBE_PATH","BBC_WHISPER_PATH","BBC_WHISPER_MODEL","YT_DLP_PATH"])
    if(typeof env[key]==="string")childEnv[key]=env[key];
  Object.assign(childEnv,{PYTHONUTF8:"1",PYTHONNOUSERSITE:"1",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"});

  async function operation(work,request,signal) {
    const id=randomUUID(),req=join(work,id+".request.json"),out=join(work,id+".result.json");
    if(signal?.aborted)throw Error("BBC_STAGING_NATIVE_ABORTED");
    await writeFile(req,JSON.stringify({...request,scratch:work}),{flag:"wx",mode:0o600});
    await exec(env.PYTHON_PATH,[env.BBC_QUALITY_DRIVER,req,out],{
      env:{...childEnv,TEMP:work,TMP:work,TMPDIR:work},cwd:work,windowsHide:true,timeout:240_000,
      maxBuffer:1024*1024,...(signal?{signal}:{}),
    });
    const stat=await plainFile(out);
    if(!stat.size||stat.size>MAX_ARTIFACT)throw Error("BBC_STAGING_NATIVE_EVIDENCE_SIZE");
    const bytes=await readFile(out),data=JSON.parse(bytes.toString("utf8"));
    return {path:out,bytes,data,sha256:sha(bytes)};
  }

  async function prepareTranscript({mediaBytes,mediaSha256,captionBytes,videoId,channelId,signal}) {
    if(!Buffer.isBuffer(mediaBytes)||!mediaBytes.length||mediaBytes.length>MAX_ARTIFACT||
      !hashPattern.test(mediaSha256)||sha(mediaBytes)!==mediaSha256||
      !Buffer.isBuffer(captionBytes)||!captionBytes.length||captionBytes.length>MAX_ARTIFACT||
      !videoPattern.test(videoId)||typeof channelId!=="string")throw Error("BBC_STAGING_NATIVE_INPUT_MISMATCH");
    const caption=JSON.parse(captionBytes.toString("utf8"));
    if(caption.media_sha256!==mediaSha256||caption.video_id!==videoId)
      throw Error("BBC_STAGING_NATIVE_INPUT_MISMATCH");
    const dir=await mkdtemp(join(scratchRoot,"p415-evidence-"));
    try {
      const media=join(dir,"audio.m4a"),captionFile=join(dir,"caption.json");
      await writeFile(media,mediaBytes,{flag:"wx",mode:0o600});
      await writeFile(captionFile,captionBytes,{flag:"wx",mode:0o600});
      // Probe and fully decode the local bytes. This is explicitly a local evidence gate,
      // not a claim that the remote Publisher is configured.
      const {stdout}=await exec(env.FFPROBE_PATH,["-v","error","-show_entries","format=duration,format_name:stream=codec_type","-of","json",media],
        {env:childEnv,cwd:dir,timeout:60_000,maxBuffer:1024*1024,windowsHide:true,...(signal?{signal}:{})});
      const info=JSON.parse(stdout),duration=Math.round(Number(info.format?.duration)*1000);
      if(!Number.isSafeInteger(duration)||duration<1000||duration>120_000||
        !String(info.format?.format_name??"").split(",").includes("m4a")||
        !info.streams?.some(row=>row.codec_type==="audio"))throw Error("BBC_STAGING_SHORT_MEDIA_REQUIRED");
      await exec(env.FFMPEG_PATH,["-nostdin","-v","error","-xerror","-i",media,"-map","0:a","-f","null","-"],
        {env:childEnv,cwd:dir,timeout:90_000,maxBuffer:1024*1024,windowsHide:true,...(signal?{signal}:{})});
      if(sha(await readFile(media))!==mediaSha256)throw Error("BBC_STAGING_NATIVE_INPUT_MISMATCH");
      const source=caption.source_evidence??{};
      const official=caption.status==="AVAILABLE"&&caption.kind==="human"&&caption.source_state==="PROVIDED_EN"&&
        source.metadata_field==="subtitles"&&source.video_id===videoId&&source.channel_id===channelId&&
        source.automatic===false&&source.translated===false&&/^en(?:-[a-z]{2,8})*$/i.test(source.native_language);
      const common={media,media_sha256:mediaSha256,video_id:videoId};
      let fallbackReason=official?"PUBLISHER_NOT_CORROBORATED":"NO_VERIFIED_PUBLISHER_CAPTION";
      if(official){
        const plan=await operation(dir,{...common,op:"publisher-plan",caption:captionFile},signal);
        if(plan.data.status==="READY"&&plan.data.duration_ms===duration&&plan.data.media_sha256===mediaSha256&&
          plan.data.caption_sha256===sha(captionBytes)&&Array.isArray(plan.data.samples)&&plan.data.samples.length){
          const samples=[];
          for(const span of plan.data.samples){
            const sample=await operation(dir,{...common,op:"publisher-sample",caption:captionFile,plan:plan.path,window_index:span.index},signal);
            if(sample.data.schema!=="bbc-publisher-caption-sample-v1"||sample.data.plan_sha256!==plan.sha256||
              sample.data.caption_sha256!==plan.data.caption_sha256||sample.data.video_id!==videoId||
              sample.data.start_ms!==span.start_ms||sample.data.end_ms!==span.end_ms||
              sample.data.needs_review!==false||sample.data.numeric_conflict!==false||
              sample.data.asr?.media_sha256!==mediaSha256||!Number.isSafeInteger(sample.data.asr?.decoded_ms)||
              sample.data.asr.decoded_ms<span.end_ms-span.start_ms-100||
              !hashPattern.test(sample.data.asr.model_sha256)){
              fallbackReason="PUBLISHER_SAMPLE_MISMATCH";break;
            }
            samples.push({sha256:sample.sha256,bytes:sample.bytes,data:sample.data});
          }
          if(samples.length===plan.data.samples.length)
            return {path:"PUBLISHER",durationMs:duration,mediaSha256,semanticStatus:"REVIEW_REQUIRED",
              plan:{sha256:plan.sha256,bytes:plan.bytes,data:plan.data},samples};
        }else fallbackReason="PUBLISHER_PLAN_FALLBACK";
      }
      const windows=[];
      for(let index=0;index<Math.ceil(duration/120_000);index++){
        const w=await operation(dir,{...common,op:"full-window",window_index:index,method:"turbo",language:"auto"},signal);
        windows.push(w);
      }
      const summary=await operation(dir,{...common,op:"full-summary",windows:windows.map(w=>w.path)},signal);
      if(summary.data.media_sha256!==mediaSha256||summary.data.duration_ms!==duration||
        summary.data.decoded_coverage!=="full"||!summary.data.segments?.length)
        throw Error("BBC_STAGING_ASR_EVIDENCE_INVALID");
      return {path:"ASR",durationMs:duration,mediaSha256,semanticStatus:"REVIEW_REQUIRED",fallbackReason,
        summary:{sha256:summary.sha256,bytes:summary.bytes,data:summary.data},
        windows:windows.map(({sha256,bytes,data})=>({sha256,bytes,data}))};
    }finally{await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:150});}
  }
  return Object.freeze({prepareTranscript,operation});
}


function required(value,code="BBC_STAGING_STAGE_INPUT_REQUIRED") {
  if(!value)throw Error(code);
  return value;
}

const json=body=>Buffer.from(JSON.stringify(body),"utf8");
const decode=bytes=>JSON.parse(bytes.toString("utf8"));
const file=(type,bytes,dependency)=>({type,bytes,dependency});
const receipt=(type,dependency,payload,validator)=>({type,dependency,payload,validator});

function exactReviews(rows,expected) {
  required(Array.isArray(rows)&&rows.length===expected.length,"BBC_STAGING_REVIEW_COVERAGE_REQUIRED");
  const ids=new Map(rows.map(row=>[row?.id,row]));
  required(ids.size===expected.length,"BBC_STAGING_REVIEW_COVERAGE_REQUIRED");
  for(const item of expected){
    const row=ids.get(item.id);
    required(row?.sha256===item.sha256&&row.accepted===true&&typeof row.rationale==="string"&&
      row.rationale.trim().length>=12,"BBC_STAGING_SEMANTIC_REVIEW_REQUIRED");
  }
}

const rightsVerified=(metadata)=>metadata?.extractor_key==="Youtube"&&
  /^creative commons attribution(?: license)?(?: \(reuse allowed\))?$/i.test(String(metadata.license??"").trim());

export async function createDriver(env, offlineFixture) {
  const root=env.BBC_RUNTIME_ROOT;
  const scratch=env.BBC_STAGE_SCRATCH;
  required(typeof root==="string"&&typeof scratch==="string"&&isAbsolute(root)&&isAbsolute(scratch));
  for(const name of ["YT_DLP_PATH","BBC_DOWNLOAD_DRIVER"])await plainFile(env[name]);
  const module=path=>import(pathToFileURL(join(root,path)).href);
  const [{YOUTUBE_CHANNELS},{commandDigest:hashCanonical},{assessBbcQualityPolicyV2,validateBbcSrt,validateBbcLearningSidecar}]=await Promise.all([
    module("dist/coordinator/bbc-retention.js"),module("dist/coordinator/schedule-policy.js"),module("dist/workflows/bbc-quality.js"),
  ]);
  const channelIds=YOUTUBE_CHANNELS.filter(row=>row.enabled).map(row=>row.id);
  const evidence=await createNativeEvidenceDriver(env,scratch);
  const toolkit=join(root,"skills","learning-content","chatgpt-learning-kit","learning_kit.py");
  await plainFile(toolkit);
  const runOptions=(work,signal,timeout)=>({
    env:{...env,HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",TEMP:work,TMP:work,TMPDIR:work},
    cwd:work,windowsHide:true,maxBuffer:8*1024*1024,timeout,...(signal?{signal}:{})
  });
  const execute=(path,args,work,signal,timeout=90_000)=>exec(path,args,runOptions(work,signal,timeout));
  async function withScratch(task) {
    const path=await mkdtemp(join(scratch,"b-"));
    try{return await task(path);}finally{await rm(path,{recursive:true,force:true,maxRetries:8,retryDelay:150});}
  }
  function stageSignal(input) {
    const until=Math.min(input.intent.deadlineMs,input.intent.leaseUntilMs??input.intent.deadlineMs);
    const deadline=AbortSignal.timeout(Math.max(1,Math.min(295_000,until-Date.now()-1000)));
    return input.executionSignal?AbortSignal.any([deadline,input.executionSignal]):deadline;
  }

  async function metadata(videoId,work,signal) {
    required(videoPattern.test(videoId));
    if(offlineFixture)return offlineFixture.metadata(videoId);
    const {stdout}=await execute(env.YT_DLP_PATH,["--ignore-config","--no-playlist","--skip-download",
      "--no-warnings","--socket-timeout","10","--retries","1","--extractor-retries","0","--dump-single-json","--",
      "https://www.youtube.com/watch?v="+videoId],work,signal,30_000);
    return JSON.parse(stdout);
  }
  const eligible=(data,now)=>rightsVerified(data)?verifiedShortSource(data,channelIds,now):null;
  async function discover(signal) {
    return withScratch(async work=>{
      const seen=new Set(),approved=[];
      for(const channel of YOUTUBE_CHANNELS.filter(row=>row.enabled)){
        if(signal.aborted)break;
        try{
          const ids=offlineFixture?await offlineFixture.list(channel.id):
            JSON.parse((await execute(env.PYTHON_PATH,[env.BBC_DOWNLOAD_DRIVER,"discover",
              "https://www.youtube.com/channel/"+channel.id+"/videos","--limit","4"],work,signal,25_000)).stdout).ids;
          for(const id of Array.isArray(ids)?ids.slice(0,4):[]){
            if(seen.has(id)||signal.aborted)continue;
            if(!videoPattern.test(id))continue;
            try {
              const found=eligible(await metadata(id,work,signal),Date.now());
              if(found?.videoId===id&&found.channelId===channel.id){
                seen.add(id);approved.push(found);
              }
            }catch{if(signal.aborted)break;}
          }
        }catch{if(signal.aborted)break;}
      }
      return approved;
    });
  }

  async function download(input,work,signal) {
    const {source,checkpoint}=input;
    const observed=eligible(await metadata(source.videoId,work,signal),Date.now());
    required(observed?.evidenceSha256===source.evidenceSha256&&observed.videoId===source.videoId,
      "BBC_STAGING_SOURCE_REVALIDATION_FAILED");
    const log=offlineFixture?await offlineFixture.download(source.videoId,work):
      JSON.parse((await execute(env.PYTHON_PATH,[env.BBC_DOWNLOAD_DRIVER,"download",source.videoId,"--dest",work,
        "--format","m4a","--workers","1","--timeout","120","--full-decode"],work,signal,180_000)).stdout.trim());
    required(log.video_id===source.videoId&&log.full_decode===true&&["DOWNLOADED","SKIPPED_VERIFIED"].includes(log.status),
      "BBC_STAGING_DOWNLOAD_FAILED");
    const rel=relative(work,log.path);
    required(!isAbsolute(rel)&&rel&&!rel.startsWith(".."+sep)&&rel!==".."&&(await plainFile(log.path)).size<=MAX_ARTIFACT,
      "BBC_STAGING_MEDIA_INVALID");
    const bytes=await readFile(log.path),hash=sha(bytes);
    required(hash===log.sha256,"BBC_STAGING_MEDIA_INVALID");
    const {stdout}=await execute(env.FFPROBE_PATH,["-v","error","-show_entries","format=duration,format_name:stream=codec_type",
      "-of","json",log.path],work,signal,20_000);
    const info=JSON.parse(stdout),duration=Math.round(Number(info.format?.duration)*1000);
    required(Number.isSafeInteger(duration)&&duration>=1000&&duration<=120_000&&
      String(info.format.format_name).split(",").includes("m4a")&&info.streams?.some(stream=>stream.codec_type==="audio"),
      "BBC_STAGING_SHORT_MEDIA_REQUIRED");
    const pre={schema:"bbc-publication-preflight-v3",scope:"staging-private",status:"READY",media_sha256:hash,duration_ms:duration,full_decode:true};
    const caption=offlineFixture?await offlineFixture.caption(source.videoId,hash): (await evidence.operation(work,
      {op:"captions",video_id:source.videoId,media_sha256:hash,YT_DLP_PATH:env.YT_DLP_PATH},signal)).data;
    required(caption.video_id===source.videoId&&caption.media_sha256===hash,"BBC_STAGING_CAPTION_IDENTITY_MISMATCH");
    if(caption.status==="RETRYABLE"||caption.source_state==="UNKNOWN")throw Error("BBC_STAGING_CAPTION_UNCONFIRMED");
    const preBytes=json(pre),capBytes=json(caption);
    return {checkpoint:{quality_pipeline_version:3,hashes:{media:hash},v3_preflight:{...pre,sha256:sha(preBytes)},
      v3_source_caption:{status:caption.status,source_state:caption.source_state,kind:caption.kind??null,
        source_evidence:caption.source_evidence??null,sha256:sha(capBytes)}},
      artifacts:[file("media_audio",bytes,checkpoint.skill_source_sha256),file("v3_publication_preflight",preBytes,hash),file("v3_source_caption",capBytes,hash)],
      receipts:[receipt("media_validation",hash,{full_decode:true,media_sha256:hash},"bbc-v3-native-media")]};
  }

  async function transcript(input,signal) {
    const {checkpoint,source}=input, media=checkpoint.hashes.media;
    const result=await evidence.prepareTranscript({mediaBytes:await input.readArtifact(media),mediaSha256:media,
      captionBytes:await input.readArtifact(checkpoint.v3_source_caption.sha256),videoId:source.videoId,channelId:source.channelId,signal});
    if(result.path==="PUBLISHER"){
      const fragments=result.samples.map((row,index)=>({...result.plan.data.samples[index],sha256:row.sha256}));
      return {checkpoint:{p415_transcript_route:result.path,p415_transcript_sha:result.plan.sha256,p415_samples:fragments},
        artifacts:[file("v3_publisher_plan",result.plan.bytes,media),
          ...result.samples.map(row=>file("v3_publisher_sample",row.bytes,result.plan.sha256))]};
    }
    return {checkpoint:{p415_transcript_route:result.path,p415_transcript_sha:result.summary.sha256},
      artifacts:[file("asr_candidate",result.summary.bytes,media),...result.windows.map(row=>file("v3_full_asr_window",row.bytes,media))]};
  }

  async function transcriptModel(input) {
    const c=input.checkpoint, proof=decode(await input.readArtifact(c.p415_transcript_sha));
    required(input.transcriptPath===c.p415_transcript_route&&proof.media_sha256===c.hashes.media&&proof.segments?.length);
    const evidenceRows=proof.segments.map((content,index)=>({id:"segment:"+index,sha256:hashCanonical(content),content}));
    if(input.transcriptPath==="PUBLISHER"){
      for(const sample of c.p415_samples){
        const content=decode(await input.readArtifact(sample.sha256));
        evidenceRows.push({id:"sample:"+sample.index,sha256:sample.sha256,content:{source:content.source,asr:content.asr.segments}});
      }
    }
    return {task:"Review every timestamped source segment, reference sample, omissions and context. If any material doubt, decline. Return JSON with mediaSha256, transcriptSha256, contextReview, reviews (one id, sha256, accepted and rationale per row), and bilingualSrt (English + Traditional Chinese) if all accepted.",
      mediaSha256:c.hashes.media,transcriptSha256:c.p415_transcript_sha,evidenceRows};
  }

  async function acceptTranscript(input,data) {
    const c=input.checkpoint,prompt=await transcriptModel(input), media=prompt.mediaSha256,transcript=prompt.transcriptSha256;
    required(data.mediaSha256===media&&data.transcriptSha256===transcript&&data.contextReview?.trim?.().length>=12);
    exactReviews(data.reviews,prompt.evidenceRows);
    const srt=Buffer.from(required(data.bilingualSrt),"utf8");
    required(validateBbcSrt(srt.toString("utf8"),c.v3_preflight.duration_ms).ok,"BBC_STAGING_REVIEWED_DRAFT_INVALID");
    const draftSha=sha(srt),review=json(data),reviewSha=sha(review);
    const artifacts=[file("p415_bilingual_draft",srt,transcript)];
    let checkpoint, quality;
    if(input.transcriptPath==="PUBLISHER"){
      const gate={status:"ACCEPTED",media_sha256:media,caption_sha256:c.v3_source_caption.sha256,duration_ms:c.v3_preflight.duration_ms,
        plan_sha256:transcript,review_sha256:reviewSha,samples:c.p415_samples};
      checkpoint={v3_transcript_path:"PUBLISHER",v3_publisher_gate:gate};
      artifacts.push(file("v3_publisher_review",review,transcript));
      quality=receipt("publisher_caption_review",media,gate,"bbc-publisher-caption-v1");
    }else{
      const summaryBytes=await input.readArtifact(transcript);
      const summary=decode(summaryBytes);
      artifacts.push(file("asr_candidate",summaryBytes,media));
      checkpoint={v3_transcript_path:"ASR",v3_full_asr:{sha256:transcript,media_sha256:media,duration_ms:summary.duration_ms,
        decoded_coverage:summary.decoded_coverage,windows:summary.windows}};
      artifacts.push(file("muse_asr_review",review,transcript));
      quality=receipt("asr_review",media,{ok:true,decoded_coverage:"full",transcript_sha256:transcript,review_sha256:reviewSha,
        reviewed_count:summary.segments.length,review_scope:"agent_semantic_attestation"},"bbc-v3-asr-review-v1");
    }
    return {checkpoint:{...checkpoint,p415_draft_sha:draftSha},artifacts,receipts:[quality]};
  }

  async function subtitleComparison(input,work,signal) {
    const c=input.checkpoint,media=join(work,"audio.m4a"),subtitle=join(work,"subtitle.srt"),caption=join(work,"caption.json");
    await Promise.all([[c.hashes.media,media],[c.hashes.subtitle,subtitle],[c.v3_source_caption.sha256,caption]].map(async ([hash,path])=>
      writeFile(path,await input.readArtifact(hash),{flag:"wx"})));
    const args={media,subtitle,caption,video_id:input.source.videoId};
    if(c.v3_transcript_path==="PUBLISHER"){
      const gate=c.v3_publisher_gate;
      return evidence.operation(work,{...args,op:"publisher-compare",gate_sha256:hashCanonical(gate)},signal);
    }
    const windows=await Promise.all(c.v3_full_asr.windows.map(async (row,index)=>{
      const path=join(work,"window-"+index+".json");
      await writeFile(path,await input.readArtifact(row.sha256),{flag:"wx"});
      return path;
    }));
    return evidence.operation(work,{...args,op:"compare",windows},signal);
  }
  async function subtitleModel(input) {
    const {checkpoint:c}=input,comp=await input.readArtifact(c.p415_comparison_sha),comparison=decode(comp);
    required(comparison.media_sha256===c.hashes.media&&comparison.subtitle_sha256===c.hashes.subtitle,"BBC_STAGING_SUBTITLE_COMPARISON_MISMATCH");
    const evidenceRows=[];
    for(const name of ["cues","gaps","source_rows"]){
      for(const [index,content] of (comparison[name]??[]).entries())evidenceRows.push({id:name+":"+index,sha256:hashCanonical(content),content});
    }
    required(evidenceRows.some(row=>row.id.startsWith("cues:")));
    return {task:"Independently review each cue, source row and gap. Return JSON reviews with id, sha256, accepted and rationale for every row; decision must follow bbc-quality-policy-v2 and preserve material issues. Decline any unresolved doubt. Do not edit the subtitle in this phase.",
      hashes:{media:c.hashes.media,subtitle:c.hashes.subtitle},
      evidence:[c.p415_comparison_sha,...(c.v3_transcript_path==="PUBLISHER"?[c.v3_publisher_gate.review_sha256]:[])],
      transcriptPath:c.v3_transcript_path,evidenceRows,
      policy:{version:"bbc-quality-policy-v2",coverage:["boundaries_and_gaps_reviewed","english_context_reviewed","traditional_chinese_context_reviewed",
        c.v3_transcript_path==="PUBLISHER"?"complete_source_caption_with_sampled_audio":"full_audio_comparison"],
        issueFields:["id","location","rationale","evidence","severity","disposition"],materialUncertainty:"decline"}};
  }
  async function freezeSubtitle(input,data) {
    const c=input.checkpoint,prompt=await subtitleModel(input), decision=data.decision, publisher=c.v3_transcript_path==="PUBLISHER";
    exactReviews(data.reviews,prompt.evidenceRows);
    required(decision?.hashes?.media===c.hashes.media&&decision.hashes.subtitle===c.hashes.subtitle&&
      prompt.evidence.every(id=>decision.coverage?.evidence?.includes?.(id))&&
      assessBbcQualityPolicyV2(decision,publisher).decision==="SEMANTIC_ACCEPTED","BBC_STAGING_SUBTITLE_REVIEW_REQUIRED");
    const bytes=await input.readArtifact(c.hashes.subtitle),stored=json(data);
    const freeze={quality_pipeline_version:3,decision:"SEMANTIC_ACCEPTED",media_sha256:c.hashes.media,subtitle_sha256:c.hashes.subtitle,
      transcript_path:c.v3_transcript_path,comparison_sha256:c.p415_comparison_sha,decision_sha256:sha(stored),
      ...(publisher?{publisher_gate_sha256:hashCanonical(c.v3_publisher_gate)}:{})};
    return {checkpoint:{v3_freeze:freeze},artifacts:[file("bilingual_srt",bytes,c.hashes.media),file("v3_subtitle_decision",stored,c.hashes.subtitle)],
      receipts:[receipt("subtitle_review",c.hashes.subtitle,freeze,"bbc-quality-v3")]};
  }

  async function learningModel(input) {
    required(input.learningPlan?.requests?.length===1,"BBC_STAGING_SINGLE_CHUNK_REQUIRED");
    const subtitle=(await input.readArtifact(input.checkpoint.hashes.subtitle)).toString("utf8");
    const contract=decode(await readFile(join(root,"skills","learning-content","chatgpt-learning-kit","candidate-contract.json")));
    return {task:"Use the one ELP Kit request and candidateContract. Return JSON containing jobId from the Kit plan, response matching the candidateContract, and itemReviews. Review every candidate item in order against the frozen bilingual subtitle for sense, grammar, natural Traditional Chinese, relevant example, meaningful highlight and level. Each item review has index, accepted and rationale. Decline if an issue remains.",
      plan:input.learningPlan,source:subtitle,candidateContract:contract};
  }

  async function acceptLearning(input,data,work,signal) {
    const plan=input.learningPlan,expected=plan?.requests?.[0],response=data.response,reviews=data.itemReviews;
    required(plan?.requests?.length===1&&hashPattern.test(plan.jobId)&&hashPattern.test(expected?.chunkId)&&
      data.jobId===plan.jobId&&response?.chunkId===expected.chunkId&&Array.isArray(response.items)&&response.items.length&&
      Array.isArray(reviews)&&reviews.length===response.items.length&&reviews.every((r,i)=>r.index===i&&r.accepted===true&&
        typeof r.rationale==="string"&&r.rationale.trim().length>=12),"BBC_STAGING_LEARNING_REVIEW_REQUIRED");
    const src=join(work,"fixture.srt"), area=join(work,"k"), subtitleSha=input.checkpoint.hashes.subtitle;
    // Kit v1.2 uses native Windows file APIs for its content-addressed review output.
    if(process.platform==="win32"&&join(area,plan.jobId,"review-"+"0".repeat(64)+".learning.json").length>=260)
      throw Error("BBC_STAGING_KIT_SCRATCH_PATH_TOO_LONG");
    await writeFile(src,await input.readArtifact(subtitleSha),{flag:"wx"});
    const runKit=async args=>JSON.parse((await execute(env.PYTHON_PATH,[toolkit,...args],work,signal,60_000)).stdout);
    const created=await runKit(["prepare","--srt",src,"--work",area]);
    required(created.results?.length===1&&created.results[0].jobId===plan.jobId&&created.results[0].chunks===1,"BBC_STAGING_KIT_PLAN_DRIFT");
    const jobDir=join(area,plan.jobId);
    await writeFile(join(jobDir,expected.chunkId+".response.json"),json(response),{flag:"wx"});
    const assembled=await runKit(["assemble","--work",area]),row=assembled.results?.[0]??assembled.jobs?.[0];
    required((assembled.results?.length??assembled.jobs?.length)===1&&row?.status==="readyForReview"&&
      /^review-[a-f0-9]{64}\.learning\.json$/.test(row.draft),"BBC_STAGING_KIT_ASSEMBLY_FAILED");
    const draft=join(jobDir,row.draft),contents=await readFile(draft),hash=sha(contents);
    const review=json({scope:"agent_semantic_attestation",jobId:plan.jobId,chunkId:expected.chunkId,
      inputCandidateSha256:sha(json(response)),itemReviews:reviews.map((entry,index)=>({...entry,itemSha256:hashCanonical(response.items[index])}))});
    const sidecar=join(work,"fixture.learning.json");
    await writeFile(sidecar,contents,{flag:"wx"});
    const validation=await validateBbcLearningSidecar(src,sidecar,work,signal,{executable:env.PYTHON_PATH,environment:env});
    required(validation.srt_sha256===subtitleSha&&validation.learning_content_sha256===hash,"BBC_STAGING_KIT_ASSEMBLY_FAILED");
    return {checkpoint:{hashes:{media:input.checkpoint.hashes.media,subtitle:subtitleSha,learning_content:hash}},
      artifacts:[file("learning_content_candidate",contents,subtitleSha),file("p415_learning_item_review",review,hash)],
      receipts:[receipt("learning_review",hash,{kit_validation:"valid",learning_content_sha256:hash,item_review_sha256:sha(review),
        reviewed_count:reviews.length,review_scope:"agent_semantic_attestation"},"elp-kit-semantic-v1.2")]};
  }

  return Object.freeze({discover,async execute(input){
    const signal=stageSignal(input),c=input.checkpoint;
    if(input.intent.stage==="DOWNLOAD")return withScratch(work=>download(input,work,signal));
    if(input.intent.stage==="CLASSIFICATION")return transcript(input,signal);
    if(input.intent.stage==="SUBTITLE_GENERATION"){
      const provisional={...input,checkpoint:{...c,hashes:{...c.hashes,subtitle:c.p415_draft_sha}}};
      const bytes=await input.readArtifact(c.p415_draft_sha);
      const comparison=await withScratch(work=>subtitleComparison(provisional,work,signal));
      const dependency=hashCanonical({media:c.hashes.media,subtitle:c.p415_draft_sha});
      return {checkpoint:{hashes:provisional.checkpoint.hashes,p415_comparison_sha:comparison.sha256},
        artifacts:[file("bilingual_srt_candidate",bytes,c.hashes.media),
          file(c.v3_transcript_path==="PUBLISHER"?"v3_publisher_comparison":"v3_full_comparison",comparison.bytes,dependency)],
        receipts:[receipt("translation_review",c.p415_draft_sha,{ok:true,source_review_bound:true},"bbc-v3-reviewed-transcript")]};
    }
    throw Error("BBC_STAGING_NATIVE_STAGE_INVALID");
  },
    modelInput(input){
      if(input.intent.stage==="TRANSCRIPTION")return transcriptModel(input);
      if(input.intent.stage==="SUBTITLE_REVIEW")return subtitleModel(input);
      if(input.intent.stage==="LEARNING_CONTENT_GENERATION")return learningModel(input);
      throw Error("BBC_STAGING_MODEL_STAGE_INVALID");
    },
    async validateCandidate(input,text){
      const candidate=decode(Buffer.from(text,"utf8"));
      if(input.intent.stage==="TRANSCRIPTION")return acceptTranscript(input,candidate);
      if(input.intent.stage==="SUBTITLE_REVIEW")return freezeSubtitle(input,candidate);
      if(input.intent.stage==="LEARNING_CONTENT_GENERATION")return withScratch(work=>acceptLearning(input,candidate,work,stageSignal(input)));
      throw Error("BBC_STAGING_MODEL_STAGE_INVALID");
    },
  });
}
