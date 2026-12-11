import test from "node:test";
import assert from "node:assert/strict";
import {restartAllowed} from "./muse-local-runtime.mjs";
import {retryDelay,shouldSwitch} from "./muse-windows-supervisor.mjs";
const ready={maintenance_protocol:2,global:{admission:"OPEN"},workers:[{effective_admission:"OPEN",leases:{drained:true,live_count:0,unresolved_publisher:0}}]};
test("restart fails closed for active, unknown, multiple or blocked scopes",()=>{
 assert.equal(restartAllowed(ready),true);
 for(const s of [null,{}, {...ready,global:{admission:"BLOCKED"}},{...ready,workers:[]},{...ready,workers:[...ready.workers,...ready.workers]},{...ready,workers:[{...ready.workers[0],leases:{drained:false,live_count:1,unresolved_publisher:0}}]},{...ready,workers:[{...ready.workers[0],leases:{drained:true,live_count:0,unresolved_publisher:1}}]}])assert.equal(restartAllowed(s),false);
});
test("revision update only changes an existing different approved target and avoids duplicate requests",()=>{assert.equal(shouldSwitch("a","b",false),true);assert.equal(shouldSwitch("a","a",false),false);assert.equal(shouldSwitch("a","b",true),false);assert.equal(shouldSwitch(null,"b",false),false);});
test("bounded restart backoff",()=>{assert.equal(retryDelay(1),1000);assert.equal(retryDelay(2),2000);assert.equal(retryDelay(99),30000);});
