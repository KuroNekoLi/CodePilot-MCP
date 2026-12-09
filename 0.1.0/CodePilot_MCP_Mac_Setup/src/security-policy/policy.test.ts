import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { SecurityPolicyRepository } from "./repository.js";
import { SecurityPolicyManager } from "./manager.js";

function fixture(run: (manager: SecurityPolicyManager, open: () => Database.Database) => void) {
  const dir = mkdtempSync(join(tmpdir(), "codepilot-policy-test-"));
  const open = () => new Database(join(dir, "test.sqlite3"));
  try { run(new SecurityPolicyManager(new SecurityPolicyRepository(open)), open); }
  finally { rmSync(dir, { recursive:true, force:true }); }
}

test("optional repository audits default off and project opt-in persists across instances", () => fixture((m, open) => {
  assert.equal(m.optionalAuditFor("project-a").enabled, false);
  const next = m.update(0, {scope:"project", projectId:"project-a", mode:"enabled"});
  assert.equal(next.revision, 1);
  const fresh = new SecurityPolicyManager(new SecurityPolicyRepository(open));
  assert.deepEqual(fresh.optionalAuditFor("project-a"), {revision:1, projectId:"project-a", enabled:true, source:"project"});
  assert.equal(fresh.optionalAuditFor("project-b").enabled, false);
}));

test("explicit project override wins and inherit removes it", () => fixture(m => {
  m.update(0, {scope:"global", enabled:true});
  m.update(1, {scope:"project", projectId:"project-a", mode:"disabled"});
  assert.equal(m.optionalAuditFor("project-a").enabled, false);
  assert.equal(m.optionalAuditFor("project-b").enabled, true);
  m.update(2, {scope:"project", projectId:"project-a", mode:"inherit"});
  assert.equal(m.optionalAuditFor("project-a").enabled, true);
  assert.equal(m.optionalAuditFor("project-a").source, "global");
}));

test("stale revisions fail without changing settings or audit and no-op does not advance revision", () => fixture((m, open) => {
  const second = new SecurityPolicyManager(new SecurityPolicyRepository(open));
  m.update(0, {scope:"global", enabled:true});
  assert.throws(() => second.update(0, {scope:"global", enabled:false}), /SECURITY_POLICY_REVISION_CONFLICT/);
  assert.equal(second.update(1, {scope:"global", enabled:true}).revision, 1);
  assert.equal(m.audit().length, 1);
  assert.equal(m.optionalAuditFor("project-a").enabled, true);
}));

test("corrupt persistent policy fails explicitly instead of applying a silent fallback", () => fixture((m, open) => {
  m.update(0, {scope:"global", enabled:true});
  const db = open();
  try { db.prepare("UPDATE optional_security_policy SET data_json=?").run("{}"); } finally { db.close(); }
  assert.throws(() => m.optionalAuditFor("project-a"), /SECURITY_POLICY_STATE_INVALID/);
  assert.throws(() => m.update(1, {scope:"global", enabled:false}), /SECURITY_POLICY_STATE_INVALID/);
}));

test("policy storage uses independent revision and does not alter trust state", () => fixture((m, open) => {
  const db = open();
  try {
    db.exec("CREATE TABLE central_trust_state(singleton INTEGER PRIMARY KEY, data_json TEXT NOT NULL)");
    db.prepare("INSERT INTO central_trust_state VALUES(1,?)").run('{"revision":99}');
  } finally { db.close(); }
  m.update(0, {scope:"global", enabled:true});
  const check = open();
  try { assert.deepEqual(check.prepare("SELECT data_json FROM central_trust_state").get(), {data_json:'{"revision":99}'}); }
  finally { check.close(); }
}));

test("invalid scope and project ID are rejected before persistence", () => fixture(m => {
  assert.throws(() => m.optionalAuditFor("../other"));
  assert.throws(() => m.update(0, {scope:"project", projectId:"../other", mode:"enabled"}));
  assert.equal(m.status().revision, 0);
  assert.equal(m.audit().length, 0);
}));
