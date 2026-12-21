import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec=promisify(execFile);
function safeEnvironment(){const env={...process.env};for(const key of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|FIREBASE|AUTHORIZATION|API_KEY/i.test(key))delete env[key];return env;}
import { lstatSync, readFileSync, realpathSync, mkdtempSync, copyFileSync, constants, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export type BbcSrtCue = { index: number; start_ms: number; end_ms: number; text: string };
export type BbcSrtValidation = { ok: boolean; cue_count: number; duration_ms: number | null; errors: string[]; warnings: string[]; cues: BbcSrtCue[] };
export type BbcArtifactValidation = { ok: boolean; video_id: string; media: Record<string, unknown>; subtitles: Omit<BbcSrtValidation, "cues">; learning_content: Record<string, unknown>; hashes: Record<string, string | null>; stale: boolean };

function subtitleSummary(value: BbcSrtValidation): Omit<BbcSrtValidation, "cues"> {
  const { cues: _cues, ...summary } = value;
  return summary;
}

function timeToMs(value: string): number | null {
  const match = value.match(/^(\d{2,}):(\d{2}):(\d{2}),(\d{3})$/);
  if (!match) return null;
  const [, hours, minutes, seconds, millis] = match;
  if (Number(minutes) > 59 || Number(seconds) > 59) return null;
  return (((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000) + Number(millis);
}

/** Structural SRT gate only; this does not claim English/Chinese correctness or semantic review. */
export function validateBbcSrt(text: string, durationMs?: number, nonEnglishCues: number[] = []): BbcSrtValidation {
  const errors: string[] = [], warnings: string[] = [], cues: BbcSrtCue[] = [];
  if (text.length === 0) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_EMPTY"], warnings, cues };
  if (text.length > 20_000_000) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_SIZE_LIMIT"], warnings, cues };
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const blocks = normalized.split(/\n[ \t]*\n+/).filter(block => block.trim());
  if (blocks.length > 100_000) return { ok: false, cue_count: 0, duration_ms: durationMs ?? null, errors: ["SRT_CUE_LIMIT"], warnings, cues };
  let previousStart = -1, previousEnd = -1;
  for (let at = 0; at < blocks.length; at++) {
    const lines = blocks[at]!.split("\n");
    const indexLine = lines[0]?.trim() ?? "";
    const timeLine = lines[1]?.trim() ?? "";
    const match = timeLine.match(/^(\d{2,}:\d{2}:\d{2},\d{3})\s+-->\s+(\d{2,}:\d{2}:\d{2},\d{3})(?:\s+.*)?$/);
    const index = /^\d+$/.test(indexLine) ? Number(indexLine) : NaN;
    if (!Number.isSafeInteger(index) || index !== at + 1) errors.push(`SRT_INDEX_NOT_CONTIGUOUS:${at + 1}`);
    if (!match) { errors.push(`SRT_TIME_FORMAT_INVALID:${at + 1}`); continue; }
    const start = timeToMs(match[1]!), end = timeToMs(match[2]!);
    if (start === null || end === null || end <= start) { errors.push(`SRT_TIME_RANGE_INVALID:${at + 1}`); continue; }
    if (start < previousStart) errors.push(`SRT_TIME_ORDER_INVALID:${at + 1}`);
    if (start < previousEnd - 300) errors.push(`SRT_OVERLAP_EXCESSIVE:${at + 1}`);
    if (durationMs !== undefined && end > durationMs + 1_000) errors.push(`SRT_EXCEEDS_MEDIA_DURATION:${at + 1}`);
    const cueText = lines.slice(2).join("\n").trim();
    if (!cueText) errors.push(`SRT_TEXT_EMPTY:${at + 1}`);
    if (/\uFFFD|[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(cueText)) errors.push(`SRT_INVALID_CHARACTER:${at + 1}`);
    if (!/[\u3400-\u9fff\uf900-\ufaff]/u.test(cueText)) errors.push(`SRT_CHINESE_TRANSLATION_MISSING:${at + 1}`);
    if (!/[A-Za-z]/u.test(cueText) && !nonEnglishCues.includes(index)) errors.push(`SRT_ENGLISH_SOURCE_MISSING:${at + 1}`);
    if (start > previousEnd + 10_000 && previousEnd >= 0) warnings.push(`SRT_LONG_GAP:${at + 1}`);
    cues.push({ index, start_ms: start, end_ms: end, text: cueText });
    previousStart = start; previousEnd = end;
  }
  if (blocks.length === 0) errors.push("SRT_NO_CUES");
  return { ok: errors.length === 0, cue_count: cues.length, duration_ms: durationMs ?? null, errors, warnings, cues };
}

export function assertBbcLibraryPath(path: string, explicitLibraryRoot?: string): string {
  const configured=explicitLibraryRoot?.trim()||process.env.BBC_LIBRARY_DIRECTORY?.trim();
  const defaultLibrary=process.platform==="darwin"?join(homedir(),"Library","Mobile Documents","com~apple~CloudDocs","英文學習"):null;
  const libraryPath=configured||defaultLibrary;
  if(!libraryPath)throw new Error("BBC_LIBRARY_DIRECTORY_REQUIRED");
  const library = realpathSync(libraryPath);
  const requested = resolve(path);
  const requestedStat = lstatSync(requested);
  if (!requestedStat.isFile() || requestedStat.isSymbolicLink() || requestedStat.size === 0) throw new Error("BBC_ARTIFACT_NOT_REGULAR_NONEMPTY_FILE");
  const target = realpathSync(requested);
  const rel = relative(library, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || resolve(library, rel) !== target) throw new Error("BBC_LIBRARY_PATH_REQUIRED");
  let walk = library;
  for (const part of rel.split(sep)) {
    walk = join(walk, part);
    if (lstatSync(walk).isSymbolicLink()) throw new Error("BBC_ARTIFACT_SYMLINK_FORBIDDEN");
  }
  return target;
}

async function sha256(path: string): Promise<string> {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Coordinator-only staging: never rename or mutate a frozen source. */
export async function canonicalBbcValidationPaths(input:{video_id:string;library_root:string;media_path:string;subtitle_path:string;learning_content_path:string;media_hash:string;subtitle_hash:string;learning_content_hash:string}){
  if(!/^[A-Za-z0-9_-]{11}$/.test(input.video_id))throw Error("BBC_VIDEO_ID_INVALID");
  const root=realpathSync(input.library_root);
  const entries=[
    {key:"media_path",path:input.media_path,hash:input.media_hash,ext:".m4a"},
    {key:"subtitle_path",path:input.subtitle_path,hash:input.subtitle_hash,ext:".srt"},
    {key:"learning_content_path",path:input.learning_content_path,hash:input.learning_content_hash,ext:".learning.json"}
  ] as const;
  const files=await Promise.all(entries.map(async e=>{
    const path=assertBbcLibraryPath(e.path,root);
    const ids=[...basename(path).matchAll(/\[([A-Za-z0-9_-]{11})\]/g)].map(m=>m[1]);
    if(ids.some(id=>id!==input.video_id))throw Error("BBC_VIDEO_ID_PATH_MISMATCH");
    if(!/^[a-f0-9]{64}$/i.test(e.hash)||await sha256(path)!==e.hash.toLowerCase())throw Error("BBC_CANONICAL_ARTIFACT_HASH_MISMATCH");
    return {...e,path};
  }));
  const [media,sub,learning]=files;
  if(files.every(f=>basename(f.path).includes("["+input.video_id+"]")&&basename(f.path).toLowerCase().endsWith(f.ext))&&dirname(sub!.path)===dirname(learning!.path)&&basename(sub!.path).replace(/\.srt$/i,"")===basename(learning!.path).replace(/\.learning\.json$/i,""))
    return {media_path:media!.path,subtitle_path:sub!.path,learning_content_path:learning!.path,staged:false};
  const dir=mkdtempSync(join(root,"validation-"));
  try{
    const paths={} as Record<typeof entries[number]["key"],string>;
    for(const f of files){
      const dest=join(dir,"["+input.video_id+"]"+f.ext);
      copyFileSync(f.path,dest,constants.COPYFILE_EXCL);
      if(await sha256(assertBbcLibraryPath(dest,root))!==f.hash.toLowerCase())throw Error("BBC_CANONICAL_ARTIFACT_HASH_MISMATCH");
      paths[f.key]=dest;
    }
    return {...paths,staged:true};
  }catch(e){rmSync(dir,{recursive:true,force:true});throw e;}
}

export type AudioLearningValidationInput={media_path:string|null;subtitle_path:string|null;learning_content_path:string|null;media_hash:string|null;subtitle_hash:string|null;learning_content_hash:string|null;non_english_cues?:number[];library_root?:string;signal?:AbortSignal};
export type AudioLearningValidation=Omit<BbcArtifactValidation,"video_id">;

/** Shared native validator: an audio file, bilingual SRT and ELP learning sidecar.
 * Identity and provenance are checked by the workflow, not inferred from filenames. */
export async function validateAudioLearningArtifacts(input:AudioLearningValidationInput):Promise<AudioLearningValidation>{
  return validateAudioLearningCore(input);
}
export async function validateBbcArtifacts(input:AudioLearningValidationInput&{video_id:string}):Promise<BbcArtifactValidation>{
  return {video_id:input.video_id,...await validateAudioLearningCore(input,input.video_id)};
}
async function validateAudioLearningCore(input:AudioLearningValidationInput,videoId?:string):Promise<AudioLearningValidation>{
  if (!input.media_path || !input.subtitle_path || !input.learning_content_path) throw new Error("BBC_ARTIFACT_PATHS_INCOMPLETE");
  const mediaPath = assertBbcLibraryPath(input.media_path,input.library_root), subtitlePath = assertBbcLibraryPath(input.subtitle_path,input.library_root), learningPath = assertBbcLibraryPath(input.learning_content_path,input.library_root);
  if(videoId!==undefined)for (const path of [mediaPath, subtitlePath, learningPath]) if (!basename(path).includes(`[${videoId}]`)) throw new Error("BBC_VIDEO_ID_PATH_MISMATCH");
  const {stdout:formatRaw} = await exec(process.env.FFPROBE_PATH ?? "ffprobe", ["-v", "error", "-show_entries", "format=duration,format_name", "-show_entries", "stream=codec_type", "-of", "json", mediaPath], { env:safeEnvironment(),encoding: "utf8", timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true,...(input.signal?{signal:input.signal}:{}) });
  const probe = JSON.parse(formatRaw) as { format?: { duration?: string; format_name?: string }; streams?: Array<{codec_type?: string}> };
  const durationMs = Math.round(Number(probe.format?.duration) * 1000);
  if (!Number.isSafeInteger(durationMs) || durationMs < 1000 || durationMs > 6 * 60 * 60 * 1000 || !probe.streams?.some(stream => stream.codec_type === "audio")) throw new Error("BBC_MEDIA_METADATA_INVALID");
  await exec(process.env.FFMPEG_PATH ?? "ffmpeg", ["-v", "error", "-xerror", "-i", mediaPath, "-map", "0:a:0", "-f", "null", "-"], { env:safeEnvironment(),encoding: "utf8", timeout: 15 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true,...(input.signal?{signal:input.signal}:{}) });
  const mediaHash = await sha256(mediaPath), subtitleHash = await sha256(subtitlePath);
  const subtitleText = readFileSync(subtitlePath, "utf8");
  const subtitles = validateBbcSrt(subtitleText, durationMs, input.non_english_cues ?? []);
  if (!subtitles.ok) return { ok: false, media: { decoded: true, duration_ms: durationMs, format: probe.format?.format_name ?? null }, subtitles: subtitleSummary(subtitles), learning_content: { status: "not_run_due_to_subtitle_errors" }, hashes: { media: mediaHash, subtitle: subtitleHash, learning_content: null }, stale: (input.media_hash !== null && input.media_hash !== mediaHash) || (input.subtitle_hash !== null && input.subtitle_hash !== subtitleHash) };
  const content = await validateBbcLearningSidecar(subtitlePath, learningPath,input.library_root,input.signal);
  const hashes = { media: mediaHash, subtitle: content.srt_sha256 as string, learning_content: content.learning_content_sha256 as string };
  const mismatches = [input.media_hash && input.media_hash !== hashes.media, input.subtitle_hash && input.subtitle_hash !== hashes.subtitle, input.learning_content_hash && input.learning_content_hash !== hashes.learning_content];
  const stale = mismatches.some(Boolean);
  return { ok: !stale, media: { decoded: true, duration_ms: durationMs, format: probe.format?.format_name ?? null }, subtitles: subtitleSummary(subtitles),
    learning_content: content, hashes, stale };
}

/** Reuses the bundled ELP Kit validator and verifies it receives an adjacent same-stem pair. */
export async function validateBbcLearningSidecar(srtPath: string, documentPath: string, libraryRoot?:string,signal?:AbortSignal,
  nativePython?:{readonly executable:string;readonly environment:NodeJS.ProcessEnv}): Promise<Record<string, unknown>> {
  const srt = assertBbcLibraryPath(srtPath,libraryRoot), document = assertBbcLibraryPath(documentPath,libraryRoot);
  if (dirname(srt) !== dirname(document) || basename(srt).replace(/\.srt$/i, "") !== basename(document).replace(/\.learning\.json$/i, "")) throw new Error("BBC_SIDECAR_STEM_MISMATCH");
  const kit = fileURLToPath(new URL("../../skills/learning-content/chatgpt-learning-kit/learning_kit.py", import.meta.url));
  const python=nativePython?.executable??process.env.PYTHON_PATH??(process.platform==="win32"?"python":"python3");
  if(nativePython&&!isAbsolute(python))throw Error("BBC_NATIVE_PYTHON_REQUIRED");
  const env=nativePython?{...nativePython.environment,PYTHONUTF8:"1"}:safeEnvironment();
  const {stdout:output} = await exec(python, [kit, "validate", "--srt", srt, "--document", document], { env,encoding: "utf8", timeout: 120_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,...(signal?{signal}:{}) });
  const report = JSON.parse(output) as Array<Record<string, unknown>>;
  return { status: "valid", srt_path: srt, learning_content_path: document, srt_sha256: await sha256(srt), learning_content_sha256: await sha256(document), kit_report: report };
}

export const BBC_QUALITY_POLICY_V2 = "bbc-quality-policy-v2";
export const BBC_AGENT_CONTRACT_VERSION = "bbc-agent-contract-v1";
export function subtitleCoverageFields(publisher:boolean,original=false){
  return [original?"complete_original_script_comparison":publisher?"complete_source_caption_with_sampled_audio":"full_audio_comparison","boundaries_and_gaps_reviewed","english_context_reviewed","traditional_chinese_context_reviewed"] as const;
}
/** A draft only. Evidence identities are supplied by the verified comparison path;
 * semantic coverage and issues still require actual review. */
export function subtitleDecisionTemplate(input:{publisher:boolean;original?:boolean;media:string;subtitle:string;comparison:string;publisherReview?:string}){
  const ids=[input.media,input.subtitle,input.comparison,...(input.publisher?[input.publisherReview]:[])];
  if(ids.some(x=>typeof x!=="string"||!/^[a-f0-9]{64}$/.test(x)))throw Error("BBC_V3_DECISION_TEMPLATE_DEPENDENCY_INVALID");
  return {
    policy_version:BBC_QUALITY_POLICY_V2,
    hashes:{media:input.media,subtitle:input.subtitle},
    coverage:{...Object.fromEntries(subtitleCoverageFields(input.publisher,input.original).map(key=>[key,false])),evidence:[input.comparison,...(input.publisher?[input.publisherReview!]:[])]},
    issues:[] as unknown[]
  };
}
export const SUBTITLE_DECISION_GUIDANCE="Copy decision_template; review the referenced comparison and actual content before setting coverage true or adding issues. P2/P3 without material learning impact may be accepted_non_material with a reason and evidence; unresolved P0/P1 must be corrected or held. Do not claim full audio comparison on the publisher path. Missing coverage or malformed fields require review/contract repair, not automatic full ASR.";


/** Advisory recovery contract: deterministic classification, never a publication authorization.
 * Preserve the original issues and reviewed evidence when repairing a draft. */
export function subtitleRecoveryPlan(blockers:readonly string[]){
  const contract:string[]=[],material:string[]=[],review:string[]=[],unknown:string[]=[];
  const contractCodes=new Set(["POLICY_VERSION_REQUIRED","REVIEW_HASH_REQUIRED","DECISION_DEPENDENCY_MISMATCH","ISSUE_LIST_REQUIRED","ISSUE_ID_INVALID","UNKNOWN_SEVERITY","UNKNOWN_PREVIOUS_SEVERITY"]);
  const reviewCodes=new Set(["COVERAGE_INCOMPLETE","COVERAGE_EVIDENCE_REQUIRED","EVIDENCE_OR_RATIONALE_MISSING","RECLASSIFICATION_REASON_REQUIRED","NON_MATERIAL_ACCEPTANCE_NOT_JUSTIFIED"]);
  for(const blocker of blockers){
    const parts=blocker.split(":");
    if(parts.at(-1)==="MATERIAL_ISSUE_UNRESOLVED")material.push(blocker);
    else if(contractCodes.has(parts[0]!)||contractCodes.has(parts.at(-1)!))contract.push(blocker);
    else if(reviewCodes.has(parts[0]!)||reviewCodes.has(parts.at(-1)!))review.push(blocker);
    else unknown.push(blocker);
  }
  const next_action=unknown.length?"HOLD_AND_RECONCILE":material.length?"REVIEW_MATERIAL_ISSUES":contract.length?"REPAIR_DECISION_CONTRACT":review.length?"COMPLETE_EVIDENCE_REVIEW":"CONTINUE";
  return {schema:"bbc-quality-recovery-v1",next_action,contract_blockers:contract,review_blockers:review,material_blockers:material,unknown_blockers:unknown,
    automatic_full_asr:false,contract_repair_attempt_budget:2,targeted_asr_attempt_budget:3,
    guidance:next_action==="REVIEW_MATERIAL_ISSUES"?"Correct material errors or verify a bounded disputed span using targeted ASR. If unresolved after the existing budget, hold or select another video. Publisher fallback requires an actual source/audio discrepancy, not a decision-format error.":next_action==="REPAIR_DECISION_CONTRACT"||next_action==="COMPLETE_EVIDENCE_REVIEW"?"Reuse the current comparison and repair the decision from the server draft. Preserve actual issues, do not invent coverage or discard adverse evidence. Submit a new registered decision and request ID. After two unsuccessful repairs, hold and select another video.":next_action==="HOLD_AND_RECONCILE"?"Unknown blocker: reconcile current state; hold rather than retry blindly.":"Proceed only through the normal validated stage transition."};
}

type QualityObject = Record<string, unknown>;
function qualityObject(value: unknown): QualityObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as QualityObject : {};
}
function qualityText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}
function qualityEvidence(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(qualityText);
}
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** Consistency check of the agent's evidence-backed decision, NOT a semantic oracle or publication gate. */
export function assessBbcQualityPolicyV2(input: unknown, verifiedPublisherPath=false, originalPath=false): {
  policy_version: string; decision: "SEMANTIC_ACCEPTED" | "REVIEW_REQUIRED";
  blockers: string[]; accepted_non_material: string[];
} {
  const r = qualityObject(input), blockers: string[] = [], accepted: string[] = [];
  if (r.policy_version !== BBC_QUALITY_POLICY_V2) blockers.push("POLICY_VERSION_REQUIRED");
  const hashes = qualityObject(r.hashes);
  for (const key of ["media", "subtitle"]) {
    if (typeof hashes[key] !== "string" || !SHA256_PATTERN.test(hashes[key] as string)) blockers.push("REVIEW_HASH_REQUIRED:" + key);
  }
  const coverage = qualityObject(r.coverage);
  for (const key of subtitleCoverageFields(verifiedPublisherPath,originalPath)) {
    if (coverage[key] !== true) blockers.push("COVERAGE_INCOMPLETE:" + key);
  }
  if (!qualityEvidence(coverage.evidence)) blockers.push("COVERAGE_EVIDENCE_REQUIRED");
  if (!Array.isArray(r.issues)) blockers.push("ISSUE_LIST_REQUIRED");
  const seen = new Set<string>();
  for (const [at, raw] of (Array.isArray(r.issues) ? r.issues : []).entries()) {
    const issue = qualityObject(raw), id = qualityText(issue.id) ? String(issue.id) : "index-" + at;
    const prefix = id + ":";
    if (!qualityText(issue.id) || seen.has(id)) blockers.push(prefix + "ISSUE_ID_INVALID");
    seen.add(id);
    if (!qualityText(issue.location) || !qualityText(issue.rationale) || !qualityEvidence(issue.evidence)) blockers.push(prefix + "EVIDENCE_OR_RATIONALE_MISSING");
    const severity = issue.severity, disposition = issue.disposition;
    if (typeof severity !== "string" || !["P0","P1","P2","P3"].includes(severity)) {
      blockers.push(prefix + "UNKNOWN_SEVERITY"); continue;
    }
    if (issue.previous_severity !== undefined) {
      const previous = issue.previous_severity;
      if (typeof previous !== "string" || !["P0","P1","P2","P3"].includes(previous)) blockers.push(prefix + "UNKNOWN_PREVIOUS_SEVERITY");
      else if (Number(previous[1]) < Number(String(severity)[1]) && !qualityText(issue.reclassification_reason)) blockers.push(prefix + "RECLASSIFICATION_REASON_REQUIRED");
    }
    if (disposition === "resolved") continue;
    if (severity === "P0" || severity === "P1") {
      blockers.push(prefix + "MATERIAL_ISSUE_UNRESOLVED"); continue;
    }
    if (disposition !== "accepted_non_material" || issue.material_impact !== "none" ||
        !qualityText(issue.non_material_reason)) {
      blockers.push(prefix + "NON_MATERIAL_ACCEPTANCE_NOT_JUSTIFIED"); continue;
    }
    accepted.push(id);
  }
  return {policy_version:BBC_QUALITY_POLICY_V2,decision:blockers.length?"REVIEW_REQUIRED":"SEMANTIC_ACCEPTED",blockers,accepted_non_material:accepted};
}
