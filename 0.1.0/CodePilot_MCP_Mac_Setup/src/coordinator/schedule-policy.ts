import { createHash } from "node:crypto";

/** P2A only: deterministic decisions. No clock reads, persistence, leases or I/O. */
export const PHYSICAL_DAY_CAP = 5;
export const TIME_ZONE = "Asia/Taipei";
const TAIPEI_OFFSET_MS = 8 * 3600000;
export const FIRST_SCHEDULER_INSTANT = -TAIPEI_OFFSET_MS;
const MAX_TAIPEI_INSTANT = 253402300799999 - TAIPEI_OFFSET_MS;
export type Decision<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };
export const accept = <T>(value: T): Decision<T> => ({ ok: true, value });
export const reject = (reason: string): Decision<never> => ({ ok: false, reason });
export class PolicyInputError extends Error {}
export function requireInput(condition: unknown, message = "INVALID_POLICY_INPUT"): asserts condition {
  if (!condition) throw new PolicyInputError(message);
}
export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_(][A-Za-z0-9_.:()/\-]{0,255}$/.test(value);
}
export function canonicalYouTubeVideoId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{11}$/.test(value); }
export function count(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
export function instant(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= FIRST_SCHEDULER_INSTANT && value <= MAX_TAIPEI_INSTANT;
}
function deadlineInstant(value: unknown): value is number {
  return instant(value) || value === MAX_TAIPEI_INSTANT + 1;
}
export function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
const plain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) && Object.getOwnPropertySymbols(value).length === 0 &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(d => "value" in d && d.enumerable === true);

/** Canonical bounded JSON, then SHA-256; never invokes user toJSON/getters. */
export function commandDigest(value: unknown): string {
  const active = new Set<object>(); let nodes = 0;
  const encode = (v: unknown, depth: number): string => {
    requireInput(++nodes <= 10000 && depth <= 32);
    if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") { requireInput(Number.isFinite(v)); return JSON.stringify(v); }
    requireInput(typeof v === "object" && v !== null && !active.has(v)); active.add(v);
    let result: string;
    if (Array.isArray(v)) {
      requireInput(v.length <= 10000);
      const entries: string[] = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i)); requireInput(d && "value" in d);
        entries.push(encode(d.value, depth + 1));
      }
      result = `[${entries.join(",")}]`;
    } else {
      requireInput(plain(v));
      result = `{${Object.keys(v).sort().map(key => {
        const d = Object.getOwnPropertyDescriptor(v, key); requireInput(d && "value" in d);
        return `${JSON.stringify(key)}:${encode(d.value, depth + 1)}`;
      }).join(",")}}`;
    }
    active.delete(v); return result;
  };
  const encoded = encode(value, 0); requireInput(Buffer.byteLength(encoded) <= 1048576);
  return createHash("sha256").update(encoded, "utf8").digest("hex");
}

export interface TargetIdentity { readonly project: string; readonly database: string; readonly bucket: string; readonly ownerUid: string }
export interface AutomaticScope { readonly environment: string; readonly workflowId: string; readonly target: TargetIdentity }
export function scopeKey(scope: AutomaticScope): string {
  requireInput(plain(scope) && plain(scope.target));
  const values = [scope.environment, scope.workflowId, scope.target.project, scope.target.database, scope.target.bucket, scope.target.ownerUid];
  requireInput(values.every(identifier)); return JSON.stringify(values);
}
export interface RuntimeContract {
  readonly repositoryRevision: string; readonly contractDigest: string; readonly schemaVersion: number;
  readonly workerContract: string; readonly publisherContract: string; readonly catalogProtocol: 3;
  readonly qualityPolicyDigest: string; readonly validatorDigest: string; readonly kitDigest: string;
}
export function runtimeAdmission(expected: RuntimeContract, actual: unknown, authorized: boolean): Decision<"ADMIT"> {
  const valid = (v: unknown): v is RuntimeContract => plain(v) &&
    typeof v.repositoryRevision === "string" && /^[a-f0-9]{40}$/.test(v.repositoryRevision) && digest(v.contractDigest) &&
    count(v.schemaVersion) && v.schemaVersion > 0 && identifier(v.workerContract) && identifier(v.publisherContract) &&
    v.catalogProtocol === 3 && digest(v.qualityPolicyDigest) && digest(v.validatorDigest) && digest(v.kitDigest) && Object.keys(v).length === 9;
  if (authorized !== true || !valid(expected) || !valid(actual) || commandDigest(expected) !== commandDigest(actual)) return reject("UNSUPPORTED_RUNTIME_OR_SCOPE");
  return accept("ADMIT");
}
export type SchemaRoot = { readonly kind: "EMPTY" } | { readonly kind: "EXISTING"; readonly schemaVersion: number | null; readonly contractDigest: string | null; readonly epoch: string | null };
export function schemaAdmission(root: SchemaRoot, expected: { readonly schemaVersion: number; readonly contractDigest: string; readonly epoch: string }, explicitInit: boolean, authorized: boolean): Decision<"INITIALIZE" | "OPEN"> {
  if (!count(expected.schemaVersion) || expected.schemaVersion === 0 || !digest(expected.contractDigest) || !identifier(expected.epoch) || authorized !== true) return reject("SCHEMA_VERSION_MISMATCH");
  if (root.kind === "EMPTY") return explicitInit === true ? accept("INITIALIZE") : reject("INITIALIZATION_NOT_AUTHORIZED");
  return root.kind === "EXISTING" && root.schemaVersion === expected.schemaVersion && root.contractDigest === expected.contractDigest && root.epoch === expected.epoch ? accept("OPEN") : reject("SCHEMA_VERSION_MISMATCH");
}

export function validBusinessDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?:19[7-9][0-9]|[2-9][0-9]{3})-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}
export function parseOffsetInstant(value: string): Decision<number> {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m || (m[1] !== "1969-12-31" && !validBusinessDate(m[1])) ||
      Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4]) > 59) return reject("INVALID_OFFSET_INSTANT");
  const offset = m[5]!;
  if (offset !== "Z" && (Number(offset.slice(1, 3)) > 14 || Number(offset.slice(4)) > 59 || Number(offset.slice(1, 3)) === 14 && Number(offset.slice(4)) !== 0)) return reject("INVALID_OFFSET_INSTANT");
  const ms = Date.parse(value); return instant(ms) ? accept(ms) : reject("INVALID_OFFSET_INSTANT");
}
export function taipeiBusinessDate(ms: number): string {
  requireInput(instant(ms));
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}
export interface DayWindow { readonly businessDate: string; readonly startMs: number; readonly dueMs: number; readonly deadlineMs: number }
export function dayWindow(businessDate: string, startMinute = 480): DayWindow {
  requireInput(validBusinessDate(businessDate) && count(startMinute) && startMinute < 1440);
  const startMs = Date.parse(`${businessDate}T00:00:00.000+08:00`);
  requireInput(instant(startMs) && deadlineInstant(startMs + 86400000));
  return { businessDate, startMs, dueMs: startMs + startMinute * 60000, deadlineMs: startMs + 86400000 };
}
export function occurrenceKey(scheduleId: string, businessDate: string): string {
  requireInput(identifier(scheduleId) && validBusinessDate(businessDate));
  return JSON.stringify([scheduleId, businessDate]); // Revision deliberately excluded.
}
export function compareRevision(current: number, expected: number): Decision<number> {
  return count(current) && current > 0 && current < Number.MAX_SAFE_INTEGER && current === expected ? accept(current + 1) : reject("REVISION_CONFLICT");
}
export function replayDecision(oldDigest: string, newDigest: string): Decision<"REPLAY"> {
  return digest(oldDigest) && digest(newDigest) && oldDigest === newDigest ? accept("REPLAY") : reject("REQUEST_CONFLICT");
}

export type Lane = { readonly kind: "MANUAL" } | { readonly kind: "SCHEDULED"; readonly runId: string };
export type ClaimRoute = "generic" | "exact" | "recovery";
export function laneAdmission(route: ClaimRoute, request: Lane, job: Lane, versionAdmitted: boolean): Decision<"ELIGIBLE"> {
  if (versionAdmitted !== true) return reject("REJECT_VERSION");
  if (!["generic", "exact", "recovery"].includes(route)) return reject("INVALID_CLAIM_ROUTE");
  if (!["MANUAL", "SCHEDULED"].includes(request.kind) || !["MANUAL", "SCHEDULED"].includes(job.kind) || request.kind !== job.kind) return reject("REJECT_LANE");
  if (request.kind === "SCHEDULED" && (job.kind !== "SCHEDULED" || !identifier(request.runId) || request.runId !== job.runId)) return reject("REJECT_MEMBERSHIP");
  return accept("ELIGIBLE");
}
export function ownershipCollision(firstLane: Lane["kind"], explicitHandoff: boolean, liveLease: boolean, possibleEffect: boolean): "OBSERVE_EXCLUDE" | "HANDOFF_ELIGIBLE" | "CONFLICT_OBSERVE" {
  requireInput(["MANUAL", "SCHEDULED"].includes(firstLane) && [explicitHandoff, liveLease, possibleEffect].every(v => typeof v === "boolean"));
  if (firstLane === "MANUAL") return "OBSERVE_EXCLUDE";
  return explicitHandoff && !liveLease && !possibleEffect ? "HANDOFF_ELIGIBLE" : "CONFLICT_OBSERVE";
}
export interface SourceEvidence {
  readonly videoId: string; readonly channelId: string; readonly publishedAtMs: number | null;
  readonly precision: "ACTUAL" | "ESTIMATED" | "UNKNOWN"; readonly provenanceVerified: boolean;
  readonly playback: "VOD" | "LIVE" | "UPCOMING" | "POST_LIVE";
}
function validSourceWindow(window: Pick<DayWindow, "startMs" | "deadlineMs">, nowMs: number): boolean {
  return instant(window.startMs) && deadlineInstant(window.deadlineMs) && window.startMs < window.deadlineMs && instant(nowMs);
}
function actualSource(source: SourceEvidence): source is SourceEvidence & { publishedAtMs: number } {
  return canonicalYouTubeVideoId(source.videoId) && identifier(source.channelId) && source.precision === "ACTUAL" &&
    source.provenanceVerified === true && instant(source.publishedAtMs);
}
export function sourceAdmission(source: SourceEvidence, window: Pick<DayWindow, "startMs" | "deadlineMs">, nowMs: number): Decision<"ELIGIBLE"> {
  if (!validSourceWindow(window, nowMs) || !actualSource(source) || source.playback !== "VOD" ||
      source.publishedAtMs < window.startMs || source.publishedAtMs >= window.deadlineMs) return reject("INELIGIBLE_SOURCE");
  if (source.publishedAtMs > nowMs) return reject("SOURCE_TIMESTAMP_IN_FUTURE");
  return accept("ELIGIBLE");
}
export function selectCandidates(sources: readonly SourceEvidence[], window: Pick<DayWindow, "startMs" | "deadlineMs">, targetCount: number, allowedChannels: readonly string[], nowMs: number, existingVideoIds: readonly string[] = []): Decision<readonly SourceEvidence[]> {
  if (!validSourceWindow(window, nowMs) || !count(targetCount) || targetCount < 1 || targetCount > PHYSICAL_DAY_CAP ||
      sources.length > 10000 || allowedChannels.length === 0) return reject("INVALID_SELECTION_POLICY");
  const unique = new Map<string, SourceEvidence>();
  const conflicted = new Set<string>();
  const excluded = new Set(existingVideoIds);
  for (const source of sources) {
    if (!actualSource(source) || excluded.has(source.videoId)) continue;
    const previous = unique.get(source.videoId);
    if (!previous) unique.set(source.videoId, source);
    else if (previous.channelId !== source.channelId || previous.publishedAtMs !== source.publishedAtMs ||
      previous.playback !== source.playback) conflicted.add(source.videoId);
  }
  const eligible = [...unique.values()].filter(source => !conflicted.has(source.videoId) &&
    allowedChannels.includes(source.channelId) && sourceAdmission(source, window, nowMs).ok);
  return accept(eligible.sort((a, b) => a.publishedAtMs! - b.publishedAtMs! || (a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0)).slice(0, targetCount).map(s => ({ ...s })));
}

export interface FeatureFlags { readonly toolsVisible: boolean; readonly timer: boolean; readonly scheduledAdmission: boolean; readonly executor: boolean; readonly autopublish: boolean }
export const DEFAULT_FLAGS: FeatureFlags = Object.freeze({ toolsVisible: false, timer: false, scheduledAdmission: false, executor: false, autopublish: false });
export function scheduledFlagsAllow(flags: FeatureFlags, stage: "OCCURRENCE" | "EXECUTION" | "DISPATCH"): boolean {
  return flags.toolsVisible === true && flags.timer === true && flags.scheduledAdmission === true &&
    (stage === "OCCURRENCE" || flags.executor === true) && (stage !== "DISPATCH" || flags.autopublish === true);
}
export interface ResourceFacts { readonly manualHeadroomVerified: boolean; readonly manualDemand: boolean; readonly automaticSlots: number; readonly watermarksSafe: boolean }
export function resourceAdmission(facts: ResourceFacts): Decision<"ELIGIBLE"> {
  return facts.manualHeadroomVerified === true && facts.manualDemand === false && count(facts.automaticSlots) && facts.automaticSlots > 0 && facts.watermarksSafe === true ? accept("ELIGIBLE") : reject("WAITING_RESOURCE");
}
export type RunStatus = "DUE" | "ACTIVE" | "WAITING" | "CLOSING" | "SUCCEEDED" | "PARTIAL" | "FAILED" | "CANCELLED" | "MISSED";
export const closedRun = (status: RunStatus): boolean => ["CLOSING", "SUCCEEDED", "PARTIAL", "FAILED", "CANCELLED", "MISSED"].includes(status);
export function dispatchAdmission(input: {
  readonly flags: FeatureFlags; readonly grantActive: boolean; readonly versionAdmitted: boolean; readonly ownerValid: boolean;
  readonly qualityVerified: boolean; readonly maintenance: boolean; readonly status: RunStatus | "PAUSED";
  readonly nowMs: number; readonly dueMs: number; readonly deadlineMs: number;
  readonly resources: ResourceFacts;
}): Decision<"ELIGIBLE"> {
  return scheduledFlagsAllow(input.flags, "DISPATCH") &&
    [input.grantActive, input.versionAdmitted, input.ownerValid, input.qualityVerified].every(v => v === true) &&
    resourceAdmission(input.resources).ok && input.maintenance === false && input.status === "ACTIVE" && instant(input.nowMs) && instant(input.dueMs) && deadlineInstant(input.deadlineMs) && input.dueMs < input.deadlineMs &&
    input.nowMs >= input.dueMs && input.nowMs < input.deadlineMs ? accept("ELIGIBLE") : reject("DISPATCH_STOPPED");
}
export interface Budget { readonly calls: number; readonly tokens: number; readonly currencyMinor: number }
export function budgetAdmission(limit: Budget, spent: Budget, unknown: Budget, requested: Budget): Decision<"ELIGIBLE"> {
  for (const key of ["calls", "tokens", "currencyMinor"] as const) {
    if (![limit[key], spent[key], unknown[key], requested[key]].every(count)) return reject("INVALID_BUDGET");
    const total = spent[key] + unknown[key] + requested[key];
    if (!Number.isSafeInteger(total) || total > limit[key]) return reject("BUDGET_EXHAUSTED");
  }
  if (requested.calls < 1 || requested.tokens < 1) return reject("INVALID_BUDGET_REQUEST");
  return accept("ELIGIBLE");
}
export function reservationAdmission(credit: number, possible: number, targetCount: number, physical: number, possibleToday: number, cap = PHYSICAL_DAY_CAP): Decision<"RESERVE"> {
  if (![credit, possible, targetCount, physical, possibleToday].every(count) || targetCount < 1 || targetCount > PHYSICAL_DAY_CAP || cap !== PHYSICAL_DAY_CAP) return reject("INVALID_CAPACITY");
  return credit + possible < targetCount && physical + possibleToday < PHYSICAL_DAY_CAP ? accept("RESERVE") : reject("CAPACITY_EXHAUSTED");
}

export interface PublicationBinding {
  readonly publicationId: string; readonly generation: number; readonly manifestHash: string; readonly target: TargetIdentity;
  readonly videoId: string; readonly mediaHash: string; readonly subtitleHash: string; readonly learningHash: string;
  readonly catalogHash: string; readonly qualityReceiptId: string; readonly qualityDigest: string;
  readonly publisherContract: string; readonly catalogProtocol: 3;
}
export function validBinding(value: unknown): value is PublicationBinding {
  if (!plain(value) || !plain(value.target) || Object.keys(value).length !== 13 || Object.keys(value.target).length !== 4) return false;
  return identifier(value.publicationId) && count(value.generation) && value.generation > 0 && canonicalYouTubeVideoId(value.videoId) && identifier(value.qualityReceiptId) &&
    identifier(value.publisherContract) && value.catalogProtocol === 3 && [value.manifestHash, value.mediaHash, value.subtitleHash, value.learningHash, value.catalogHash, value.qualityDigest].every(digest) &&
    [value.target.project, value.target.database, value.target.bucket, value.target.ownerUid].every(identifier);
}
export function receiptAdmission(actual: unknown, expected: PublicationBinding, qualityVerified: boolean, catalogMatched: boolean, alreadyRecorded: boolean, acceptedAtMs: number, deadlineMs: number): Decision<"CREDIT" | "LATE" | "REPLAY"> {
  if (!validBinding(actual) || !validBinding(expected) || qualityVerified !== true || catalogMatched !== true || commandDigest(actual) !== commandDigest(expected) || !instant(acceptedAtMs) || !deadlineInstant(deadlineMs)) return reject("RECEIPT_MISMATCH");
  if (alreadyRecorded === true) return accept("REPLAY");
  return accept(acceptedAtMs < deadlineMs ? "CREDIT" : "LATE");
}
export type EffectState = "DISPATCHED" | "UNKNOWN" | "VERIFIED" | "PROVEN_NO_EFFECT";
export interface PublicationEffect {
  readonly scope: AutomaticScope; readonly lane: "MANUAL" | "SCHEDULED"; readonly publicationId: string;
  readonly dispatchDate: string; readonly state: EffectState; readonly effectDate: string | null; readonly evidenceDigest: string | null;
  /** A verified cross-day effect is retained while proved-unsent holds are being resolved. */
  readonly settlementPending?: true;
}
export interface PhysicalDebit { readonly scope: AutomaticScope; readonly lane: "SCHEDULED"; readonly publicationId: string; readonly effectDate: string; readonly evidenceDigest: string }
export interface CarryDecision {
  readonly barrier: boolean; readonly reason: "CLEAR" | "UNRESOLVED" | "CONFLICT" | "CAP_EXCEEDED";
  readonly newSlots: number; readonly physicalToday: number; readonly debitsToApply: readonly PhysicalDebit[];
}
/** Current projections in, proposed debits out. Caller must atomically persist before unblocking. */
export function carryBarrier(scope: AutomaticScope, today: string, effects: readonly PublicationEffect[], debits: readonly PhysicalDebit[]): CarryDecision {
  const key = scopeKey(scope); requireInput(validBusinessDate(today));
  const effectsById = new Map<string, PublicationEffect>(); const debitById = new Map<string, PhysicalDebit>();
  const blocked = (reason: CarryDecision["reason"], physicalToday = 0): CarryDecision => ({ barrier: true, reason, newSlots: 0, physicalToday, debitsToApply: [] });
  for (const debit of debits) {
    if (scopeKey(debit.scope) !== key || debit.lane !== "SCHEDULED") continue;
    if (!identifier(debit.publicationId) || !validBusinessDate(debit.effectDate) || !digest(debit.evidenceDigest) || debit.effectDate > today) return blocked("CONFLICT");
    const prior = debitById.get(debit.publicationId);
    if (prior && commandDigest(prior) !== commandDigest(debit)) return blocked("CONFLICT");
    debitById.set(debit.publicationId, debit);
  }
  let unresolved = false;
  for (const effect of effects) {
    if (scopeKey(effect.scope) !== key || effect.lane !== "SCHEDULED") continue;
    if (!identifier(effect.publicationId) || !validBusinessDate(effect.dispatchDate) || effect.dispatchDate > today || !["DISPATCHED", "UNKNOWN", "VERIFIED", "PROVEN_NO_EFFECT"].includes(effect.state)) return blocked("CONFLICT");
    const prior = effectsById.get(effect.publicationId);
    if (prior && commandDigest(prior) !== commandDigest(effect)) return blocked("CONFLICT");
    effectsById.set(effect.publicationId, effect);
  }
  const proposed: PhysicalDebit[] = [];
  for (const effect of effectsById.values()) {
    const existing = debitById.get(effect.publicationId);
    if (effect.state === "VERIFIED" && effect.effectDate !== null && digest(effect.evidenceDigest)) {
      if (!validBusinessDate(effect.effectDate) || effect.effectDate < effect.dispatchDate || effect.effectDate > today) return blocked("CONFLICT");
      if (effect.settlementPending === true) {
        if (existing || effect.effectDate === effect.dispatchDate) return blocked("CONFLICT");
        unresolved = true;
        continue;
      }
      const debit: PhysicalDebit = { scope, lane: "SCHEDULED", publicationId: effect.publicationId, effectDate: effect.effectDate, evidenceDigest: effect.evidenceDigest };
      if (existing && commandDigest(existing) !== commandDigest(debit)) return blocked("CONFLICT");
      if (!existing) { proposed.push(debit); debitById.set(effect.publicationId, debit); }
    } else if (effect.state === "PROVEN_NO_EFFECT" && digest(effect.evidenceDigest) && effect.effectDate === null) {
      if (existing) return blocked("CONFLICT");
    } else {
      if (existing) return blocked("CONFLICT");
      if (effect.dispatchDate < today) unresolved = true;
    }
  }
  const physicalToday = [...debitById.values()].filter(d => d.effectDate === today).length;
  if (physicalToday > PHYSICAL_DAY_CAP) return blocked("CAP_EXCEEDED", physicalToday);
  return { barrier: unresolved, reason: unresolved ? "UNRESOLVED" : "CLEAR", newSlots: unresolved ? 0 : PHYSICAL_DAY_CAP - physicalToday, physicalToday, debitsToApply: proposed };
}
export function recoveryDecision(effect: EffectState | "NOT_SENT", submittedFence: number, currentFence: number): Decision<"READ_ONLY_SAME_PUBLICATION" | "REEVALUATE_ADMISSION" | "USE_DURABLE_RECEIPT"> {
  if (!count(currentFence) || currentFence < 1 || submittedFence !== currentFence) return reject("REJECT_STALE");
  if (effect === "DISPATCHED" || effect === "UNKNOWN") return accept("READ_ONLY_SAME_PUBLICATION");
  if (effect === "PROVEN_NO_EFFECT" || effect === "NOT_SENT") return accept("REEVALUATE_ADMISSION");
  return effect === "VERIFIED" ? accept("USE_DURABLE_RECEIPT") : reject("INVALID_EFFECT_STATE");
}
