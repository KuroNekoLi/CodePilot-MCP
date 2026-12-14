import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { canonicalBbcValidationPaths, assertBbcLibraryPath, validateBbcSrt, assessBbcQualityPolicyV2, BBC_QUALITY_POLICY_V2, subtitleDecisionTemplate, subtitleCoverageFields, subtitleRecoveryPlan } from "./bbc-quality.js";

test("bilingual SRT gate accepts sequential aligned cues and reports full structural coverage", () => {
  const srt = "\uFEFF1\r\n00:00:00,000 --> 00:00:02,000\r\nThe city council voted today.\r\n市議會今天表決。\r\n\r\n2\r\n00:00:02,100 --> 00:00:05,000\r\nThe measure takes effect next month.\r\n這項措施將於下個月生效。\r\n";
  const result = validateBbcSrt(srt, 5_000);
  assert.equal(result.ok, true);
  assert.equal(result.cue_count, 2);
  assert.deepEqual(result.errors, []);
});

test("SRT gate rejects sequence, timestamp, overlap, translation and duration failures", () => {
  const srt = "2\n00:00:00,000 --> 00:00:03,000\nThe first line.\n第一句。\n\n2\n00:00:02,000 --> 00:00:06,000\nSecond line.\n第二句。";
  const result = validateBbcSrt(srt, 4_500);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("SRT_INDEX_NOT_CONTIGUOUS:1"));
  assert.ok(result.errors.includes("SRT_OVERLAP_EXCESSIVE:2"));
  assert.ok(result.errors.includes("SRT_EXCEEDS_MEDIA_DURATION:2"));
  const missingChinese = validateBbcSrt("1\n00:00:00,000 --> 00:00:01,000\nEnglish only.", 1_000);
  assert.ok(missingChinese.errors.includes("SRT_CHINESE_TRANSLATION_MISSING:1"));
});

test("explicitly reviewed non-English cue IDs allow source-language-only transcript text", () => {
  const srt = "1\n00:00:00,000 --> 00:00:02,000\nЗдравствуйте.\n您好。";
  assert.ok(validateBbcSrt(srt, 2_000).errors.includes("SRT_ENGLISH_SOURCE_MISSING:1"));
  assert.equal(validateBbcSrt(srt, 2_000, [1]).ok, true);
});

test("artifact validation accepts an explicit isolated library root without Mac environment configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "bbc-artifact-root-")), outsideRoot = await mkdtemp(join(tmpdir(), "bbc-artifact-outside-"));
  try {
    const file = join(root, "[video].m4a");
    const outside = join(outsideRoot,"outside.m4a");
    await writeFile(file, "fixture");
    await writeFile(outside,"fixture");
    assert.equal(assertBbcLibraryPath(file, root), await realpath(file));
    assert.throws(() => assertBbcLibraryPath(outside, root), /BBC_LIBRARY_PATH_REQUIRED/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outsideRoot,{recursive:true,force:true}); }
});

function decisionFixture(issues: unknown[] = []) {
  return {policy_version:BBC_QUALITY_POLICY_V2,hashes:{media:"a".repeat(64),subtitle:"b".repeat(64)},
    coverage:{full_audio_comparison:true,boundaries_and_gaps_reviewed:true,english_context_reviewed:true,
      traditional_chinese_context_reviewed:true,evidence:["fixture full ASR + contextual review"]},issues};
}
const reviewedIssue = {id:"cue-1",location:"cue 1",rationale:"Context assessed",evidence:["fixture audio evidence"]};

test("V2 accepts a justified non-essential chant without requiring verbatim recognition",()=>{
  const r=assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity:"P2",previous_severity:"P1",
    reclassification_reason:"Background sound does not convey material information",disposition:"accepted_non_material",
    material_impact:"none",non_material_reason:"No meaningful speech or learning target omitted"}]));
  assert.equal(r.decision,"SEMANTIC_ACCEPTED");
  assert.deepEqual(r.accepted_non_material,["cue-1"]);
});
test("V2 retains all unresolved P0/P1 blockers even with acceptance labels",()=>{
  for(const severity of ["P0","P1"]){
    const r=assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity,disposition:"accepted_non_material",material_impact:"none",non_material_reason:"fixture"}]));
    assert.equal(r.decision,"REVIEW_REQUIRED");
    assert.ok(r.blockers.includes("cue-1:MATERIAL_ISSUE_UNRESOLVED"));
  }
});
test("V2 rejects unjustified P2/P3, unknown impact, and unsupported reclassification",()=>{
  for(const severity of ["P2","P3"]){
    const r=assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity,previous_severity:"P0",disposition:"accepted_non_material",material_impact:"unknown"}]));
    assert.equal(r.decision,"REVIEW_REQUIRED");
    assert.ok(r.blockers.includes("cue-1:RECLASSIFICATION_REASON_REQUIRED"));
    assert.ok(r.blockers.includes("cue-1:NON_MATERIAL_ACCEPTANCE_NOT_JUSTIFIED"));
  }
});
test("V2 accepts verified material corrections and no residual issues",()=>{
  assert.equal(assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity:"P1",disposition:"resolved"}])).decision,"SEMANTIC_ACCEPTED");
  assert.equal(assessBbcQualityPolicyV2(decisionFixture()).decision,"SEMANTIC_ACCEPTED");
});
test("V2 rejects partial ASR coverage, missing evidence and missing review hashes",()=>{
  const fixture=decisionFixture();
  fixture.coverage.full_audio_comparison=false;
  fixture.coverage.evidence=[];
  fixture.hashes.subtitle="not-a-hash";
  const r=assessBbcQualityPolicyV2(fixture);
  assert.equal(r.decision,"REVIEW_REQUIRED");
  assert.ok(r.blockers.includes("COVERAGE_INCOMPLETE:full_audio_comparison"));
  assert.ok(r.blockers.includes("COVERAGE_EVIDENCE_REQUIRED"));
  assert.ok(r.blockers.includes("REVIEW_HASH_REQUIRED:subtitle"));
});
test("V2 fails closed on missing records, unknown severity and duplicate IDs",()=>{
  assert.equal(assessBbcQualityPolicyV2(null).decision,"REVIEW_REQUIRED");
  const r=assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity:"UNKNOWN",disposition:"resolved"},{...reviewedIssue,severity:"P3",disposition:"resolved"}]));
  assert.equal(r.decision,"REVIEW_REQUIRED");
  assert.ok(r.blockers.includes("cue-1:UNKNOWN_SEVERITY"));
  assert.ok(r.blockers.includes("cue-1:ISSUE_ID_INVALID"));
});

test("V2 never coerces malformed severity into an acceptable non-material issue",()=>{
  for(const severity of [["P0"],["P1"],null,1]){
    const r=assessBbcQualityPolicyV2(decisionFixture([{...reviewedIssue,severity,disposition:"accepted_non_material",material_impact:"none",non_material_reason:"fixture"}]));
    assert.equal(r.decision,"REVIEW_REQUIRED");
    assert.ok(r.blockers.includes("cue-1:UNKNOWN_SEVERITY"));
  }
});

test("Coordinator canonical paths stage exact frozen files without mutating sources",async()=>{
  const root=await mkdtemp(join(tmpdir(),"bbc-canonical-"));
  try{
    const video="DemoV3Test1",media=join(root,"media.m4a"),subtitle=join(root,"reviewed.srt"),learning=join(root,"approved.learning.json");
    for(const [path,bytes] of [[media,"audio"],[subtitle,"subtitle"],[learning,"learning"]])await writeFile(path!,bytes!);
    const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
    const input={video_id:video,library_root:root,media_path:media,subtitle_path:subtitle,learning_content_path:learning,media_hash:sha("audio"),subtitle_hash:sha("subtitle"),learning_content_hash:sha("learning")};
    const result=await canonicalBbcValidationPaths(input);
    assert.equal(result.staged,true);
    assert.ok(result.media_path.endsWith("[DemoV3Test1].m4a"));
    assert.ok(result.subtitle_path.endsWith("[DemoV3Test1].srt"));
    assert.ok(result.learning_content_path.endsWith("[DemoV3Test1].learning.json"));
    assert.equal(await readFile(result.subtitle_path,"utf8"),"subtitle");
    assert.equal(await readFile(subtitle,"utf8"),"subtitle");
    const reused=await canonicalBbcValidationPaths({...input,...result});
    assert.equal(reused.staged,false);
    await assert.rejects(()=>canonicalBbcValidationPaths({...input,subtitle_hash:sha("wrong")}),/BBC_CANONICAL_ARTIFACT_HASH_MISMATCH/);
    const foreign=join(root,"[OtherVideo1].srt");await writeFile(foreign,"subtitle");
    await assert.rejects(()=>canonicalBbcValidationPaths({...input,subtitle_path:foreign}),/BBC_VIDEO_ID_PATH_MISMATCH/);
    await assert.rejects(()=>canonicalBbcValidationPaths({...input,video_id:"../invalid"}),/BBC_VIDEO_ID_INVALID/);
  }finally{await rm(root,{recursive:true,force:true});}
});

test("publisher coverage is explicit and cannot be substituted for ASR by a default policy caller",()=>{
  const fixture=decisionFixture();
  const coverage={...fixture.coverage,full_audio_comparison:false,complete_source_caption_with_sampled_audio:true};
  const publisher={...fixture,coverage};
  assert.equal(assessBbcQualityPolicyV2(publisher).decision,"REVIEW_REQUIRED");
  assert.equal(assessBbcQualityPolicyV2(publisher,true).decision,"SEMANTIC_ACCEPTED");
  assert.equal(assessBbcQualityPolicyV2(fixture,true).decision,"REVIEW_REQUIRED");
});

test("server decision draft binds path-specific coverage and evidence without granting acceptance",()=>{
  const media="a".repeat(64),subtitle="b".repeat(64),comparison="c".repeat(64),publisherReview="d".repeat(64);
  for(const publisher of [true,false]){
    const draft=subtitleDecisionTemplate({publisher,media,subtitle,comparison,publisherReview});
    assert.deepEqual(Object.keys(draft.coverage).filter(k=>k!=="evidence"),[...subtitleCoverageFields(publisher)]);
    assert.deepEqual(draft.coverage.evidence,publisher?[comparison,publisherReview]:[comparison]);
    assert.equal(assessBbcQualityPolicyV2(draft,publisher).decision,"REVIEW_REQUIRED");
    const reviewed={...draft,coverage:{...Object.fromEntries(subtitleCoverageFields(publisher).map(k=>[k,true])),evidence:draft.coverage.evidence}};
    assert.equal(assessBbcQualityPolicyV2(reviewed,publisher).decision,"SEMANTIC_ACCEPTED");
  }
  assert.throws(()=>subtitleDecisionTemplate({publisher:true,media,subtitle,comparison}),/DEPENDENCY_INVALID/);
  assert.throws(()=>subtitleDecisionTemplate({publisher:false,media:"invalid",subtitle,comparison}),/DEPENDENCY_INVALID/);
});

test("recovery distinguishes format, incomplete review, material issues and unknown failures",()=>{
 const a=subtitleRecoveryPlan(["DECISION_DEPENDENCY_MISMATCH","COVERAGE_INCOMPLETE:complete_source_caption_with_sampled_audio"]);
 assert.equal(a.next_action,"REPAIR_DECISION_CONTRACT");assert.equal(a.automatic_full_asr,false);
 assert.equal(a.contract_repair_attempt_budget,2);
 assert.equal(subtitleRecoveryPlan(["COVERAGE_INCOMPLETE:full_audio_comparison"]).next_action,"COMPLETE_EVIDENCE_REVIEW");
 assert.equal(subtitleRecoveryPlan(["POLICY_VERSION_REQUIRED","cue-1:MATERIAL_ISSUE_UNRESOLVED"]).next_action,"REVIEW_MATERIAL_ISSUES");
 assert.equal(subtitleRecoveryPlan(["UNKNOWN_ERROR"]).next_action,"HOLD_AND_RECONCILE");
 assert.equal(subtitleRecoveryPlan([]).next_action,"CONTINUE");
});
test("publisher clean comparison plus wrong coverage remains blocked and routes to review, not full ASR",()=>{
 const d=decisionFixture();
 const r=assessBbcQualityPolicyV2(d,true);
 assert.deepEqual(r.blockers,["COVERAGE_INCOMPLETE:complete_source_caption_with_sampled_audio"]);
 const plan=subtitleRecoveryPlan(r.blockers);
 assert.equal(plan.next_action,"COMPLETE_EVIDENCE_REVIEW");assert.equal(plan.automatic_full_asr,false);
});
