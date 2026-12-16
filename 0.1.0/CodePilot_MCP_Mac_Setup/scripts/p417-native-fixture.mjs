/** Shared fixture adapter for the P4 Windows offline route acceptance. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile,readFile } from "node:fs/promises";
import { join } from "node:path";
import { createDriver } from "./bbc-stage-driver.mjs";

export function createOfflineFixtureDriver(env,meta,rawCaption,clip){
  const {id,channel_id:channel}=meta;
  return createDriver(env,{
    async list(channelId){return channelId===channel?[id,"Other000001",id]:[];},
    async metadata(videoId){return videoId===id?meta:{...meta,id:videoId,timestamp:meta.timestamp-86400,release_timestamp:null};},
    async download(videoId,dir){
      assert.equal(videoId,id);
      const path=join(dir,"fixture.m4a");
      if(Buffer.isBuffer(clip))await import("node:fs/promises").then(fs=>fs.writeFile(path,clip,{flag:"wx"}));
      else await copyFile(clip,path);
      return {video_id:id,status:"DOWNLOADED",full_decode:true,path,sha256:createHash("sha256").update(await readFile(path)).digest("hex")};
    },
    async caption(videoId,media){
      assert.equal(videoId,id);
      return {...rawCaption,media_sha256:media,source_evidence:{...rawCaption.source_evidence,channel_id:channel}};
    },
  });
}
