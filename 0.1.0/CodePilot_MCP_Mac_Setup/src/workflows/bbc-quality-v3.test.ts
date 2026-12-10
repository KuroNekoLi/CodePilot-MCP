import test from "node:test";
import assert from "node:assert/strict";
import { routeV3Target, v3FinalSizeCheck, findMediaValidationReceipt, mediaValidationPayload, applyTranscriptCorrections } from "./bbc-quality-v3.js";
import { hashCanonical } from "../coordinator/bbc-client.js";
test("DOWNLOAD receipt binds actual full decode to the exact media hash and is deterministic",()=>{
 const hash="a".repeat(64),other="b".repeat(64);
 const result={status:"READY",full_decode:true,media_sha256:hash,duration_ms:4000,format:"m4a",media_bytes:100};
 const payload=mediaValidationPayload(result,hash);
 const receipt={stage:"DOWNLOAD",receipt_type:"media_validation",dependency_hash:hash,payload,receipt_sha256:hashCanonical(payload)};
 assert.equal(findMediaValidationReceipt([receipt],hash),receipt);
 assert.equal(findMediaValidationReceipt([receipt],other),undefined);
 assert.equal(findMediaValidationReceipt([{...receipt,stage:"TRANSCRIPTION"}],hash),undefined);
 assert.equal(findMediaValidationReceipt([{...receipt,payload:{...payload,full_decode:false}}],hash),undefined);
 assert.equal(findMediaValidationReceipt([{...receipt,receipt_sha256:other}],hash),undefined);
 assert.equal(hashCanonical(mediaValidationPayload(result,hash)),receipt.receipt_sha256);
 for(const bad of [{...result,full_decode:false},{...result,status:"BLOCKED"},{...result,media_sha256:other},{...result,duration_ms:0}])
   assert.throws(()=>mediaValidationPayload(bad,hash),/MEDIA_VALIDATION_REQUIRED/);
});
test("V3 selects independent recovery models only for P0/P1 and respects attempt ceiling",()=>{
 const availableMethods=["qwen","large-v3"];
 assert.equal(routeV3Target({severity:"P1",priorAttempts:1,usedMethods:[],availableMethods}).method,"qwen");
 assert.equal(routeV3Target({severity:"P0",priorAttempts:2,usedMethods:["qwen"],availableMethods}).method,"large-v3");
 for(const severity of ["P2","P3","UNKNOWN"])assert.equal(routeV3Target({severity,priorAttempts:0,usedMethods:[],availableMethods}).method,null);
 assert.equal(routeV3Target({severity:"P1",priorAttempts:3,usedMethods:[],availableMethods}).method,null);
 assert.equal(routeV3Target({severity:"P1",priorAttempts:1,usedMethods:availableMethods,availableMethods}).method,null);
});
test("V3 final preflight uses actual coordinator and publisher minima",()=>{
 const mb=1024*1024,limits={artifact_bytes:256*mb,media_bytes:200*mb,small_bytes:2*mb,publisher_configured:true},sizes={media:25*mb,subtitle:1000,learning:10000};
 assert.equal(v3FinalSizeCheck(limits,sizes).status,"READY");
 assert.equal(v3FinalSizeCheck({...limits,artifact_bytes:20*mb},sizes).status,"BLOCKED");
 assert.equal(v3FinalSizeCheck(limits,{...sizes,media:201*mb}).status,"BLOCKED");
 assert.equal(v3FinalSizeCheck(limits,{...sizes,learning:3*mb}).status,"BLOCKED");
 assert.equal(v3FinalSizeCheck({...limits,publisher_configured:false},sizes).status,"BLOCKED");
 assert.throws(()=>v3FinalSizeCheck({},sizes),/LIMITS_UNKNOWN/);
});
test("ASR correction creates a dependency-bound copy and preserves original text",()=>{
 const sha="a".repeat(64),candidate={schema:"bbc-full-asr-summary-v3",media_sha256:"b".repeat(64),duration_ms:1000,windows:[],segments:[{start_ms:100,end_ms:300,text:"Jensen Hwang"},{start_ms:400,end_ms:600,text:"8K"}],decoded_coverage:"full",limitations:"review"};
 const corrections={schema:"bbc-transcript-corrections-v1",media_sha256:candidate.media_sha256,original_artifact_sha256:sha,corrections:[{segment_id:"segment:0",original_text:"Jensen Hwang",corrected_text:"Jensen Huang",reason:"Official title card spelling and clear source audio confirm the name.",evidence:[{type:"proper_noun",reference:"video opening title card",observation:"The visible name is Jensen Huang."},{type:"original_audio",reference:"00:00:00.100-00:00:00.300",observation:"The spoken surname matches Huang."}]}]};
 const fixed=applyTranscriptCorrections(candidate,corrections,sha);
 assert.equal(fixed.schema,"bbc-full-asr-corrected-v1");assert.equal(fixed.segments[0]!.text,"Jensen Huang");assert.equal(candidate.segments[0]!.text,"Jensen Hwang");assert.equal(fixed.segments[1]!.text,"8K");
 for(const bad of [{...corrections,original_artifact_sha256:"c".repeat(64)},{...corrections,corrections:[{...corrections.corrections[0],segment_id:"segment:00"}]},{...corrections,corrections:[{...corrections.corrections[0],original_text:"wrong"}]},{...corrections,corrections:[{...corrections.corrections[0],evidence:[]}] }])assert.throws(()=>applyTranscriptCorrections(candidate,bad,sha),/BBC_ASR_CORRECTION/);
});
