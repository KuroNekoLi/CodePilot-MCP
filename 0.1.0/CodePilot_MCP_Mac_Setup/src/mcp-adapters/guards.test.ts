import {before,after} from 'node:test';
import {mkdtemp as trustMkdtemp,rm as trustRm} from 'node:fs/promises';
import {tmpdir as trustTmpdir} from 'node:os';
import {join as trustJoin} from 'node:path';
let trustFixtureDirectory='',trustPreviousDirectory:string|undefined;
before(async()=>{trustPreviousDirectory=process.env.CODEPILOT_DATA_DIR;trustFixtureDirectory=await trustMkdtemp(trustJoin(trustTmpdir(),'codepilot-permission-tests-'));process.env.CODEPILOT_DATA_DIR=trustFixtureDirectory;});
after(async()=>{if(trustPreviousDirectory===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=trustPreviousDirectory;await trustRm(trustFixtureDirectory,{recursive:true,force:true});});
import assert from 'node:assert/strict';import {test} from 'node:test';
import {mkdtemp,mkdir,symlink,rm,realpath} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {guardCall,filterResult} from './guards.js';import type {Session} from './sessions.js';import {builtinRegistry} from './config.js';import type {RawCall} from './manager.js';
const makeSession=():Session=>({id:'fixture',project:'p',approval:'a',root:'/tmp/approved',mode:'interactive',scope:{origins:['https://fixture.invalid'],desktop:[{app:'FixtureApp',window_title:'Fixture window'}],full_screen:false,allow_existing_browser:false},expires:Date.now()+60000,abort:new AbortController(),revoked:false,trust_revision:0});
const result=(data:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(data)}]});
const browser=builtinRegistry().adapters[0]!,desktop=builtinRegistry().adapters[1]!;
test('project paths reject symlink escapes, including nonexistent descendants',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'codepilot-scope-'));
 try{const root=join(dir,'approved'),outside=join(dir,'outside');await mkdir(root);await mkdir(outside);await symlink(outside,join(root,'escape'),process.platform==='win32'?'junction':'dir');const s={...makeSession(),root:await realpath(root)},config={...browser,kind:'project' as const};const raw:RawCall=async()=>result({});
  await assert.rejects(guardCall(config,s,'read',{path:'escape/new/file.txt'},raw),/MCP_PROJECT_PATH_DENIED/);
  await assert.rejects(guardCall(config,s,'read',{path:'../outside'},raw),/MCP_PROJECT_PATH_DENIED/);
  assert.deepEqual(await guardCall(config,s,'read',{path:'new/file.txt'},raw),{path:'new/file.txt'});
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('browser origins, file/script arguments, sensitive fields and high-risk targets fail closed',async()=>{
 const session=makeSession();const raw:RawCall=async(_,args)=>result(args.args?{label:'Submit transfer',type:'button',href:null}:{href:'https://fixture.invalid/',width:800,height:600,masks:[],active:{tag:'INPUT',type:'password'}});
 await assert.rejects(guardCall(browser,session,'new_page',{url:'https://outside.invalid/'},raw),/MCP_ORIGIN_DENIED/);
 await assert.rejects(guardCall(browser,session,'navigate_page',{pageId:1,url:'https://fixture.invalid',initScript:'unsafe'},raw),/MCP_ARGUMENT_NOT_ALLOWED/);
 await assert.rejects(guardCall(browser,session,'click',{pageId:1,uid:'test'},raw),/MCP_HIGH_RISK_ACTION_DENIED/);
 await assert.rejects(guardCall(browser,session,'type_text',{pageId:1,text:'ordinary'},raw),/MCP_FOCUSED_INPUT_NOT_VERIFIED/);
 await assert.rejects(guardCall(browser,session,'press_key',{pageId:1,key:'Enter'},raw),/MCP_KEY_NOT_ALLOWED/);
});
test('browser title-bearing page lists and Network responses never expose out-of-scope pages or raw headers/body',async()=>{
 const s=makeSession(),raw:RawCall=async()=>result({href:'https://fixture.invalid/',width:800,height:600,masks:[]});
 const pages=await filterResult(browser,s,'list_pages',{}, {content:[{type:'text',text:'## Pages\n1: Fixture (https://fixture.invalid/) [selected]\n2: Private (https://private.invalid/)'}]},raw);assert.ok(!JSON.stringify(pages).includes('private.invalid'));assert.ok(JSON.stringify(pages).includes('Fixture'));
 const network=await filterResult(browser,s,'get_network_request',{pageId:1},{content:[{type:'text',text:'# Network\nRequest URL: https://fixture.invalid/\nStatus: 418\nAuthorization: Bearer sensitive\nbody: private-fixture'}]},raw);assert.ok(!JSON.stringify(network).includes('sensitive'));assert.ok(!JSON.stringify(network).includes('private-fixture'));assert.ok(JSON.stringify(network).includes('418'));
});
test('desktop coordinates, arbitrary App switching, secure fields and app-wide AX output are constrained',async()=>{
 const s=makeSession(),window={app:'FixtureApp',title:'Fixture window',id:1,position:{x:100,y:100},size:{w:400,h:300},minimized:false};
 const raw:RawCall=async(tool)=>tool==='list_windows'?result({windows:[window]}):tool==='get_ui_elements'?result({elements:[{role:'AXWindow',title:window.title,position:window.position,size:{width:400,height:300}},{role:'AXTextArea',position:{x:110,y:140},size:{width:380,height:250}}]}):result({success:true});
 await assert.rejects(guardCall(desktop,s,'click',{x:20,y:20},raw),/MCP_COORDINATE_SCOPE_DENIED/);
 await assert.rejects(guardCall(desktop,s,'open_application',{name:'unapproved'},raw),/MCP_DESKTOP_APP_DENIED/);
 await guardCall(desktop,s,'get_ui_elements',{},raw);
 await assert.rejects(filterResult(desktop,s,'get_ui_elements',{},result({elements:[{role:'AXWindow',title:'Other private window'}]}),raw),/MCP_AX_WINDOW_SCOPE_UNVERIFIED/);
 const secure:RawCall=async tool=>tool==='list_windows'?result({windows:[window]}):result({elements:[{role:'AXSecureTextField'}]});
 await assert.rejects(guardCall(desktop,s,'screenshot',{},secure),/MCP_SENSITIVE_WINDOW_DENIED/);
});
test("desktop AX filtering excludes native overlays from disclosure and input", async () => {
  const s = makeSession();
  const window = {
    app: "FixtureApp",
    title: "Fixture window",
    id: 1,
    position: { x: 100, y: 100 },
    size: { w: 400, h: 300 },
    minimized: false,
  };
  const tree = {
    elements: [
      {
        role: "AXWindow",
        title: window.title,
        position: window.position,
        size: { width: 400, height: 300 },
      },
      {
        role: "AXWindow",
        title: "Untrusted overlay",
        position: { x: 110, y: 105 },
        size: { width: 80, height: 20 },
      },
      {
        role: "AXStaticText",
        value: "foreign-private",
        position: { x: 115, y: 108 },
        size: { width: 60, height: 15 },
      },
      {
        role: "AXTextArea",
        value: "authorized fixture",
        position: { x: 110, y: 140 },
        size: { width: 380, height: 250 },
      },
    ],
  };
  const raw: RawCall = async (tool) =>
    tool === "list_windows"
      ? result({ windows: [window] })
      : tool === "get_ui_elements"
        ? result(tree)
        : result({ success: true });
  await guardCall(desktop, s, "get_ui_elements", {}, raw);
  const filtered = await filterResult(
    desktop,
    s,
    "get_ui_elements",
    {},
    result(tree),
    raw,
  );
  assert.ok(!JSON.stringify(filtered).includes("foreign-private"));
  assert.ok(JSON.stringify(filtered).includes("authorized fixture"));
  await assert.rejects(
    guardCall(desktop, s, "click", { x: 120, y: 110 }, raw),
    /MCP_COORDINATE_SCOPE_DENIED/,
  );
  await guardCall(desktop, s, "click", { x: 150, y: 180 }, raw);
  await guardCall(desktop, s, "type_text", { text: "ordinary fixture" }, raw);
  const unbounded = {
    elements: [
      tree.elements[0],
      { role: "AXWindow", title: "Unknown bounds" },
    ],
  };
  await assert.rejects(
    filterResult(desktop, s, "get_ui_elements", {}, result(unbounded), raw),
    /MCP_AX_WINDOW_SCOPE_UNVERIFIED/,
  );
});
