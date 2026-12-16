import assert from "node:assert/strict";
import test from "node:test";
import { commandDigest } from "../dist/coordinator/schedule-policy.js";
import { catalogAcceptanceView } from "../dist/publisher/scheduled-catalog-credit.js";

const expected={
  scope:"a".repeat(64),publication:"publication",decisionId:"b".repeat(64),binding:"c".repeat(64),
  deadlineMs:Date.parse("2026-12-14T00:01:00Z"),effectDay:"2026-12-14",
  effectTimeNanos:String(BigInt(Date.parse("2026-12-14T00:00:00Z"))*1_000_000n),
};
function fixture(acceptedAt,fields={}){
  const evidence={catalog:{revision:1,projectionDigest:"d".repeat(64)},objects:["media","subtitle","learning"]
    .map(key=>({key,generation:"1",sha256:"a".repeat(64),bytes:1}))};
  return {createTime:acceptedAt,updateTime:acceptedAt,fields:{...expected,fence:3,revision:1,
    catalogDigest:"d".repeat(64),proofDigest:commandDigest(evidence),evidence,observationId:"1".repeat(64),
    observedAt:"2026-12-14T00:00:00Z",...fields}};
}

test("immutable service timestamp classifies the exact 30-second boundary",()=>{
  const at="2026-12-14T00:00:30.000000000Z";
  const observed=catalogAcceptanceView(fixture(at),expected);
  assert.equal(observed.status,"CREDIT");
  assert.equal(observed.acceptedAt,at);
  assert.equal(catalogAcceptanceView(fixture("2026-12-14T00:00:30.000000001Z"),expected).status,"STALE");
});

test("deadline and Taipei date boundary are exclusive for credit",()=>{
  const atDeadline=fixture("2026-12-14T00:01:00Z",{observedAt:"2026-12-14T00:00:45Z"});
  assert.equal(catalogAcceptanceView(atDeadline,expected).status,"LATE");
  const lateDeadline={...expected,deadlineMs:Date.parse("2026-12-14T16:05:00Z")};
  const tomorrow=fixture("2026-12-14T16:00:00Z",{deadlineMs:lateDeadline.deadlineMs,observedAt:"2026-12-14T15:59:50Z"});
  assert.equal(catalogAcceptanceView(tomorrow,lateDeadline).status,"LATE");
});

test("an uncommitted, altered, or misbound attempt cannot project a credit",()=>{
  assert.equal(catalogAcceptanceView(null,expected).status,"UNKNOWN");
  const valid=fixture("2026-12-14T00:00:01Z");
  assert.equal(catalogAcceptanceView({...valid,updateTime:"2026-12-14T00:00:02Z"},expected).status,"UNKNOWN");
  assert.equal(catalogAcceptanceView(fixture(valid.createTime,{binding:"e".repeat(64)}),expected).status,"UNKNOWN");
  assert.equal(catalogAcceptanceView(fixture(valid.createTime,{observedAt:"2026-12-13T23:59:59Z"}),expected).status,"UNKNOWN");
});
