import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// The reviewed runner emits only the two pure modules to an isolated directory.
const compiled = process.env.P2A_COMPILED_ROOT;
assert.ok(compiled, "Use the scoped offline runner, never a product bootstrap");
const p = await import(pathToFileURL(`${compiled}/schedule-policy.js`).href);
const r = await import(pathToFileURL(`${compiled}/schedule-reducer.js`).href);
const bundle = JSON.parse(readFileSync(new URL("./fixtures/scheduler-phase-01c-vectors.json", import.meta.url), "utf8"));
assert.equal(bundle.cases.length, 105);
const hash = value => p.commandDigest(value);
const scope = { environment: "synthetic", workflowId: "youtube-v1", target: { project: "demo-p2a", database: "default", bucket: "demo-p2a-bucket", ownerUid: "synthetic-owner" } };
const flags = { toolsVisible: true, timer: true, scheduledAdmission: true, executor: true, autopublish: true };
const resources = { manualHeadroomVerified: true, manualDemand: false, automaticSlots: 1, watermarksSafe: true };
const D = "2026-12-11";
const date = day => ({ D, "D+1": "2026-12-12", "D+3": "2026-12-14" })[day];
const video = id => /^[a-h]$/.test(id) ? id.repeat(11) : hash(id).slice(0, 11);
const contract = label => ({ repositoryRevision: "0".repeat(40), contractDigest: hash(label), schemaVersion: 11, workerContract: "aa-worker-1", publisherContract: "aa-pub1", catalogProtocol: 3,
  qualityPolicyDigest: hash("quality"), validatorDigest: hash("validator"), kitDigest: hash("kit") });
const binding = (id = "p1", v = id) => ({ publicationId: id, generation: 1, manifestHash: hash(`manifest:${id}`), target: scope.target, videoId: video(v),
  mediaHash: hash("media"), subtitleHash: hash("subtitle"), learningHash: hash("learning"), catalogHash: hash("catalog"), qualityReceiptId: "quality1", qualityDigest: hash("quality"), publisherContract: "aa-pub1", catalogProtocol: 3 });
const source = (id, publishedAtMs = p.dayWindow(D).startMs) => ({ videoId: video(id), channelId: "channel1", publishedAtMs, precision: "ACTUAL", provenanceVerified: true, playback: "VOD" });
const ownership = { submittedFence: 7, currentFence: 7 };
const policyBinding = (policy, businessDate, runId) => Object.freeze({
  scheduleId: policy.scheduleId, businessDate, runId, scheduleRevision: policy.revision, policyDigest: hash(policy)
});

function harness(targetCount = 5) {
  let state = r.emptyProjection(scope); let clock = { observedThroughMs: p.FIRST_SCHEDULER_INSTANT }; let seq = 0; let now = p.dayWindow(D).dueMs;
  let occurrencePolicyBindings = [];
  const context = (changes = {}) => ({ scope, principal: "owner1", requestId: `request${++seq}`, nowMs: now, authorized: true, canManage: true, canReconcile: true,
    runtimeAdmitted: true, grantActive: true, clockVerified: true, clock, occurrencePolicyBindings, maintenance: false, ownerValid: true, flags, manualVideoIds: [], resources, materialLookup: { checked: true, existingVideoIds: [] }, ...changes });
  const apply = (command, changes = {}, requireSuccess = true) => {
    const facts = context(changes);
    // Simulate the owning authority from the schedule at creation. Subsequent calls
    // retain these bindings independently of changes to the Run projection.
    const schedule = command.type === "OCCUR" ? state.schedules.find(s => s.scheduleId === command.scheduleId) : undefined;
    if (schedule && p.validBusinessDate(command.businessDate) && !Object.hasOwn(changes, "occurrencePolicyBindings") &&
        !occurrencePolicyBindings.some(b => b.scheduleId === schedule.scheduleId && b.businessDate === command.businessDate)) {
      facts.occurrencePolicyBindings = [...occurrencePolicyBindings, policyBinding(schedule, command.businessDate, command.runId)];
    }
    const result = r.reduceScheduler(state, command, facts);
    clock = result.clock;
    if (requireSuccess) assert.equal(result.decision.ok, true, JSON.stringify(result.decision));
    if (result.decision.ok && ["OCCURRENCE_CREATED", "MISSED"].includes(result.decision.value)) {
      occurrencePolicyBindings = facts.occurrencePolicyBindings;
    }
    if (result.decision.ok) state = result.state;
    return result;
  };
  const create = (scheduleId = "s") => {
    apply({ type: "CREATE_SCHEDULE", policy: { scheduleId, scope, revision: 1, status: "DRAFT", startMinute: 480, targetCount, physicalDayCap: 5, allowedChannelIds: ["channel1"] } });
    apply({ type: "CONTROL_SCHEDULE", scheduleId, expectedRevision: 1, action: "ACTIVATE" });
  };
  const occur = (businessDate = D, runId = "run1", scheduleId = "s") => apply({ type: "OCCUR", scheduleId, businessDate, runId });
  const start = (runId = "run1") => apply({ type: "TRANSITION_RUN", runId, next: "ACTIVE" });
  const reserve = (id, runId = "run1", v = id) => apply({ type: "RESERVE_PUBLICATION", runId, binding: binding(id, v), source: source(v, p.dayWindow(state.runs.find(x => x.runId === runId).businessDate).startMs), qualityVerified: true });
  const dispatch = (id, runId = "run1") => apply({ type: "RECORD_DISPATCH", runId, publicationId: id, qualityVerified: true, ownership });
  const observe = (id, effectState = "VERIFIED", effectAtMs = now, runId = "run1") => apply({ type: "OBSERVE_EFFECT", runId, publicationId: id, state: effectState, effectAtMs,
    evidenceDigest: effectState === "UNKNOWN" ? null : hash(`effect:${id}`), ownership });
  const receipt = (id, runId = "run1", changes = {}) => apply({ type: "RECORD_RECEIPT", runId, publicationId: id, binding: binding(id), qualityVerified: true, catalogMatched: true, ownership, ...changes });
  const credit = id => { reserve(id); dispatch(id); observe(id); receipt(id); };
  return { context, apply, create, occur, start, reserve, dispatch, observe, receipt, credit, get state() { return state; }, set state(value) { state = value; }, get now() { return now; }, set now(value) { now = value; } };
}
function active(target = 5) { const h = harness(target); h.create(); h.occur(); h.start(); return h; }
function mapBinding(x) {
  return { publicationId: x.publication, generation: x.generation, manifestHash: hash(x.manifest), target: { ...scope.target, project: x.target }, videoId: video(x.video), mediaHash: hash(x.media),
    subtitleHash: hash(x.subtitle), learningHash: hash(x.learning), catalogHash: hash(x.catalog), qualityReceiptId: "quality1", qualityDigest: hash("quality"), publisherContract: x.protocol, catalogProtocol: x.catalog_protocol };
}
const booleanDecision = (decision, yes, no) => decision.ok ? yes : no;

// Fixture-shape adapters only. All policy decisions below come from candidate TS exports.
function runVector(v) {
  const x = v.input;
  switch (v.kind) {
    case "schema": {
      const expected = { schemaVersion: x.expected, contractDigest: hash("schema"), epoch: "epoch1" };
      const root = x.empty ? { kind: "EMPTY" } : { kind: "EXISTING", schemaVersion: x.actual, contractDigest: x.metadata ? expected.contractDigest : null, epoch: x.metadata ? "epoch1" : null };
      const result = p.schemaAdmission(root, expected, x.explicit_init, true); return result.ok ? result.value : "REJECT_SCHEMA";
    }
    case "version": return booleanDecision(p.runtimeAdmission(contract(x.expected), x.actual === null ? null : contract(x.actual), x.authorized), "ADMIT", "REJECT_VERSION_OR_SCOPE");
    case "occurrence": {
      const h = harness(); h.create();
      for (const [index, tick] of x.ticks.entries()) {
        h.now = p.dayWindow(date(tick.day)).dueMs;
        const s = h.state.schedules[0];
        if (index && s.revision === 2 && tick.revision === 2) h.apply({ type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 480, targetCount: 5 });
        h.occur(date(tick.day), `run${index}`);
      }
      return h.state.runs.length;
    }
    case "cas": return booleanDecision(p.compareRevision(x.current, x.expected), "APPLY", "CONFLICT");
    case "replay": return booleanDecision(p.replayDecision(hash(x.old_hash), hash(x.new_hash)), "REPLAY", "CONFLICT");
    case "claim": {
      const lane = (kind, runId) => kind === "MANUAL" ? { kind } : { kind, runId };
      const result = p.laneAdmission(x.route, lane(x.request_lane, x.request_run), lane(x.job_lane, x.job_run), x.version_ok);
      return result.ok ? result.value : result.reason;
    }
    case "collision": return p.ownershipCollision(x.first_lane, x.explicit, x.live_lease, x.possible_effect);
    case "source": return booleanDecision(p.sourceAdmission({ ...source("source"), publishedAtMs: x.published, precision: x.precision.toUpperCase(), provenanceVerified: x.provenance, playback: x.live ? "LIVE" : "VOD" },
      { startMs: x.start, deadlineMs: x.end }, x.end - 1), "ELIGIBLE", "INELIGIBLE");
    case "date": {
      const result = p.parseOffsetInstant(x.instant); return result.ok ? p.taipeiBusinessDate(result.value) : "REJECT_OFFSET";
    }
    case "selection": {
      const ids = new Map(x.eligible_ids.map(id => [video(id), id]));
      const result = p.selectCandidates(x.eligible_ids.map(id => source(id, x.published_order[id])), { startMs: 0, deadlineMs: 100 }, x.target, ["channel1"], 99);
      assert.equal(result.ok, true); return result.value.map(s => ids.get(s.videoId));
    }
    case "dispatch": return booleanDecision(p.dispatchAdmission({ flags: Object.fromEntries(Object.keys(flags).map(k => [k, x.flag])), grantActive: x.grant, versionAdmitted: x.version_ok,
      ownerValid: x.owner_ok, qualityVerified: x.quality_ok, maintenance: x.maintenance, status: x.status, nowMs: x.now, dueMs: x.due, deadlineMs: x.deadline, resources }), "AUTHORIZE", "STOP");
    case "receipt": {
      const result = p.receiptAdmission(mapBinding(x.actual_binding), mapBinding(x.expected_binding), x.quality, x.catalog, x.already_recorded, x.accepted_at, x.deadline);
      return result.ok ? result.value : "REJECT";
    }
    case "reservation": return booleanDecision(p.reservationAdmission(x.credit, x.possible, x.target, x.physical, x.possible_today, x.cap), "RESERVE", "STOP");
    case "budget": {
      const budget = b => ({ calls: b.calls, tokens: b.tokens, currencyMinor: b.currency });
      return booleanDecision(p.budgetAdmission(budget(x.limit), budget(x.used), budget(x.unknown), budget(x.request)), "CALL", "STOP");
    }
    case "carry": {
      const effects = x.prior_effects.map(e => ({ scope, lane: "SCHEDULED", publicationId: e.publication_id, dispatchDate: D, state: e.state,
        effectDate: e.effect_day === null ? null : date(e.effect_day), evidenceDigest: e.state === "UNKNOWN" ? null : hash("proof") }));
      const debits = Array.from({ length: x.known_today }, (_, i) => ({ scope, lane: "SCHEDULED", publicationId: `known${i}`, effectDate: date(x.today), evidenceDigest: hash(`known${i}`) }));
      const result = p.carryBarrier(scope, date(x.today), effects, debits);
      return { barrier: result.barrier, new_slots: result.newSlots };
    }
    case "recovery": {
      const result = p.recoveryDecision(x.effect, x.submitted_fence, x.current_fence); return result.ok ? result.value : result.reason;
    }
    case "state": {
      const h = active(2);
      if (x.current === "PARTIAL") {
        h.credit("p1");
        if (x.action === "late_receipt") { h.reserve("p2"); h.dispatch("p2"); h.observe("p2"); }
        h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "SHORTFALL" }); h.apply({ type: "FINALIZE_RUN", runId: "run1" });
      } else if (x.current === "CLOSING") h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "SHORTFALL" });
      else if (x.current === "CANCELLED") { h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "CANCELLED" }); h.apply({ type: "FINALIZE_RUN", runId: "run1" }); }
      assert.equal(h.state.runs[0].status, x.current);
      if (x.action === "late_receipt") {
        const before = h.state.runs[0].credits.length; h.receipt("p2"); assert.equal(h.state.runs[0].credits.length, before);
        return h.state.runs[0].late.length === 1 ? "APPEND_LATE_ONLY" : "INVALID";
      }
      const result = h.apply({ type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another-id" });
      return result.decision.value;
    }
    default: throw Error(`Unmapped vector family: ${v.kind}`);
  }
}
for (const vector of bundle.cases) test(`Phase1C/${vector.kind}/${vector.id}`, () => assert.deepEqual(runVector(vector), vector.expected));

test("canonical command digest sorts keys and separates different payloads", () => {
  assert.equal(hash({ a: 1, b: [2, 3] }), hash({ b: [2, 3], a: 1 }));
  assert.notEqual(hash({ a: 1 }), hash({ a: "1" }));
});
test("canonical digest rejects cycles, non-finite values, sparse arrays and getters without invoking them", () => {
  const cyclic = {}; cyclic.self = cyclic;
  let invoked = false; const getter = { get a() { invoked = true; return 1; } };
  for (const value of [cyclic, NaN, Infinity, undefined, new Array(2), getter, new Date(0)]) assert.throws(() => hash(value), p.PolicyInputError);
  assert.equal(invoked, false);
});
test("policy clock validates calendar, leap days, explicit offset and host-independent Taipei dates", () => {
  for (const value of ["2026-02-30T00:00:00Z", "2026-12-11T24:00:00Z", "2026-12-11T00:00:00+14:01", "not-time"]) assert.equal(p.parseOffsetInstant(value).ok, false);
  assert.equal(p.parseOffsetInstant("2024-02-29T00:00:00Z").ok, true);
  assert.equal(p.dayWindow(D).deadlineMs - p.dayWindow(D).startMs, 86400000);
});
test("complete runtime set checks every pin and rejects missing fields and protocol fallback", () => {
  const required = contract("aa1");
  for (const key of Object.keys(required)) { const actual = { ...required }; delete actual[key]; assert.equal(p.runtimeAdmission(required, actual, true).ok, false); }
  assert.equal(p.runtimeAdmission(required, { ...required, catalogProtocol: 2 }, true).ok, false);
});
test("default flags are all off and cannot authorize a dispatch", () => {
  assert.equal(Object.values(p.DEFAULT_FLAGS).some(Boolean), false);
  const h = active(); h.reserve("p1"); const before = h.state;
  const result = h.apply({ type: "RECORD_DISPATCH", runId: "run1", publicationId: "p1", qualityVerified: true, ownership }, { flags: p.DEFAULT_FLAGS }, false);
  assert.equal(result.decision.ok, false); assert.equal(result.state, before);
});
test("scoped carry ignores foreign and manual effects while current scope stays blocked", () => {
  const unknown = { scope, lane: "SCHEDULED", publicationId: "p", dispatchDate: D, state: "UNKNOWN", effectDate: null, evidenceDigest: null };
  assert.equal(p.carryBarrier(scope, "2026-12-12", [unknown], []).barrier, true);
  assert.equal(p.carryBarrier(scope, "2026-12-12", [{ ...unknown, lane: "MANUAL" }], []).newSlots, 5);
  assert.equal(p.carryBarrier(scope, "2026-12-12", [{ ...unknown, scope: { ...scope, environment: "other" } }], []).newSlots, 5);
});
test("conflicting duplicate effects cannot clear an unknown barrier by last-write-wins", () => {
  const unknown = { scope, lane: "SCHEDULED", publicationId: "p", dispatchDate: D, state: "UNKNOWN", effectDate: null, evidenceDigest: null };
  const cleared = { ...unknown, state: "PROVEN_NO_EFFECT", evidenceDigest: hash("proof") };
  for (const order of [[unknown, cleared], [cleared, unknown]]) { const result = p.carryBarrier(scope, "2026-12-12", order, []); assert.equal(result.barrier, true); assert.equal(result.reason, "CONFLICT"); }
});
test("carry settlement applies once even when already present in durable debit input", () => {
  const effect = { scope, lane: "SCHEDULED", publicationId: "p", dispatchDate: D, state: "VERIFIED", effectDate: "2026-12-12", evidenceDigest: hash("proof") };
  const first = p.carryBarrier(scope, "2026-12-12", [effect], []);
  const replay = p.carryBarrier(scope, "2026-12-12", [effect], first.debitsToApply);
  assert.equal(first.newSlots, 4); assert.equal(replay.newSlots, 4); assert.equal(replay.debitsToApply.length, 0);
});
test("unproven no-effect and contradictory effect-day evidence retain barriers", () => {
  const e = { scope, lane: "SCHEDULED", publicationId: "p", dispatchDate: D, state: "PROVEN_NO_EFFECT", effectDate: null, evidenceDigest: null };
  assert.equal(p.carryBarrier(scope, "2026-12-12", [e], []).barrier, true);
  const verified = { ...e, state: "VERIFIED", effectDate: "2026-12-12", evidenceDigest: hash("proof") };
  const debit = { scope, lane: "SCHEDULED", publicationId: "p", effectDate: D, evidenceDigest: hash("proof") };
  assert.equal(p.carryBarrier(scope, "2026-12-12", [verified], [debit]).reason, "CONFLICT");
});
test("malformed counts, overflow, negative budgets and a raised physical cap fail closed", () => {
  for (const bad of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(p.reservationAdmission(bad, 0, 5, 0, 0).ok, false);
  assert.equal(p.reservationAdmission(0, 0, 5, 0, 0, 6).ok, false);
  const one = { calls: 1, tokens: 1, currencyMinor: 1 };
  assert.equal(p.budgetAdmission(one, { ...one, tokens: -1 }, one, one).ok, false);
});
test("reducer replay returns the same projection, changed body conflicts, revoked scope cannot replay", () => {
  const h = harness(); const cmd = { type: "CREATE_SCHEDULE", policy: { scheduleId: "s", scope, revision: 1, status: "DRAFT", startMinute: 480, targetCount: 5, physicalDayCap: 5, allowedChannelIds: ["channel1"] } };
  const ctx = h.context({ requestId: "stable" });
  const first = r.reduceScheduler(h.state, cmd, ctx); assert.equal(first.decision.ok, true);
  const retry = { ...ctx, clock: first.clock };
  const replay = r.reduceScheduler(first.state, cmd, retry); assert.equal(replay.state, first.state); assert.match(replay.decision.value, /^REPLAY:/);
  assert.equal(r.reduceScheduler(first.state, { ...cmd, policy: { ...cmd.policy, targetCount: 2 } }, retry).decision.reason, "REQUEST_CONFLICT");
  assert.equal(r.reduceScheduler(first.state, cmd, { ...retry, authorized: false }).decision.ok, false);
});
test("reducer never aliases caller policy objects or mutates earlier snapshots", () => {
  const h = harness(); const initial = structuredClone(h.state); h.create(); assert.deepEqual(initial.schedules, []);
  const previous = h.state; const serial = JSON.stringify(previous); h.occur(); h.start(); h.reserve("p1");
  assert.equal(JSON.stringify(previous), serial);
  const cmd = { type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 481, targetCount: 2 };
  h.apply(cmd); cmd.targetCount = 5; assert.equal(h.state.schedules[0].targetCount, 2); assert.equal(h.state.runs[0].snapshot.targetCount, 5);
});
test("same occurrence remains unique after policy edit and repeated proposed run IDs", () => {
  const h = active(); const original = h.state.runs[0];
  h.apply({ type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 600, targetCount: 2 }); h.occur(D, "different");
  assert.equal(h.state.runs.length, 1); assert.deepEqual(h.state.runs[0], original);
});
test("pause after prepare stops dispatch; explicit resume preserves the run", () => {
  const h = active(); h.reserve("p1"); h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "PAUSE" });
  assert.equal(h.apply({ type: "RECORD_DISPATCH", runId: "run1", publicationId: "p1", qualityVerified: true, ownership }, {}, false).decision.ok, false);
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 3, action: "RESUME" }); h.dispatch("p1");
  assert.equal(h.state.runs.length, 1);
});
test("cancel is terminal and preserves dispatched reconciliation while releasing never-sent reservations", () => {
  const h = active(); h.reserve("p1"); h.reserve("p2"); h.dispatch("p1");
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "CANCEL" });
  assert.equal(h.state.runs[0].reservations.find(x => x.binding.publicationId === "p2").status, "ABANDONED");
  h.observe("p1"); h.receipt("p1"); assert.equal(h.state.runs[0].credits.length, 0); assert.equal(h.state.runs[0].late.length, 1);
  assert.equal(h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 3, action: "RESUME" }, {}, false).decision.reason, "SCHEDULE_CANCELLED");
});
test("deadline after prepare rejects a new dispatch at the exclusive boundary", () => {
  const h = active(); h.reserve("p1"); h.now = p.dayWindow(D).deadlineMs;
  assert.equal(h.apply({ type: "RECORD_DISPATCH", runId: "run1", publicationId: "p1", qualityVerified: true, ownership }, {}, false).decision.reason, "DISPATCH_STOPPED");
});
test("late physical settlement debits today before admitting the next run and never earns next-day credit", () => {
  const h = active(); h.reserve("oldpub"); h.dispatch("oldpub");
  h.now = p.dayWindow(D).deadlineMs + 1000; h.observe("oldpub", "VERIFIED", h.now); h.receipt("oldpub");
  assert.equal(h.state.runs[0].credits.length, 0); assert.equal(h.state.runs[0].late.length, 1);
  h.now = p.dayWindow("2026-12-12").dueMs; h.occur("2026-12-12", "run2"); h.start("run2");
  for (let i = 0; i < 4; i++) h.reserve(`today${i}`, "run2");
  const fifth = h.apply({ type: "RESERVE_PUBLICATION", runId: "run2", binding: binding("today4"), source: source("today4", p.dayWindow("2026-12-12").startMs), qualityVerified: true }, {}, false);
  assert.equal(fifth.decision.reason, "CAPACITY_EXHAUSTED"); assert.equal(h.state.physicalDebits.length, 1);
});
test("an unknown prior-day effect survives a new schedule ID and blocks new scope admissions", () => {
  const h = active(); h.reserve("p1"); h.dispatch("p1"); h.observe("p1", "UNKNOWN", null);
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "CANCEL" });
  h.now = p.dayWindow("2026-12-12").dueMs; h.create("replacement"); h.occur("2026-12-12", "run2", "replacement"); h.start("run2");
  const result = h.apply({ type: "RESERVE_PUBLICATION", runId: "run2", binding: binding("p2"), source: source("p2", p.dayWindow("2026-12-12").startMs), qualityVerified: true }, {}, false);
  assert.equal(result.decision.reason, "CARRY_BARRIER");
});
test("reconciliation remains available with scheduling flags off and grant revoked", () => {
  const h = active(); h.reserve("p1"); h.dispatch("p1");
  const observation = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "p1", state: "UNKNOWN", effectAtMs: null, evidenceDigest: null, ownership };
  assert.equal(h.apply(observation, { flags: p.DEFAULT_FLAGS, grantActive: false }).decision.ok, true);
});
test("stale observation fence and a contradictory terminal effect cannot change state", () => {
  const h = active(); h.reserve("p1"); h.dispatch("p1");
  const bad = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "p1", state: "VERIFIED", effectAtMs: h.now, evidenceDigest: hash("proof"), ownership: { submittedFence: 6, currentFence: 7 } };
  const before = h.state; const result = h.apply(bad, {}, false); assert.equal(result.state, before);
  h.observe("p1");
  assert.equal(h.apply({ ...bad, state: "PROVEN_NO_EFFECT", effectAtMs: null, ownership }, {}, false).decision.reason, "EFFECT_EVIDENCE_CONFLICT");
});
test("publication identity and manual ownership cannot be bypassed by a new request ID", () => {
  const h = active(); h.reserve("p1");
  assert.equal(h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("p2", "p1"), source: source("p1"), qualityVerified: true }, {}, false).decision.reason, "PUBLICATION_OR_VIDEO_EXISTS");
  assert.equal(h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("manual"), source: source("manual"), qualityVerified: true }, { manualVideoIds: [video("manual")] }, false).decision.reason, "MANUAL_OWNERSHIP_PRESERVED");
});
test("clock rollback and malformed projections fail without mutations", () => {
  const h = active(); const command = { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "repeat" };
  assert.equal(h.apply(command, { nowMs: h.now - 1 }, false).decision.reason, "CLOCK_REVIEW");
  const corrupted = { ...h.state, runs: [...h.state.runs, h.state.runs[0]] };
  const result = r.reduceScheduler(corrupted, command, h.context()); assert.equal(result.decision.reason, "INVALID_PROJECTION"); assert.equal(result.state, corrupted);
});
test("five physical publications are a hard cap across schedule/run identity and extra receipts cannot inflate credit", () => {
  const h = active(); for (let i = 0; i < 5; i++) h.credit(`p${i}`);
  assert.equal(h.state.runs[0].status, "CLOSING"); h.apply({ type: "FINALIZE_RUN", runId: "run1" }); assert.equal(h.state.runs[0].status, "SUCCEEDED");
  h.receipt("p0"); assert.equal(h.state.runs[0].credits.length, 5); assert.equal(h.state.physicalDebits.length, 5);
  assert.equal(h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("extra"), source: source("extra"), qualityVerified: true }, {}, false).decision.reason, "RUN_CLOSED");
});
test("missed occurrences remain closed and never dispatch old material", () => {
  const h = harness(); h.create(); h.now = p.dayWindow(D).deadlineMs; h.occur(); assert.equal(h.state.runs[0].status, "MISSED");
  assert.equal(h.apply({ type: "TRANSITION_RUN", runId: "run1", next: "ACTIVE" }, {}, false).decision.reason, "RUN_CLOSED");
});
test("manual demand and unknown headroom stop scheduled work without taking manual ownership", () => {
  const h = active();
  for (const altered of [{ ...resources, manualDemand: true }, { ...resources, manualHeadroomVerified: false }, { ...resources, automaticSlots: 0 }, { ...resources, watermarksSafe: false }]) {
    const result = h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("p1"), source: source("p1"), qualityVerified: true }, { resources: altered }, false);
    assert.equal(result.decision.reason, "WAITING_RESOURCE");
  }
});
test("fresh material lookup is mandatory after clean initialization and rechecked before dispatch", () => {
  const h = active(); const reserve = { type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("p1"), source: source("p1"), qualityVerified: true };
  assert.equal(h.apply(reserve, { materialLookup: { checked: false, existingVideoIds: [] } }, false).decision.reason, "MATERIAL_LOOKUP_REQUIRED");
  assert.equal(h.apply(reserve, { materialLookup: { checked: true, existingVideoIds: [video("p1")] } }, false).decision.reason, "MATERIAL_ALREADY_EXISTS");
  h.reserve("p1");
  const dispatch = { type: "RECORD_DISPATCH", runId: "run1", publicationId: "p1", qualityVerified: true, ownership };
  assert.equal(h.apply(dispatch, { materialLookup: { checked: false, existingVideoIds: [] } }, false).decision.reason, "MATERIAL_LOOKUP_REQUIRED_OR_EXISTS");
});
test("terminal closure still runs under revoked grant, flags off and maintenance without authorizing new effects", () => {
  const h = active(); h.reserve("p1"); h.now = p.dayWindow(D).deadlineMs;
  const stopped = { grantActive: false, flags: p.DEFAULT_FLAGS, maintenance: true };
  h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "DEADLINE" }, stopped);
  h.apply({ type: "FINALIZE_RUN", runId: "run1" }, stopped);
  assert.equal(h.state.runs[0].status, "FAILED"); assert.equal(h.state.runs[0].reservations[0].status, "ABANDONED"); assert.equal(h.state.effects.length, 0);
});
test("verified effect with unknown date can acquire authoritative date evidence and settle once", () => {
  const h = active(); h.reserve("p1"); h.dispatch("p1"); h.observe("p1", "VERIFIED", null);
  const firstVerifiedAtMs = h.now;
  h.now = p.dayWindow("2026-12-12").dueMs;
  assert.equal(p.carryBarrier(scope, "2026-12-12", h.state.effects, h.state.physicalDebits).barrier, true);
  h.observe("p1", "VERIFIED", firstVerifiedAtMs); h.observe("p1", "VERIFIED", firstVerifiedAtMs);
  assert.deepEqual(h.state.physicalDebits.map(debit => debit.effectDate), [D]);
  assert.equal(p.carryBarrier(scope, "2026-12-12", h.state.effects, h.state.physicalDebits).newSlots, 5);
});
test("canonical video policy rejects URLs, historical prefixes and malformed identities", () => {
  for (const id of ["https://youtu.be/aaaaaaaaaaa", "bbc-aaaaaaaaaaa", "", "short", "a".repeat(12)]) assert.equal(p.sourceAdmission({ ...source("a"), videoId: id }, p.dayWindow(D), p.dayWindow(D).dueMs).ok, false);
});
test("scope target includes the explicit default database identity", () => {
  assert.notEqual(p.scopeKey(scope), p.scopeKey({ ...scope, target: { ...scope.target, database: "(default)" } }));
});
test("the fifth daily physical debit blocks a replacement schedule in the same scope", () => {
  const h = active(); for (let i = 0; i < 5; i++) h.credit(`p${i}`);
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "CANCEL" });
  h.create("replacement"); h.occur(D, "run2", "replacement"); h.start("run2");
  const result = h.apply({ type: "RESERVE_PUBLICATION", runId: "run2", binding: binding("another"), source: source("another"), qualityVerified: true }, {}, false);
  assert.equal(result.decision.reason, "CAPACITY_EXHAUSTED");
});
test("run snapshot source allowlist cannot be bypassed by a direct reservation", () => {
  const h = active();
  const result = h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("p1"), source: { ...source("p1"), channelId: "not-approved" }, qualityVerified: true }, {}, false);
  assert.equal(result.decision.reason, "PUBLICATION_INPUT_MISMATCH");
});
test("proven no-effect permits another candidate but cannot mint a new publication ID for the same video", () => {
  const h = active(); h.reserve("p1"); h.dispatch("p1"); h.observe("p1", "PROVEN_NO_EFFECT", null);
  const sameVideo = h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("replacement", "p1"), source: source("p1"), qualityVerified: true }, {}, false);
  assert.equal(sameVideo.decision.reason, "PUBLICATION_OR_VIDEO_EXISTS"); h.reserve("different-video");
});
test("a corrupt credit digest is rejected even when identifiers and counters look plausible", () => {
  const h = active(); h.credit("p1"); const original = h.state.runs[0];
  const corruptRun = { ...original, credits: [{ ...original.credits[0], receiptDigest: hash("wrong-receipt") }] };
  const corrupted = { ...h.state, runs: [corruptRun] };
  const result = r.reduceScheduler(corrupted, { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, h.context());
  assert.equal(result.state, corrupted); assert.equal(result.decision.reason, "INVALID_PROJECTION");
});
test("untrusted receipt accessors are rejected without invoking executable properties", () => {
  let invoked = false; const expected = binding();
  const actual = { ...expected, get manifestHash() { invoked = true; return expected.manifestHash; } };
  assert.equal(p.receiptAdmission(actual, expected, true, true, false, 1, 2).ok, false); assert.equal(invoked, false);
});
test("prototype-like request IDs are scoped data and cannot alter object prototypes", () => {
  const h = active(); h.occur();
  const result = h.apply({ type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, { requestId: "__proto__" });
  assert.equal(result.decision.ok, true); assert.equal({}.polluted, undefined); assert.equal(h.state.runs.length, 1);
});

function withReservation(state, runId, publication, status = "RESERVED") {
  return { ...state, runs: state.runs.map(run => run.runId === runId
    ? { ...run, reservations: [...run.reservations, { binding: publication, status }] }
    : run) };
}

function secondRunOnSameDay(h) {
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "PAUSE" });
  h.create("replacement");
  h.occur(D, "run2", "replacement");
  h.start("run2");
}

test("Hardening/overbooking across runs corrupts the projection even on a later evaluation day", () => {
  const h = active();
  for (let i = 0; i < 3; i++) h.reserve("first" + i);
  secondRunOnSameDay(h);
  for (let i = 0; i < 2; i++) h.reserve("second" + i, "run2");
  const rejected = h.apply({ type: "RESERVE_PUBLICATION", runId: "run2", binding: binding("sixth"),
    source: source("sixth"), qualityVerified: true }, {}, false);
  assert.equal(rejected.decision.reason, "CAPACITY_EXHAUSTED");
  const corrupt = withReservation(h.state, "run2", binding("sixth"));
  const nextDay = "2026-12-12";
  const result = r.reduceScheduler(corrupt, { type: "OCCUR", scheduleId: "replacement", businessDate: nextDay, runId: "run3" },
    h.context({ nowMs: p.dayWindow(nextDay).dueMs }));
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/dispatch refuses a reservation once five physical debits already exist", () => {
  const h = active();
  for (let i = 0; i < 5; i++) h.credit("published" + i);
  secondRunOnSameDay(h);
  const corrupt = withReservation(h.state, "run2", binding("sixth"));
  const result = r.reduceScheduler(corrupt, { type: "RECORD_DISPATCH", runId: "run2", publicationId: "sixth", qualityVerified: true, ownership }, h.context());
  assert.equal(result.decision.ok, false);
  assert.equal(result.state, corrupt);
  assert.equal(result.state.effects.length, 5);
});

test("Hardening/dispatch can use the fifth already reserved slot without counting it twice", () => {
  const h = active();
  for (let i = 0; i < 4; i++) h.credit("published" + i);
  secondRunOnSameDay(h);
  h.reserve("fifth", "run2");
  h.dispatch("fifth", "run2");
  h.observe("fifth", "VERIFIED", h.now, "run2");
  assert.equal(h.state.physicalDebits.length, 5);
});

test("Hardening/duplicate canonical video across runs fails even with distinct publication IDs", () => {
  const h = active();
  h.reserve("first", "run1", "shared");
  secondRunOnSameDay(h);
  const corrupt = withReservation(h.state, "run2", binding("another", "shared"));
  const result = r.reduceScheduler(corrupt, { type: "RECORD_DISPATCH", runId: "run2", publicationId: "another", qualityVerified: true, ownership }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/terminal runs cannot hold never-dispatched reservations", () => {
  const h = active();
  h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "SHORTFALL" });
  h.apply({ type: "FINALIZE_RUN", runId: "run1" });
  const corrupt = withReservation(h.state, "run1", binding("never-dispatched"));
  const result = r.reduceScheduler(corrupt, { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/credit cannot survive a torn projection missing the authoritative effect date", () => {
  const h = active();
  h.credit("p1");
  const corrupt = { ...h.state, physicalDebits: [], effects: h.state.effects.map(effect => ({ ...effect, effectDate: null })) };
  const result = r.reduceScheduler(corrupt, { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/corrupt projection collections return a stable rejection", () => {
  const h = active();
  const corrupt = { ...h.state, runs: null };
  const result = r.reduceScheduler(corrupt, { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/source time at the clock instant is eligible, but the next millisecond is future", () => {
  const window = p.dayWindow(D);
  const now = window.dueMs;
  assert.equal(p.sourceAdmission(source("now", now), window, now).ok, true);
  assert.equal(p.sourceAdmission(source("future", now + 1), window, now).reason, "SOURCE_TIMESTAMP_IN_FUTURE");
  assert.equal(p.sourceAdmission(source("now", now), window, Number.NaN).ok, false);
  const selected = p.selectCandidates([source("future", now + 1), source("now", now)], window, 5, ["channel1"], now);
  assert.equal(selected.ok, true);
  assert.deepEqual(selected.value.map(item => item.videoId), [video("now")]);
  assert.equal(p.selectCandidates([], window, 5, ["channel1"], Number.NaN).ok, false);
});

test("Hardening/future source inside the business day cannot reserve capacity", () => {
  const h = active();
  const before = h.state;
  const result = h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("future"),
    source: source("future", h.now + 1), qualityVerified: true }, {}, false);
  assert.equal(result.decision.reason, "SOURCE_TIMESTAMP_IN_FUTURE");
  assert.equal(result.state, before);
});

test("Hardening/verified effect without a date still blocks another dispatch on the same day", () => {
  const h = active();
  h.reserve("first");
  h.reserve("second");
  h.dispatch("first");
  h.observe("first", "VERIFIED", null);
  const command = { type: "RECORD_DISPATCH", runId: "run1", publicationId: "second", qualityVerified: true, ownership };
  const before = h.state;
  const blocked = h.apply(command, {}, false);
  assert.equal(blocked.decision.reason, "CARRY_OR_IN_FLIGHT_BARRIER");
  assert.equal(blocked.state, before);
  h.observe("first");
  h.apply(command);
});

test("Hardening/UNKNOWN crosses midnight, blocks replacement dispatch, then settles late and leaves four slots", () => {
  const h = active();
  h.now = p.dayWindow(D).deadlineMs - 1;
  h.reserve("old");
  h.dispatch("old");
  h.observe("old", "UNKNOWN", null);
  const nextDay = "2026-12-12";
  const nextWindow = p.dayWindow(nextDay);
  h.now = nextWindow.dueMs;
  h.occur(nextDay, "run2");
  h.start("run2");
  const reserve = publicationId => ({ type: "RESERVE_PUBLICATION", runId: "run2", binding: binding(publicationId),
    source: source(publicationId, nextWindow.startMs), qualityVerified: true });
  assert.equal(h.apply(reserve("new1"), {}, false).decision.reason, "CARRY_BARRIER");
  const restored = withReservation(h.state, "run2", binding("restored-hold"));
  const dispatch = r.reduceScheduler(restored, { type: "RECORD_DISPATCH", runId: "run2", publicationId: "restored-hold", qualityVerified: true, ownership }, h.context());
  assert.equal(dispatch.decision.reason, "CARRY_OR_IN_FLIGHT_BARRIER");
  assert.equal(dispatch.state, restored);
  const noEffectWithoutProof = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "old", state: "PROVEN_NO_EFFECT",
    effectAtMs: null, evidenceDigest: null, ownership };
  assert.equal(h.apply(noEffectWithoutProof, {}, false).decision.reason, "INVALID_EFFECT_EVIDENCE");
  h.observe("old", "VERIFIED", nextWindow.startMs);
  h.receipt("old");
  h.receipt("old");
  assert.equal(h.state.runs[0].late.length, 1);
  assert.equal(h.state.runs[0].credits.length + h.state.runs[1].credits.length, 0);
  assert.deepEqual(h.state.physicalDebits.map(d => [d.publicationId, d.effectDate]), [["old", nextDay]]);
  for (let i = 1; i <= 4; i++) {
    h.apply(reserve("new" + i));
    h.dispatch("new" + i, "run2");
    h.observe("new" + i, "VERIFIED", h.now, "run2");
    h.receipt("new" + i, "run2");
  }
  assert.equal(h.apply(reserve("new5"), {}, false).decision.reason, "CAPACITY_EXHAUSTED");
  assert.equal(h.state.physicalDebits.length, 5);
  assert.equal(h.state.runs[1].credits.length, 4);
});

test("Hardening/reconciliation updates only the matching automatic scope and lane", () => {
  const h = active();
  h.reserve("p1");
  h.dispatch("p1");
  const own = h.state.effects[0];
  const manual = { ...own, lane: "MANUAL", state: "UNKNOWN" };
  const foreign = { ...own, scope: { ...scope, environment: "other" }, state: "UNKNOWN" };
  h.state = { ...h.state, effects: [manual, foreign, own] };
  h.observe("p1");
  h.receipt("p1");
  assert.deepEqual(h.state.effects.slice(0, 2), [manual, foreign]);
  assert.equal(h.state.runs[0].credits.length, 1);
  assert.equal(h.state.physicalDebits.length, 1);
});

test("Hardening/scope capacity counts inferred debits awaiting persistence", () => {
  const h = active();
  for (let i = 0; i < 5; i++) h.credit("published" + i);
  secondRunOnSameDay(h);
  const corrupt = withReservation({ ...h.state, physicalDebits: [] }, "run2", binding("sixth"));
  const result = r.reduceScheduler(corrupt, { type: "RECORD_DISPATCH", runId: "run2", publicationId: "sixth", qualityVerified: true, ownership }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Hardening/a bare debit cannot stand in for the verified effect that created it", () => {
  const h = active();
  const corrupt = { ...h.state, physicalDebits: [{ scope, lane: "SCHEDULED", publicationId: "orphan", effectDate: D, evidenceDigest: hash("orphan") }] };
  const result = r.reduceScheduler(corrupt, { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, h.context());
  assert.equal(result.decision.reason, "INVALID_PROJECTION");
  assert.equal(result.state, corrupt);
});

test("Review/effect observed before dispatch cannot settle or release the next day", () => {
  const h = active();
  h.reserve("prior");
  h.now += 3600000;
  h.dispatch("prior");
  h.observe("prior", "UNKNOWN", null);
  const nextDay = "2026-12-12";
  h.now = p.dayWindow(nextDay).dueMs;
  const before = h.state;
  const result = h.apply({
    type: "OBSERVE_EFFECT", runId: "run1", publicationId: "prior", state: "VERIFIED",
    effectAtMs: p.dayWindow(D).dueMs - 1, evidenceDigest: hash("predates-dispatch"), ownership
  }, {}, false);
  const carry = p.carryBarrier(scope, nextDay, result.state.effects, result.state.physicalDebits);
  const actual = { decision: result.decision, debits: result.state.physicalDebits.map(d => d.effectDate), barrier: carry.barrier, newSlots: carry.newSlots };
  assert.equal(result.decision.ok, false, "Pre-dispatch proof was accepted: " + JSON.stringify(actual));
  assert.equal(result.state, before);
  assert.equal(carry.barrier, true);
});

test("Review/a timely receipt moved to the late list of an ACTIVE run must invalidate the projection", () => {
  const h = active(2);
  h.credit("first");
  const damaged = structuredClone(h.state);
  const run = damaged.runs[0];
  assert.equal(run.status, "ACTIVE");
  run.late.push(run.credits.pop());
  const result = r.reduceScheduler(damaged, {
    type: "RECORD_RECEIPT", runId: "run1", publicationId: "first",
    binding: binding("first"), qualityVerified: true, catalogMatched: true, ownership
  }, h.context());
  const actual = { decision: result.decision, timely: result.state.runs[0].credits.length, late: result.state.runs[0].late.length };
  assert.equal(result.decision.reason, "INVALID_PROJECTION", "Misclassified credit was accepted: " + JSON.stringify(actual));
  assert.equal(result.state, damaged);
});

test("Review/effect date enrichment cannot move first material effect past an earlier verified observation", () => {
  const h = active();
  h.reserve("known");
  h.dispatch("known");
  h.observe("known", "VERIFIED", null);
  const firstVerifiedAtMs = h.now;
  const nextDay = "2026-12-12";
  h.now = p.dayWindow(nextDay).dueMs;
  const before = h.state;
  const result = h.apply({
    type: "OBSERVE_EFFECT", runId: "run1", publicationId: "known", state: "VERIFIED",
    effectAtMs: h.now, evidenceDigest: hash("new-date-evidence"), ownership
  }, {}, false);
  const carry = p.carryBarrier(scope, nextDay, result.state.effects, result.state.physicalDebits);
  const actual = { decision: result.decision, firstVerifiedAtMs, allegedEffectAtMs: h.now, debits: result.state.physicalDebits.map(d => d.effectDate), barrier: carry.barrier };
  assert.equal(result.decision.ok, false, "Effect was placed after verified existence: " + JSON.stringify(actual));
  assert.equal(result.state, before);
});

test("Review/one accepted source row cannot override conflicting verified publication time for the same video", () => {
  const day = p.dayWindow(D);
  const currentDay = source("a", day.startMs);
  const previousDay = source("a", day.startMs - 1);
  for (const rows of [[currentDay, previousDay], [previousDay, currentDay]]) {
    const result = p.selectCandidates(rows, day, 1, ["channel1"], day.dueMs);
    assert.equal(result.ok && result.value.some(row => row.videoId === currentDay.videoId), false, JSON.stringify(result));
  }
});

test("Review/corrupt equal-revision snapshot cannot replace the schedule source allowlist", () => {
  const h = active();
  const original = h.state.runs[0];
  const corrupt = { ...h.state, runs: [{ ...original, snapshot: { ...original.snapshot, allowedChannelIds: ["unapproved"] } }] };
  const command = { type: "RESERVE_PUBLICATION", runId: original.runId, binding: binding("foreign"),
    source: { ...source("foreign"), channelId: "unapproved" }, qualityVerified: true };
  const result = r.reduceScheduler(corrupt, command, h.context());
  assert.equal(result.decision.ok, false, JSON.stringify(result.decision));
  assert.equal(result.state, corrupt);
});

test("Review/an admitted offset instant can be converted to the scheduler's business date", () => {
  const parsed = p.parseOffsetInstant("9999-12-31T16:00:00.000Z");
  if (parsed.ok) {
    assert.doesNotThrow(() => p.taipeiBusinessDate(parsed.value), "parseOffsetInstant admitted the first instant beyond local year 9999");
  }
});

test("P2AR/occurrence/catchup cannot return a reusable run after its exclusive cutoff", () => {
  const h = active();
  h.now = p.dayWindow(D).deadlineMs;
  const result = h.apply({ type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another" }, {}, false);
  assert.notEqual(result.decision.value, "REUSE_SAME_RUN", JSON.stringify({
    decision: result.decision, status: result.state.runs[0].status,
    now: h.now, deadline: result.state.runs[0].deadlineMs
  }));
});

test("P2AR/flags/new occurrence and reservation respect earlier rollout gates", () => {
  const fresh = harness();
  fresh.create();
  const occur = fresh.apply({ type: "OCCUR", scheduleId: "s", businessDate: D, runId: "first" },
    { flags: { ...flags, toolsVisible: false } }, false);
  const h = active();
  const reserved = h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("hold"), source: source("hold"), qualityVerified: true },
    { flags: { ...flags, timer: false } }, false);
  assert.deepEqual([occur.decision.ok, reserved.decision.ok], [false, false], JSON.stringify({
    occur: occur.decision, newRuns: occur.state.runs.length, reserve: reserved.decision,
    holds: reserved.state.runs[0].reservations.length
  }));
});

test("P2AR/reducer/dispatch cannot reopen the same observed cutoff after a clock rollback", () => {
  const h = active();
  h.reserve("prepared");
  const dispatch = { type: "RECORD_DISPATCH", runId: "run1", publicationId: "prepared", qualityVerified: true, ownership };
  const cutoff = h.state.runs[0].deadlineMs;
  const denied = h.apply(dispatch, { nowMs: cutoff }, false);
  assert.equal(denied.decision.reason, "DISPATCH_STOPPED");
  const afterRollback = h.apply(dispatch, { nowMs: cutoff - 1 }, false);
  assert.equal(afterRollback.decision.ok, false, JSON.stringify(afterRollback.decision));
});

test("P2AR/reducer/an acknowledged replay clock cannot be rolled back for the next fresh dispatch", () => {
  const h = active();
  h.reserve("prepared");
  const tick = { type: "OCCUR", runId: "repeat", scheduleId: "s", businessDate: D };
  const requestId = "repeat-tick";
  h.apply(tick, { requestId });
  const cutoff = h.state.runs[0].deadlineMs;
  const replay = h.apply(tick, { nowMs: cutoff, requestId });
  assert.match(replay.decision.value, /^REPLAY:/);
  const afterRollback = h.apply({ type: "RECORD_DISPATCH", runId: "run1", publicationId: "prepared", qualityVerified: true, ownership }, { nowMs: cutoff - 1 }, false);
  assert.equal(afterRollback.decision.ok, false, JSON.stringify(afterRollback.decision));
});

test("P2AR/reducer/manual history at 10000 rows must leave one scheduled dispatch available", () => {
  const h = active();
  h.reserve("fresh");
  const proof = hash("readback");
  const historicalEffects = Array.from({ length: 10000 }, (_, i) => ({
    scope, lane: "MANUAL", publicationId: "manual" + i, dispatchDate: D,
    state: "VERIFIED", effectDate: D, evidenceDigest: proof
  }));
  const projected = { ...h.state, effects: historicalEffects };
  const dispatched = r.reduceScheduler(projected, { type: "RECORD_DISPATCH", runId: "run1", publicationId: "fresh", qualityVerified: true, ownership }, h.context());
  assert.equal(dispatched.decision.ok, true, JSON.stringify(dispatched.decision));
});

test("P2AR/reducer/finalize rejects CLOSING with TARGET_REACHED and zero credited publications", () => {
  const h = active(2);
  h.apply({ type: "CLOSE_RUN", runId: "run1", reason: "SHORTFALL" });
  const corrupted = { ...h.state, runs: h.state.runs.map(run => ({ ...run, closeReason: "TARGET_REACHED" })) };
  const final = r.reduceScheduler(corrupted, { type: "FINALIZE_RUN", runId: "run1" }, h.context());
  assert.equal(final.decision.reason, "INVALID_PROJECTION", JSON.stringify({
    decision: final.decision, status: final.state.runs[0].status, reason: final.state.runs[0].closeReason,
    timelyCredits: final.state.runs[0].credits.length, target: final.state.runs[0].snapshot.targetCount
  }));
  assert.equal(final.state, corrupted);
});

test("P2AR/history/a valid scheduled journal can accept the next dispatch after 10000 proven no-effects", () => {
  const h = active();
  h.reserve("newpub");
  const template = binding("sample");
  const proof = hash("no-effect");
  const prior = Array.from({ length: 10000 }, (_, i) => {
    const publicationId = "no-effect-" + i;
    const videoId = "A" + String(i).padStart(10, "0");
    return { binding: { ...template, publicationId, videoId }, status: "PROVEN_NO_EFFECT" };
  });
  const historical = {
    ...h.state,
    runs: [{ ...h.state.runs[0], reservations: [...prior, ...h.state.runs[0].reservations] }],
    effects: prior.map(entry => ({
      scope, lane: "SCHEDULED", publicationId: entry.binding.publicationId, dispatchDate: D,
      state: "PROVEN_NO_EFFECT", dispatchedAtMs: h.now, effectAtMs: null, firstVerifiedAtMs: null,
      effectDate: null, evidenceDigest: proof
    }))
  };
  const result = r.reduceScheduler(historical, { type: "RECORD_DISPATCH", runId: "run1",
    publicationId: "newpub", qualityVerified: true, ownership }, h.context());
  assert.equal(result.decision.ok, true, JSON.stringify({
    decision: result.decision, existingEffects: historical.effects.length,
    existingDebits: historical.physicalDebits.length, held: 1
  }));
});

test("Review/restored five holds keep the evidence and barrier until one proved-unsent hold can settle atomically", () => {
  const h = active();
  h.now = p.dayWindow(D).deadlineMs - 1;
  h.reserve("old");
  h.dispatch("old");
  h.observe("old", "UNKNOWN", null);
  const nextDay = "2026-12-12";
  const window = p.dayWindow(nextDay);
  h.now = window.dueMs;
  h.occur(nextDay, "run2");
  h.start("run2");
  let restored = h.state;
  for (let i = 0; i < 5; i++) restored = withReservation(restored, "run2", binding("restored" + i));
  const dispatch = r.reduceScheduler(restored, { type: "RECORD_DISPATCH", runId: "run2",
    publicationId: "restored0", qualityVerified: true, ownership }, h.context());
  assert.equal(dispatch.decision.reason, "CARRY_OR_IN_FLIGHT_BARRIER");
  const observation = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "old",
    state: "VERIFIED", effectAtMs: window.startMs, evidenceDigest: hash("old-proof"), ownership };
  h.state = restored;
  const pending = h.apply(observation, { requestId: "observe-without-proof" });
  assert.equal(pending.decision.value, "RECONCILIATION_PENDING");
  assert.deepEqual(pending.state.effects.map(effect => [effect.state, effect.effectAtMs, effect.evidenceDigest, effect.settlementPending]),
    [["VERIFIED", window.startMs, observation.evidenceDigest, true]]);
  const receipt = { type: "RECORD_RECEIPT", runId: "run1", publicationId: "old",
    binding: binding("old"), qualityVerified: true, catalogMatched: true, ownership };
  assert.equal(h.apply(receipt, {}, false).decision.reason, "EFFECT_NOT_VERIFIED");
  assert.equal(pending.state.physicalDebits.length, 0);
  assert.equal(pending.state.runs[1].reservations.filter(hold => hold.status === "RESERVED").length, 5);
  assert.equal(p.carryBarrier(scope, nextDay, pending.state.effects, pending.state.physicalDebits).barrier, true);
  const closing = { type: "CLOSE_RUN", runId: "run2", reason: "SHORTFALL" };
  assert.equal(h.apply(closing, {}, false).decision.reason, "RECOVERY_HOLD_PROOF_REQUIRED");
  const cancel = { type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "CANCEL" };
  assert.equal(h.apply(cancel, {}, false).decision.reason, "RECOVERY_HOLD_PROOF_REQUIRED");
  assert.equal(h.state, pending.state);

  const unrelatedProof = { publicationId: "old", evidenceDigest: hash("not-a-hold") };
  assert.equal(h.apply(observation, { provenUnsentHolds: [unrelatedProof] }).decision.value, "RECONCILIATION_PENDING");
  assert.equal(h.apply(observation, { provenUnsentHolds: [{ publicationId: "restored3", evidenceDigest: "" }] }).decision.value, "RECONCILIATION_PENDING");
  const heldDispatch = { type: "RECORD_DISPATCH", runId: "run2", publicationId: "restored0", qualityVerified: true, ownership };
  assert.equal(h.apply(heldDispatch, {}, false).decision.reason, "CARRY_OR_IN_FLIGHT_BARRIER");
  const staleObservation = { ...observation, ownership: { submittedFence: 6, currentFence: 7 } };
  const proved = { publicationId: "restored3", evidenceDigest: hash("linearization-not-consumed") };
  const extraProof = { publicationId: "restored4", evidenceDigest: hash("another-unused-permit") };
  const evidence = { requestId: "settle-after-proof", provenUnsentHolds: [proved, extraProof] };
  assert.equal(h.apply(staleObservation, evidence, false).decision.ok, false);
  const settled = h.apply(observation, evidence);
  assert.equal(settled.decision.value, "EFFECT_OBSERVED");
  assert.deepEqual(settled.state.physicalDebits.map(debit => [debit.publicationId, debit.effectDate, debit.evidenceDigest]),
    [["old", nextDay, observation.evidenceDigest]]);
  assert.deepEqual(settled.state.runs[1].reservations.filter(hold => hold.status === "ABANDONED")
    .map(hold => [hold.binding.publicationId, hold.releaseEvidenceDigest]), [[proved.publicationId, proved.evidenceDigest]]);
  assert.equal(settled.state.runs[1].reservations.filter(hold => hold.status === "RESERVED").length, 4);
  assert.equal(p.carryBarrier(scope, nextDay, settled.state.effects, settled.state.physicalDebits).barrier, false);
  const replay = h.apply(observation, evidence);
  assert.equal(replay.state, settled.state);
  h.apply(observation);
  assert.equal(h.state.physicalDebits.length, 1);
  h.receipt("old");
  assert.equal(h.state.runs[0].late.length, 1);
  assert.equal(h.state.runs[1].credits.length, 0);
  h.apply(heldDispatch);
});

test("P2AR/control/different request IDs cannot both change revision two", () => {
  const h = active(2);
  const edit = { type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 481, targetCount: 3 };
  const applied = h.apply(edit, { requestId: "accepted-edit" });
  assert.equal(applied.state.schedules[0].revision, 3);
  const stale = h.apply({ ...edit, startMinute: 482 }, { requestId: "competing-edit" }, false);
  assert.equal(stale.decision.reason, "REVISION_CONFLICT");
  assert.equal(stale.state, applied.state);
  const replay = h.apply(edit, { requestId: "accepted-edit" });
  assert.equal(replay.state, applied.state);
  assert.equal(replay.decision.value, "REPLAY:APPLIED");
  const conflict = h.apply({ ...edit, targetCount: 4 }, { requestId: "accepted-edit" }, false);
  assert.equal(conflict.decision.reason, "REQUEST_CONFLICT");
  assert.equal(conflict.state, applied.state);
  assert.deepEqual([applied.state.runs[0].snapshot.revision, applied.state.runs[0].snapshot.targetCount], [2, 2]);
});

test("P2AR/control/pause plus competing activation preserve one active schedule and one occurrence", () => {
  const h = active();
  h.apply({ type: "CREATE_SCHEDULE", policy: { ...h.state.schedules[0], status: "DRAFT", revision: 1, scheduleId: "alternate" } });
  const before = h.state;
  const activate = { type: "CONTROL_SCHEDULE", scheduleId: "alternate", expectedRevision: 1, action: "ACTIVATE" };
  const denied = h.apply(activate, {}, false);
  assert.equal(denied.decision.reason, "INVALID_OR_OVERLAPPING_SCHEDULE");
  assert.equal(denied.state, before);
  h.apply({ type: "CONTROL_SCHEDULE", scheduleId: "s", expectedRevision: 2, action: "PAUSE" });
  h.apply(activate);
  h.occur(D, "run2", "alternate");
  h.occur(D, "another-run-id", "alternate");
  assert.deepEqual(h.state.schedules.filter(x => x.status === "ACTIVE").map(x => x.scheduleId), ["alternate"]);
  assert.equal(h.state.runs.filter(x => x.snapshot.scheduleId === "alternate").length, 1);
});

test("P2AR/control/unknown spans three days then authoritative no-effect opens the current scope", () => {
  const h = active();
  h.reserve("old");
  h.dispatch("old");
  h.observe("old", "UNKNOWN", null);
  const newDay = "2026-12-14";
  const window = p.dayWindow(newDay);
  h.now = window.dueMs;
  h.occur(newDay, "run-new");
  h.start("run-new");
  const reserve = { type: "RESERVE_PUBLICATION", runId: "run-new", binding: binding("new"), source: source("new", window.startMs), qualityVerified: true };
  const blocked = h.apply(reserve, {}, false);
  assert.equal(blocked.decision.reason, "CARRY_BARRIER");
  const noEffect = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "old", state: "PROVEN_NO_EFFECT", effectAtMs: null, evidenceDigest: hash("readback"), ownership };
  const before = h.state;
  const stale = h.apply({ ...noEffect, ownership: { submittedFence: 6, currentFence: 7 } }, {}, false);
  assert.equal(stale.decision.ok, false);
  assert.equal(stale.state, before);
  h.apply(noEffect);
  h.apply(reserve);
  assert.equal(h.state.physicalDebits.length, 0);
});

test("Phase2A.2/clock restores an independently observed cutoff without writing rejected business state", () => {
  const h = active();
  h.reserve("ready");
  const command = { type: "RECORD_DISPATCH", runId: "run1", publicationId: "ready", qualityVerified: true, ownership };
  const previous = h.state;
  const deadline = previous.runs[0].deadlineMs;
  const unverified = h.apply(command, { nowMs: deadline + 1000, clockVerified: false }, false);
  assert.equal(unverified.decision.reason, "CLOCK_REVIEW");
  assert.equal(unverified.clock.observedThroughMs, h.now);
  const denied = h.apply(command, { nowMs: deadline }, false);
  assert.equal(denied.state, previous);
  assert.equal(denied.decision.reason, "DISPATCH_STOPPED");
  assert.equal(denied.clock.observedThroughMs, deadline);
  const restored = JSON.parse(JSON.stringify({ state: previous, clock: denied.clock }));
  const rolledBack = r.reduceScheduler(restored.state, command, h.context({ clock: restored.clock, nowMs: deadline - 1 }));
  assert.equal(rolledBack.decision.reason, "CLOCK_REVIEW");
  assert.equal(rolledBack.state, restored.state);
  assert.deepEqual(rolledBack.clock, denied.clock);
  assert.equal(r.reduceScheduler(restored.state, command, h.context({ clock: null, nowMs: deadline })).decision.reason, "CLOCK_REVIEW");
  const close = r.reduceScheduler(restored.state, { type: "CLOSE_RUN", runId: "run1", reason: "DEADLINE" },
    h.context({ clock: restored.clock, nowMs: deadline, grantActive: false, flags: p.DEFAULT_FLAGS }));
  assert.equal(close.decision.ok, true);
  assert.equal(close.state.runs[0].status, "CLOSING");
});

test("Phase2A.2/a missing or damaged frozen digest fails before old-revision admission", () => {
  const h = active(2);
  h.apply({ type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 481, targetCount: 3 });
  const original = h.state.runs[0];
  assert.equal(original.snapshot.targetCount, 2);
  const probe = { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "another-run" };
  for (const run of [
    { ...original, snapshotDigest: hash("wrong-snapshot") },
    { ...original, snapshot: { ...original.snapshot, targetCount: 3 } }
  ]) {
    const damaged = { ...h.state, runs: [run] };
    const result = r.reduceScheduler(damaged, probe, h.context());
    assert.equal(result.decision.reason, "INVALID_PROJECTION");
    assert.equal(result.state, damaged);
  }
  const { snapshotDigest: _removed, ...withoutDigest } = original;
  assert.equal(r.reduceScheduler({ ...h.state, runs: [withoutDigest] }, probe, h.context()).decision.reason, "INVALID_PROJECTION");
  h.reserve("valid");
});

test("Phase2A.2/exact dispatch time and first verification are inclusive bounds", () => {
  const h = active();
  h.reserve("same");
  h.dispatch("same");
  const at = h.now;
  h.observe("same", "VERIFIED", null);
  const tooLate = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "same", state: "VERIFIED",
    effectAtMs: at + 1, evidenceDigest: hash("late"), ownership };
  h.now++;
  assert.equal(h.apply(tooLate, {}, false).decision.reason, "INVALID_EFFECT_TIME");
  h.observe("same", "VERIFIED", at);
  const [effect] = h.state.effects;
  assert.deepEqual([effect.dispatchedAtMs, effect.effectAtMs, effect.firstVerifiedAtMs], [at, at, at]);
  const damaged = { ...h.state, effects: [{ ...effect, effectAtMs: at - 1 }] };
  const receipt = { type: "RECORD_RECEIPT", runId: "run1", publicationId: "same", binding: binding("same"),
    qualityVerified: true, catalogMatched: true, ownership };
  assert.equal(r.reduceScheduler(damaged, receipt, h.context()).decision.reason, "INVALID_PROJECTION");
  h.apply(receipt);
  assert.equal(h.state.runs[0].credits.length, 1);
});

test("Phase2A.2/first verified observation on the following day can later prove a following-day effect", () => {
  const h = active();
  h.now = p.dayWindow(D).deadlineMs - 1;
  h.reserve("next");
  h.dispatch("next");
  h.observe("next", "UNKNOWN", null);
  const next = p.dayWindow("2026-12-12");
  h.now = next.startMs;
  h.observe("next", "VERIFIED", null);
  h.now++;
  h.observe("next", "VERIFIED", next.startMs);
  h.receipt("next");
  assert.deepEqual(h.state.physicalDebits.map(debit => debit.effectDate), [next.businessDate]);
  assert.equal(h.state.runs[0].late.length, 1);
  assert.equal(h.state.runs[0].credits.length, 0);
  assert.equal(p.carryBarrier(scope, next.businessDate, h.state.effects, h.state.physicalDebits).newSlots, 4);
});

test("Phase2A.2/mixed flags stop execution independently of autopublish", () => {
  const h = harness();
  h.create();
  const noExecutor = { ...flags, executor: false };
  const occur = { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "run1" };
  assert.equal(h.apply(occur, { flags: noExecutor }).decision.value, "OCCURRENCE_CREATED");
  const start = { type: "TRANSITION_RUN", runId: "run1", next: "ACTIVE" };
  assert.equal(h.apply(start, { flags: noExecutor }, false).decision.reason, "RUN_ADMISSION_STOPPED");
  const noPublish = { ...flags, autopublish: false };
  h.apply(start, { flags: noPublish });
  h.apply({ type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("p"), source: source("p"), qualityVerified: true }, { flags: noPublish });
  assert.equal(h.apply({ type: "RECORD_DISPATCH", runId: "run1", publicationId: "p", qualityVerified: true, ownership },
    { flags: noPublish }, false).decision.reason, "DISPATCH_STOPPED");
});

test("Phase2A.2/conflicted video never displaces another eligible video regardless of observation order", () => {
  const day = p.dayWindow(D);
  const allowed = source("first", day.startMs);
  const incompatible = { ...allowed, channelId: "other" };
  const unrelated = source("safe", day.startMs + 1);
  const observations = [allowed, incompatible, unrelated];
  for (const rows of [observations, observations.toReversed()]) {
    assert.deepEqual(p.selectCandidates(rows, day, 1, ["channel1"], day.dueMs).value, [unrelated]);
  }
});

test("Phase2A.2/date parser, business date, and exclusive windows share both range endpoints", () => {
  const first = p.parseOffsetInstant("1969-12-31T16:00:00.000Z");
  const last = p.parseOffsetInstant("9999-12-31T15:59:59.999Z");
  assert.equal(first.value, p.dayWindow("1970-01-01").startMs);
  assert.equal(p.parseOffsetInstant("1969-12-31T15:59:59.999Z").ok, false);
  assert.equal(p.parseOffsetInstant("9999-12-31T16:00:00.000Z").ok, false);
  const window = p.dayWindow(p.taipeiBusinessDate(last.value));
  assert.equal(window.deadlineMs, last.value + 1);
  assert.equal(p.sourceAdmission(source("last", last.value), window, last.value).ok, true);
  const h = harness();
  const refused = h.apply({ type: "OCCUR", scheduleId: "s", businessDate: D, runId: "run1" }, { nowMs: window.deadlineMs }, false);
  assert.equal(refused.decision.reason, "CLOCK_REVIEW");
});

test("Phase2A.3/F02 requires one correctly scoped occurrence binding at creation and replay", () => {
  const h = harness();
  h.create();
  const state = h.state;
  const command = { type: "OCCUR", scheduleId: "s", businessDate: D, runId: "run1" };
  const authority = policyBinding(state.schedules[0], D, command.runId);
  const context = h.context({ requestId: "first-occurrence" });
  const { occurrencePolicyBindings: _removed, ...missingContract } = context;
  const missing = r.reduceScheduler(state, command, missingContract);
  assert.equal(missing.decision.reason, "INVALID_OCCURRENCE_POLICY_BINDINGS");
  assert.equal(missing.state, state);
  for (const occurrencePolicyBindings of [
    [],
    [{ ...authority, scheduleId: "another-schedule" }],
    [{ ...authority, businessDate: date("D+1") }],
    [{ ...authority, runId: "not-assigned" }],
    [{ ...authority, scheduleRevision: 1 }],
    [{ ...authority, policyDigest: hash("other-policy") }]
  ]) {
    const denied = r.reduceScheduler(state, command, { ...context, occurrencePolicyBindings });
    assert.equal(denied.decision.reason, "INVALID_RESULT_PROJECTION");
    assert.equal(denied.state, state);
  }
  for (const invalid of [[{ ...authority, policyDigest: "bad" }], [authority, { ...authority, scheduleRevision: 1 }]]) {
    const denied = r.reduceScheduler(state, command, { ...context, occurrencePolicyBindings: invalid });
    assert.equal(denied.decision.reason, "INVALID_OCCURRENCE_POLICY_BINDINGS");
    assert.equal(denied.state, state);
  }
  const facts = { ...context, occurrencePolicyBindings: [authority] };
  const created = r.reduceScheduler(state, command, facts);
  assert.equal(created.decision.value, "OCCURRENCE_CREATED");
  const restored = JSON.parse(JSON.stringify(created.state));
  const deniedReplay = r.reduceScheduler(restored, command, { ...facts, occurrencePolicyBindings: [] });
  assert.equal(deniedReplay.decision.reason, "INVALID_PROJECTION");
  assert.equal(deniedReplay.state, restored);
  const replay = r.reduceScheduler(restored, command, { ...facts, clock: created.clock });
  assert.equal(replay.decision.value, "REPLAY:OCCURRENCE_CREATED");
  assert.equal(replay.state, restored);
});

test("Phase2A.3/F02 rejects authentic historical policy substitution and retains the assigned revision", () => {
  const h = active(2);
  h.apply({ type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 2, startMinute: 480, targetCount: 3 });
  const alternative = h.state.schedules[0];
  h.apply({ type: "EDIT_SCHEDULE", scheduleId: "s", expectedRevision: 3, startMinute: 480, targetCount: 4 });
  h.reserve("a");
  h.reserve("b");
  const third = { type: "RESERVE_PUBLICATION", runId: "run1", binding: binding("c"), source: source("c"), qualityVerified: true };
  const original = h.state;
  assert.equal(r.reduceScheduler(original, third, h.context()).decision.reason, "CAPACITY_EXHAUSTED");
  const restored = structuredClone(original);
  restored.runs[0].snapshot = alternative;
  restored.runs[0].snapshotDigest = hash(alternative);
  const denied = r.reduceScheduler(restored, third, h.context());
  assert.equal(denied.decision.reason, "INVALID_PROJECTION");
  assert.equal(denied.state, restored);
  h.state = structuredClone(original);
  const dispatch = h.dispatch("a");
  assert.equal(dispatch.decision.value, "ELIGIBLE_FOR_CENTRAL_DISPATCH");
  assert.equal(dispatch.state.runs[0].snapshot.revision, 2);
});

test("Phase2A.3/I05 rejects receipt without the recovery debit and requires a fresh explicit observation", () => {
  const h = active(5);
  h.reserve("old");
  h.dispatch("old");
  h.observe("old", "UNKNOWN", null);
  const nextDay = date("D+1");
  h.now = p.dayWindow(nextDay).dueMs;
  h.occur(nextDay, "run2");
  h.start("run2");
  for (let i = 0; i < 5; i++) h.state = withReservation(h.state, "run2", binding(`restored${i}`));
  const observe = { type: "OBSERVE_EFFECT", runId: "run1", publicationId: "old", state: "VERIFIED",
    effectAtMs: h.now, evidenceDigest: hash("readback"), ownership };
  const pending = h.apply(observe);
  assert.equal(pending.decision.value, "RECONCILIATION_PENDING");
  assert.equal(p.carryBarrier(scope, nextDay, pending.state.effects, pending.state.physicalDebits).barrier, true);
  const settlement = { requestId: "settle", provenUnsentHolds: [{ publicationId: "restored0", evidenceDigest: hash("unsent") }] };
  const settled = h.apply(observe, settlement);
  assert.equal(settled.state.physicalDebits.length, 1);
  assert.equal(settled.state.runs[1].reservations.filter(hold => hold.status === "RESERVED").length, 4);
  const receipt = { type: "RECORD_RECEIPT", runId: "run1", publicationId: "old", binding: binding("old"),
    qualityVerified: true, catalogMatched: true, ownership };
  assert.equal(r.reduceScheduler(settled.state, receipt, h.context()).decision.value, "LATE_RECORDED");
  const restored = { ...settled.state, physicalDebits: [] };
  h.state = restored;
  const denied = h.apply(receipt, { requestId: "late-receipt" }, false);
  assert.equal(denied.decision.reason, "PHYSICAL_DEBIT_REQUIRED");
  assert.equal(denied.state, restored);
  assert.equal(denied.state.runs[0].late.length, 0);
  const replay = h.apply(observe, settlement);
  assert.equal(replay.decision.value, "REPLAY:EFFECT_OBSERVED");
  assert.equal(replay.state, restored);
  const repaired = h.apply(observe, { requestId: "restore-debit" });
  assert.equal(repaired.decision.value, "EFFECT_OBSERVED");
  assert.deepEqual(repaired.state.physicalDebits, settled.state.physicalDebits);
  assert.deepEqual(repaired.state.effects, settled.state.effects);
  assert.deepEqual(repaired.state.runs[1], settled.state.runs[1]);
  const recorded = h.apply(receipt, { requestId: "late-receipt" });
  assert.equal(recorded.decision.value, "LATE_RECORDED");
  assert.equal(h.apply(receipt, { requestId: "late-receipt" }).state, recorded.state);
  assert.equal(h.apply(receipt).decision.value, "RECEIPT_REPLAY");
  assert.equal(h.state.physicalDebits.length, 1);
  assert.equal(h.state.runs[0].late.length, 1);
});

test("Phase2A.3/I05 receipt replay rechecks the unique matching scheduled debit", () => {
  const h = active();
  h.reserve("published");
  h.dispatch("published");
  h.observe("published");
  const receipt = { type: "RECORD_RECEIPT", runId: "run1", publicationId: "published", binding: binding("published"),
    qualityVerified: true, catalogMatched: true, ownership };
  const requestId = "accepted-receipt";
  const recorded = h.apply(receipt, { requestId }).state;
  const [debit] = recorded.physicalDebits;
  const wrongScope = { ...scope, environment: "other" };
  for (const [physicalDebits, reason] of [
    [[], "PHYSICAL_DEBIT_REQUIRED"],
    [[{ ...debit, lane: "MANUAL" }, { ...debit, scope: wrongScope }], "PHYSICAL_DEBIT_REQUIRED"],
    [[{ ...debit, effectDate: "2026-12-10" }], "INVALID_PROJECTION"],
    [[{ ...debit, evidenceDigest: hash("wrong-effect") }], "INVALID_PROJECTION"],
    [[debit, debit], "INVALID_PROJECTION"]
  ]) {
    const restored = { ...recorded, physicalDebits };
    for (const ctx of [h.context({ requestId }), h.context()]) {
      const result = r.reduceScheduler(restored, receipt, ctx);
      assert.equal(result.decision.reason, reason);
      assert.equal(result.state, restored);
    }
  }
  const replay = h.apply(receipt, { requestId });
  assert.equal(replay.decision.value, "REPLAY:CREDIT_RECORDED");
  assert.equal(replay.state, recorded);
});
