import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {validateLocalConfig,relayArgs,superviseRelay} from "./muse-local-runtime.mjs";
import {secretCommand} from "./codepilot.mjs";
test("local launcher binds one explicitly assigned device and one restricted reverse forward",()=>{
  const config={version:1,workerId:"muse-local-windows",publicHost:"muse-windows.example.test",port:18094,relay:{target:"muse-forward@vps.example.test",identityFile:"C:\\Users\\Owner\\.ssh\\muse-forward",remotePort:18194}};
  assert.equal(validateLocalConfig(config,"win32"),config);
  const args=relayArgs(config,"win32");
  assert.ok(args.includes("127.0.0.1:18194:127.0.0.1:18094"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));assert.ok(args.includes("ExitOnForwardFailure=yes"));
  assert.ok(args.includes("-N"));assert.ok(args.includes("-T"));
  assert.throws(()=>validateLocalConfig(config,"darwin"),/MUSE_LOCAL_CONFIG_INVALID/);
  assert.throws(()=>validateLocalConfig({...config,relay:{...config.relay,target:"-bad"}}, "win32"),/MUSE_LOCAL_RELAY_CONFIG_INVALID/);
  assert.throws(()=>validateLocalConfig({...config,arbitraryCommand:"example"},"win32"),/MUSE_LOCAL_CONFIG_INVALID/);
  assert.throws(()=>validateLocalConfig({...config,relay:{...config.relay,remotePort:1}},"win32"),/MUSE_LOCAL_RELAY_CONFIG_INVALID/);
  const mac={...config,workerId:"muse-local-mac",relay:{...config.relay,identityFile:"/Users/owner/.ssh/muse-forward",remotePort:18195}};
  assert.ok(relayArgs(mac,"darwin").includes("127.0.0.1:18195:127.0.0.1:18094"));
  for(const platform of ["win32","darwin"])for(const kind of ["muse-local-worker","muse-local-connector"])assert.ok(secretCommand("load",kind,platform).args.includes(kind));
  assert.throws(()=>secretCommand("load","arbitrary", "win32"),/Invalid secret identifier/);
});
test("local reverse SSH relay reconnects with bounded exponential backoff",async()=>{
  let stopped=false,starts=0;const waits=[],events=[],children=[];
  await superviseRelay({args:["-N"],spawnChild:()=>{starts++;const child=new EventEmitter();children.push(child);setImmediate(()=>child.emit("exit",255));return child;},wait:async ms=>{waits.push(ms);if(waits.length===2)stopped=true;},stopped:()=>stopped,onChild:child=>events.push(child)});
  assert.equal(starts,2);assert.deepEqual(waits,[1000,2000]);assert.equal(events[0],children[0]);assert.equal(events[1],undefined);assert.equal(events[2],children[1]);assert.equal(events[3],undefined);
});
