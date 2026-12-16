import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionScheduleOwner } from "./provision-autonomous-schedule-owner.mjs";
test("Owner opt-in is persisted only after authenticated schedule readback",()=>{
  const dir = mkdtempSync(join(tmpdir(),"schedule-owner-test-"));
  const marker = join(dir,"autonomous-schedule-owner.json");
  try {
    const config = {schema:1,enabled:true,ssh_target:"owner@example.invalid",ssh_identity:join(dir,"fixture-key")};
    writeFileSync(join(dir,"automatic-runtime-update.json"),JSON.stringify(config),{mode:0o600});
    assert.throws(()=>provisionScheduleOwner(dir,()=>({status:1,stderr:"denied"}),"win32"),/OWNER_HELPER_UNAVAILABLE/);
    assert.equal(existsSync(marker),false);
    assert.throws(()=>provisionScheduleOwner(dir,()=>({status:0,stdout:"{}"}),"win32"),/OWNER_RESPONSE_INVALID/);
    assert.equal(existsSync(marker),false);
    const fake = (cmd,args,options)=>{
      assert.equal(cmd,"ssh");
      assert.ok(args.includes("StrictHostKeyChecking=yes"));
      assert.ok(args.includes("IdentitiesOnly=yes"));
      assert.equal(args.at(-1),"/usr/local/sbin/codepilot-coordinator-schedule-admin");
      assert.deepEqual(JSON.parse(options.input),{method:"GET",path:"/api/v1/admin/schedules"});
      return {status:0,stdout:JSON.stringify({schedules:[],timers:[],recent_runs:[]})};
    };
    assert.deepEqual(provisionScheduleOwner(dir,fake,"win32"),{status:"AUTHORIZED"});
    const saved=JSON.parse(readFileSync(marker,"utf8"));
    assert.deepEqual(Object.keys(saved).sort(),["binding","enabled","schema"]);
    assert.match(saved.binding,/^[a-f0-9]{64}$/);
    assert.deepEqual(provisionScheduleOwner(dir,fake,"win32"),{status:"AUTHORIZED"});
    assert.deepEqual(JSON.parse(readFileSync(marker,"utf8")),saved);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
