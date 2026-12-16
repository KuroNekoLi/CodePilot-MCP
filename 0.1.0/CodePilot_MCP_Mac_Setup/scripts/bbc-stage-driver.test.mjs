import test from "node:test";
import assert from "node:assert/strict";
import { verifiedShortSource, createDriver } from "./bbc-stage-driver.mjs";
const day=Date.parse("2026-12-12T08:00:00+08:00");
const source={id:"Fixture0001",channel_id:"approved",title:"News",timestamp:day/1000-1,
  duration:89,live_status:"not_live",availability:"public"};
test("P415 source metadata requires actual same-day VOD and approved channel",()=>{
  assert.equal(verifiedShortSource(source,["approved"],day).precision,"ACTUAL");
  for(const patch of [{timestamp:undefined,upload_date:"20261212"},{timestamp:day/1000+1},
    {timestamp:day/1000-86400},{release_timestamp:source.timestamp-1},{live_status:"is_live"},
    {channel_id:"unapproved"},{availability:"private"},{duration:121}]){
    assert.equal(verifiedShortSource({...source,...patch},["approved"],day),null);
  }
});
test("P415 live driver requires pinned Native tool configuration",async()=>{
  await assert.rejects(createDriver({}),/BBC_STAGING_STAGE_INPUT_REQUIRED/);
});
