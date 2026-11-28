import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approveProjectRegistration, requestProjectRegistration } from "../workspace/registry.js";
import { getMemory, proposeMemory, queryMemories, reviewMemory, type MemoryEvidenceInput } from "./decisions.js";
import { validateMemories } from "./evidence/freshness.js";
import { openDatabase } from "./tasks.js";

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export async function registerEvidenceFixture(root: string, access: "read_only" | "read_write" = "read_write") {
  await mkdir(root);
  git(root, "init", "--quiet", "-b", "main");
  await writeFile(join(root, "source.txt"), "source-sized synthetic evidence\n");
  await writeFile(join(root, "artifact.jar"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x61]));
  git(root, "add", ".");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "fixture");
  return (await approveProjectRegistration((await requestProjectRegistration(root)).request_id, access)).project_id;
}

async function fixture(run: (scratch: string, root: string, project: string) => Promise<void>) {
  const scratch = await mkdtemp(join(tmpdir(), "memory-evidence-test-"));
  const previous = process.env.CODEPILOT_DATA_DIR;
  const previousFreshness = process.env.CODEPILOT_MEMORY_FRESHNESS_V2;
  process.env.CODEPILOT_DATA_DIR = join(scratch, "data");
  process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = "1";
  try {
    const root = join(scratch, "root");
    const project = await registerEvidenceFixture(root);
    await run(scratch, root, project);
  } finally {
    if (previous === undefined) delete process.env.CODEPILOT_DATA_DIR; else process.env.CODEPILOT_DATA_DIR = previous;
    if (previousFreshness === undefined) delete process.env.CODEPILOT_MEMORY_FRESHNESS_V2; else process.env.CODEPILOT_MEMORY_FRESHNESS_V2 = previousFreshness;
    await rm(scratch, { recursive: true, force: true });
  }
}

function propose(project_id: string, title: string, evidence: MemoryEvidenceInput[], overrides: Partial<Parameters<typeof proposeMemory>[0]> = {}) {
  return proposeMemory({ project_id, title, evidence, category: "api_fact", body: "An isolated synthetic procedure.",
    source_kind: "file", source_ref: "synthetic fixture", confidence: 1, sensitivity: "internal", scope: "project", ...overrides });
}
async function approved(...args: Parameters<typeof propose>) {
  const row = await propose(...args);
  await reviewMemory(row.memory_id, "approve");
  return row.memory_id;
}
const check = async (project: string, id: string) => (await validateMemories(project, [id])).results[0]!;

test("file evidence detects dirty bytes and related commits, and survives unrelated commits", async () => fixture(async (_scratch, root, project) => {
  const id = await approved(project, "Fixture_Route_303", [{ path: "source.txt", line_start: 1 }]);
  const head = git(root, "rev-parse", "HEAD");
  assert.equal((await check(project, id)).verification_status, "verified");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "unrelated");
  assert.notEqual(git(root, "rev-parse", "HEAD"), head);
  assert.equal((await check(project, id)).verification_status, "verified");
  const found = (await queryMemories(project, "Fixture_Route_303", 5, { mode: "lexical" })).memories[0]!;
  assert.equal(found.memory_id, id);
  assert.equal(found.verification_status, "verified");
  assert.equal(found.stale, false);
  await writeFile(join(root, "source.txt"), "content changed, same HEAD\n");
  const dirty = await check(project, id);
  assert.equal(dirty.verification_status, "needs_review");
  assert.equal(dirty.verification_evidence[0]?.result, "changed");
  await assert.rejects(getMemory(project, id), /MEMORY_NOT_FOUND/);
  assert.equal((await getMemory(project, id, true)).usable_as_current_fact, false);
  git(root, "add", "source.txt");
  git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "related");
  assert.equal((await check(project, id)).reason, "FILE_FINGERPRINT_CHANGED");
  await rm(join(root, "source.txt"));
  assert.equal((await check(project, id)).verification_evidence[0]?.result, "missing");
}));

test("artifact checksum, scoped locator safety, branch changes and Git unavailability produce explicit states", async () => fixture(async (scratch, root, project) => {
  const artifact = await approved(project, "Artifact_47", [{ evidence_type: "binary_artifact", path: "artifact.jar" }]);
  assert.equal((await check(project, artifact)).verification_status, "verified");
  await writeFile(join(root, "artifact.jar"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x62]));
  assert.equal((await check(project, artifact)).verification_status, "needs_review");
  const commit = git(root, "rev-parse", "HEAD");
  const ancestry = await approved(project, "Commit_082", [{ evidence_type: "git_commit", commit_sha: commit }]);
  assert.equal((await check(project, ancestry)).verification_status, "partial");
  const branch = await approved(project, "Branch_Proof", [{ path: "source.txt" }], { scope: "branch" });
  git(root, "checkout", "--quiet", "-b", "another");
  const notApplicable = await check(project, branch);
  assert.equal(notApplicable.applicability, "wrong_branch");
  assert.equal(notApplicable.verification_status, "unknown");
  assert.deepEqual(notApplicable.verification_evidence, []);
  await assert.rejects(getMemory(project, branch), /MEMORY_NOT_FOUND/);
  git(root, "checkout", "--quiet", "--detach", "HEAD");
  assert.equal((await check(project, ancestry)).verification_evidence[0]?.result, "unavailable");
  git(root, "checkout", "--quiet", "main");
  await rename(join(root, ".git"), join(scratch, "removed.git"));
  assert.equal((await check(project, ancestry)).verification_status, "unknown");
  await writeFile(join(scratch, "outside.txt"), "outside");
  await symlink(join(scratch, "outside.txt"), join(root, "escape.txt"));
  await assert.rejects(propose(project, "External", [{ path: "escape.txt" }]), /PATH_ESCAPE_DENIED/);
  await assert.rejects(propose(project, "Traverse", [{ path: "../outside.txt" }]), /MEMORY_EVIDENCE_PATH_DENIED/);
  await assert.rejects(propose(project, "Remote", [{ path: "https://example.invalid/config" }]), /MEMORY_EVIDENCE_PATH_DENIED/);
}));

test("Oracle or runtime observations remain unverified without an approved live validator", async () => fixture(async (_scratch, _root, project) => {
  const now = Date.now();
  const basic = { reference_id: "SavedQuery6", environment: "synthetic_env", fingerprint: "e".repeat(64) };
  const active = await approved(project, "Observed Oracle", [{ ...basic, evidence_type: "database_query",
    observed_at: new Date(now - 10_000).toISOString(), expires_at: new Date(now + 600_000).toISOString() }]);
  const expired = await approved(project, "Expired Runtime", [{ ...basic, evidence_type: "runtime_trace",
    observed_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now + 600_000).toISOString() }]);
  const db = openDatabase();
  try { db.prepare("UPDATE memory_evidence SET expires_at=? WHERE memory_id=?").run(new Date(now - 10_000).toISOString(), expired); }
  finally { db.close(); }
  const expiredCandidate = await propose(project, "Expired Candidate", [{ ...basic, evidence_type: "database_query",
    observed_at: new Date(now - 60_000).toISOString(), expires_at: new Date(now - 10_000).toISOString() }]);
  await assert.rejects(reviewMemory(expiredCandidate.memory_id, "approve"), /MEMORY_EVIDENCE_REVIEW_REQUIRED/);
  assert.equal((await check(project, active)).verification_status, "unknown");
  assert.equal((await check(project, active)).reason, "MANUAL_OBSERVATION_REVIEW_REQUIRED");
  assert.equal((await check(project, expired)).verification_status, "needs_review");
  assert.equal((await check(project, expired)).reason, "OBSERVATION_TTL_EXPIRED");
  await assert.rejects(propose(project, "Raw Oracle", [{ evidence_type: "database_query", path: "source.txt" }]), /MEMORY_EVIDENCE_OBSERVATION_REQUIRED/);
}));

test("approval rejects changed evidence and append-only refresh requires project write scope", async () => fixture(async (scratch, root, project) => {
  const candidate = await propose(project, "Approval_Race", [{ path: "source.txt" }]);
  await writeFile(join(root, "source.txt"), "changed before approval\n");
  await assert.rejects(reviewMemory(candidate.memory_id, "approve"), /MEMORY_EVIDENCE_REVIEW_REQUIRED/);
  await assert.rejects(check(project, candidate.memory_id), /MEMORY_NOT_FOUND/);
  const noEvidence = await approved(project, "No Evidence", []);
  assert.equal((await check(project, noEvidence)).verification_status, "unknown");
  const id = await approved(project, "Refresh Evidence", [{ path: "source.txt" }]);
  const other = await registerEvidenceFixture(join(scratch, "other"));
  await assert.rejects(check(other, id), /MEMORY_NOT_FOUND/);
  const db = openDatabase();
  try {
    assert.equal(db.prepare("SELECT count(*) FROM memory_evidence_verifications").pluck().get(), 0);
    await check(project, id);
    assert.equal(db.prepare("SELECT count(*) FROM memory_evidence_verifications").pluck().get(), 0);
    await validateMemories(project, [id], "refresh");
    await validateMemories(project, [id], "refresh");
    assert.equal(db.prepare("SELECT count(*) FROM memory_evidence_verifications").pluck().get(), 2);
    assert.throws(() => db.prepare("UPDATE memory_evidence_verifications SET reason='tampered'").run(), /APPEND_ONLY/);
    const request = await requestProjectRegistration(root);
    await approveProjectRegistration(request.request_id, "read_only");
    await assert.rejects(validateMemories(project, [id], "refresh"), /PROJECT_READ_ONLY/);
    assert.equal((await check(project, id)).verification_status, "verified");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { db.close(); }
}));

test("verified decisions require explicit typed provenance and historical records never remain current", async () => fixture(async (_scratch, _root, project) => {
  const userDecision = await approved(project, "Review_Constraint", [{ evidence_type: "user_decision" }], { category: "constraint", source_kind: "user" });
  const selfVerified = await check(project, userDecision);
  assert.equal(selfVerified.verification_status, "unknown");
  assert.equal(selfVerified.reason, "INDEPENDENT_DECISION_REVIEW_UNAVAILABLE");
  const prior = await approved(project, "Approved Source Decision", [], { category: "decision", source_kind: "user" });
  const withReference = await approved(project, "Linked Constraint", [{ evidence_type: "user_decision", reference_id: prior }],
    { category: "constraint", source_kind: "user" });
  assert.equal((await check(project, withReference)).verification_status, "verified");
  await reviewMemory(userDecision, "deprecate");
  const historical = await check(project, userDecision);
  assert.equal(historical.lifecycle_status, "stale");
  assert.equal(historical.verification_status, "unknown");
  assert.equal(historical.usable_as_current_fact, false);
  const unsupported = await approved(project, "Unsupported_Knowledge", [{ evidence_type: "knowledge_document", reference_id: "KB_fixture" }]);
  assert.equal((await check(project, unsupported)).verification_status, "unknown");
}));

test("external artifact authority pins project approval and bytes, fails closed on changes and revocation",async()=>fixture(async(scratch,root,project)=>{
  const {getApprovedProject}=await import("../workspace/registry.js");
  const {createHash}=await import("node:crypto");
  const path=join(scratch,"external.jar"),registry=join(scratch,"data","artifact-registry.json");
  const content=Buffer.from("synthetic external artifact");
  await writeFile(path,content);
  const entry={artifact_id:"fixture-bar",project_id:project,approval_id:(await getApprovedProject(project)).approval_id,path:await (await import("node:fs/promises")).realpath(path),sha256:createHash("sha256").update(content).digest("hex")};
  const save=async(artifacts:unknown[])=>writeFile(registry,JSON.stringify({version:1,artifacts}),{mode:0o600});
  const evidence:MemoryEvidenceInput={artifact_id:"fixture-bar",evidence_type:"binary_artifact"};
  await assert.rejects(propose(project,"Unregistered",[evidence]),/ARTIFACT_REGISTRY_UNAVAILABLE/);
  await save([entry]);
  const observation=await approved(project,"Historical SQL snapshot",[{artifact_id:"fixture-bar",evidence_type:"database_query",reference_id:"query-1",environment:"dev",observed_at:new Date(Date.now()-1000).toISOString(),expires_at:new Date(Date.now()+3600000).toISOString()}]);
  const observed=await check(project,observation);assert.equal(observed.usable_as_current_fact,false);assert.equal(observed.verification_evidence[0]?.artifact_integrity,"verified");assert.equal(observed.reason,"OBSERVATION_BYTES_VERIFIED_LIVE_STATE_UNVERIFIED");
  await assert.rejects(propose(project,"Direct path",[{...evidence,path:"source.txt"}]),/INVALID_EXTERNAL_ARTIFACT_LOCATOR/);
  const id=await approved(project,"External artifact",[evidence]);
  const current=await getMemory(project,id);assert.equal(current.usable_as_current_fact,true);
  assert.equal(current.evidence[0]?.path,null);assert.equal((current.evidence[0]?.locator as {artifact_id:string}).artifact_id,"fixture-bar");
  assert.ok(!JSON.stringify(current.evidence).includes(entry.path));
  const foreign=await registerEvidenceFixture(join(scratch,"foreign"));
  await assert.rejects(propose(foreign,"Foreign artifact",[evidence]),/ARTIFACT_NOT_AUTHORIZED/);
  const pending=await propose(project,"Pending artifact",[evidence]);
  await writeFile(path,"changed bytes");
  assert.equal((await check(project,id)).reason,"ARTIFACT_FINGERPRINT_CHANGED");
  await assert.rejects(reviewMemory(pending.memory_id,"approve"),/MEMORY_EVIDENCE_REVIEW_REQUIRED/);
  await writeFile(path,content);await save([]);
  assert.equal((await check(project,id)).usable_as_current_fact,false);
  await save([{...entry,approval_id:"wrong-approval"}]);
  await assert.rejects(propose(project,"Wrong approval",[evidence]),/ARTIFACT_NOT_AUTHORIZED/);
  await save([entry,entry]);await assert.rejects(propose(project,"Duplicate registry",[evidence]),/ARTIFACT_REGISTRY_UNAVAILABLE/);
}));

test("external nested ZIP members have independently captured fingerprints, bounded exact lookup and supersession",async()=>fixture(async(scratch,root,project)=>{
  const {getApprovedProject}=await import("../workspace/registry.js");
  const {createHash}=await import("node:crypto");
  const {realpath,readFile}=await import("node:fs/promises");
  const {buildMemoryContext}=await import("./context/builder.js");
  const {deflateRawSync}=await import("node:zlib");
  const bytes=Buffer.from("<service id='fixture'/>");
  // Minimal single-entry ZIP fixture, no external runtime dependency.
  function zip(name:string,body:Buffer){
    const n=Buffer.from(name),data=deflateRawSync(body),local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);local.writeUInt32LE(data.length,18);local.writeUInt32LE(body.length,22);local.writeUInt16LE(n.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,6);central.writeUInt16LE(8,10);central.writeUInt32LE(data.length,20);central.writeUInt32LE(body.length,24);central.writeUInt16LE(n.length,28);
    end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+n.length,12);end.writeUInt32LE(local.length+n.length+data.length,16);
    return Buffer.concat([local,n,data,central,n,end]);
  }
  const archive=zip("lib/inner.jar",zip("service.xml",bytes)),path=join(scratch,"outer.jar");
  await writeFile(path,archive);
  await writeFile(join(scratch,"data","artifact-registry.json"),JSON.stringify({version:1,artifacts:[{artifact_id:"nested",project_id:project,approval_id:(await getApprovedProject(project)).approval_id,path:await realpath(path),sha256:createHash("sha256").update(archive).digest("hex")}]}),{mode:0o600});
  const old=await approved(project,"Old observation",[]);
  const evidence:MemoryEvidenceInput={artifact_id:"nested",archive_entries:["lib/inner.jar","service.xml"]};
  const next=await propose(project,"Enriched observation",[evidence],{supersedes_id:old});
  assert.equal((await getMemory(project,old)).status,"approved");
  await reviewMemory(next.memory_id,"approve");
  const record=await getMemory(project,next.memory_id);
  assert.equal(record.usable_as_current_fact,true);
  assert.equal((record.evidence[0]?.locator as {member_sha256:string}).member_sha256,createHash("sha256").update(bytes).digest("hex"));
  assert.equal((await getMemory(project,old,true)).status,"superseded");
  const ctx=await buildMemoryContext({project_id:project,task_goal:"Enriched observation",selected_memory_ids:[next.memory_id]});
  assert.equal(ctx.sections.evidence[0]?.locator?.member_sha256,createHash("sha256").update(bytes).digest("hex"));
  await assert.rejects(propose(project,"Missing member",[{...evidence,archive_entries:["lib/inner.jar","missing.xml"]}]),/ARTIFACT_ARCHIVE_MEMBER_MISSING/);
  await assert.rejects(propose(project,"Traversal member",[{...evidence,archive_entries:["../service.xml"]}]),/INVALID_MEMORY_EVIDENCE/);
  await assert.rejects(propose(project,"No registry",[{archive_entries:["service.xml"],path:"artifact.jar"}]),/INVALID_EXTERNAL_ARTIFACT_LOCATOR/);
}));

test("evidence enrichment inventory is read-only, scoped and paginated",async()=>fixture(async(scratch,root,project)=>{
 const {evidenceInventory}=await import("./evidence/inventory.js");
 const first=await approved(project,"Missing evidence",[]);
 const second=await approved(project,"Legacy evidence",[]);
 const typed=await approved(project,"Typed source",[{path:"source.txt"}]);
 const foreign=await registerEvidenceFixture(join(scratch,"foreign"));await approved(foreign,"Foreign missing",[]);
 const db=openDatabase();try{
  db.prepare("INSERT INTO memory_evidence(id,memory_id,evidence_json) VALUES(?,?,?)").run("legacy-fixture",second,'{}');
 }finally{db.close();}
 const r=await evidenceInventory(project,1);assert.equal(r.review_leads.length,1);assert.ok(r.next_after_id);assert.equal(r.verification_performed,false);
 const next=await evidenceInventory(project,1,r.next_after_id!);assert.deepEqual(new Set([r.review_leads[0]?.memory_id,next.review_leads[0]?.memory_id]),new Set([first,second]));
 assert.equal(next.next_after_id,null);assert.ok(!JSON.stringify(r.review_leads).includes(typed));assert.equal(r.typed_schema_present,true);
}));
