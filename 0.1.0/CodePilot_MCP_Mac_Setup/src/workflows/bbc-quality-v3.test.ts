import test from "node:test";
import assert from "node:assert/strict";
import { routeV3Target, v3FinalSizeCheck } from "./bbc-quality-v3.js";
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
