import test from "node:test";
import assert from "node:assert/strict";
import { routeV3Target, v3FinalSizeCheck, findMediaValidationReceipt, mediaValidationPayload } from "./bbc-quality-v3.js";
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
