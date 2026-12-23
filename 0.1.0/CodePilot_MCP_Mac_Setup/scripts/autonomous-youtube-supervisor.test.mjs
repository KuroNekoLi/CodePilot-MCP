import test from "node:test";
import assert from "node:assert/strict";
import { retryDelay, shouldSwitch, shouldRecoverFromDeferred } from "./autonomous-youtube-supervisor.mjs";

test("autonomous-youtube-supervisor switches only to a distinct non-pending revision", () => {
  assert.equal(shouldSwitch("aaa", "bbb", false), true);
  assert.equal(shouldSwitch("aaa", "aaa", false), false);
  assert.equal(shouldSwitch("aaa", "bbb", true), false);
  assert.equal(shouldSwitch(null, "bbb", false), false);
});

test("autonomous-youtube-supervisor backoff stays bounded", () => {
  assert.equal(retryDelay(1), 1000);
  assert.equal(retryDelay(2), 2000);
  assert.equal(retryDelay(99), 30000);
});

test("autonomous-youtube-supervisor clears RELEASE_DEFERRED only when healthy and not pending switch", () => {
  assert.equal(shouldRecoverFromDeferred(true, true, true, false), true);
  assert.equal(shouldRecoverFromDeferred(false, true, true, false), false);
  assert.equal(shouldRecoverFromDeferred(true, false, true, false), false);
  assert.equal(shouldRecoverFromDeferred(true, true, false, false), false);
  assert.equal(shouldRecoverFromDeferred(true, true, true, true), false);
});
