import assert from "node:assert/strict";
import { test } from "node:test";
import { validateScheduleAdminRequest, scheduleNativeAdminRequest } from "./schedule-native-admin.js";
const base = "/api/v1/admin/schedules";
test("native schedule helper admits only explicit schedule operations", () => {
  for (const r of [{method:"GET",path:base},{method:"POST",path:base+"/tick",body:{}},{method:"POST",path:base,key:"request-1",body:{}},{method:"PUT",path:base+"/demo",key:"edit-1",body:{}},{method:"POST",path:base+"/demo/control",key:"stop-1",body:{action:"STOP"}}]) assert.deepEqual(validateScheduleAdminRequest(r),r);
  for (const r of [{method:"GET",path:"/api/v2/maintenance/status"},{method:"GET",path:base+"/../workers"},{method:"POST",path:base+"/demo/control",body:{}},{method:"DELETE",path:base+"/demo"},{method:"GET",path:base,headers:{}},{method:"POST",path:base+"/tick",body:{unexpected:1}},{method:"GET",path:base+"?query=x"}]) assert.throws(()=>validateScheduleAdminRequest(r),/AUTONOMOUS_SCHEDULE_REQUEST_INVALID/);
});
test("missing Coordinator authorization fails closed; authenticated request is loopback only", async () => {
  const r = {method:"GET",path:base};
  await assert.rejects(scheduleNativeAdminRequest(r,""),/AUTONOMOUS_SCHEDULE_AUTHORIZATION_REQUIRED/);
  let called = false;
  const fake = (async (url: string, init: RequestInit) => {
    called = true;
    assert.equal(url,"http://127.0.0.1:8090"+base);
    assert.equal(init.redirect,"error");
    assert.equal(new Headers(init.headers).get("x-coordinator-admin-token"),"test-fixture");
    return Response.json({schedules:[]});
  }) as typeof fetch;
  assert.deepEqual(await scheduleNativeAdminRequest(r,"test-fixture",fake),{schedules:[]});
  assert.equal(called,true);
});
