import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { requestProjectRegistration, approveProjectRegistration } from "../workspace/registry.js";
import { previewGitCommit, applyGitCommit } from "./workflow.js";
import { governancePolicy, verifyCommitGovernance, probeGovernanceGraph } from "./governance.js";

test("global Full Trust commits without a project skip project-specific governance",async()=>{
  assert.equal(await verifyCommitGovernance(null,"/unregistered/repository","invalid-head","invalid-tree"),null);
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();

// POSIX mode flags do not establish a Windows DACL. Set up only the new
// fixture paths, with an explicit owner and inherited owner-only permissions.
function privateFixtureAcl(path:string,directory=false){
  if(process.platform!=="win32")return;
  const system=join(process.env.SystemRoot!,"System32");
  const identity=execFileSync(join(system,"whoami.exe"),["/user","/fo","csv","/nh"],{encoding:"utf8"});
  const sid=identity.match(/S-1-(?:[0-9]+-)+[0-9]+/)?.[0];
  assert.ok(sid,"fixture owner SID required");
  const icacls=join(system,"icacls.exe");
  execFileSync(icacls,[path,"/setowner","*"+sid],{stdio:"ignore"});
  execFileSync(icacls,[path,"/inheritance:r","/grant:r","*"+sid+(directory?":(OI)(CI)F":":F")],{stdio:"ignore"});
}

async function fixture() {
  const base = process.platform === "win32" ? homedir() : tmpdir();
  const dir = await realpath(await mkdtemp(join(base, "governance-test-")));
  const old = process.env.CODEPILOT_DATA_DIR;
  const data = join(dir,"data"), root = join(dir,"repo");
  process.env.CODEPILOT_DATA_DIR = data;
  await mkdir(data,{mode:0o700}); privateFixtureAcl(data,true); await mkdir(root);
  git(root,"init","-b","main");
  git(root,"config","user.name","Fixture");
  git(root,"config","user.email","fixture@example.invalid");
  await writeFile(join(root,"a.txt"),"parent\n");
  git(root,"add","a.txt");
  git(root,"-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null","commit","-m","test: 測試基準");
  const registration = await requestProjectRegistration(root);
  const project = await approveProjectRegistration(registration.request_id,"read_write");
  const id=project.project_id;
  const runner=join(data,"architecture-commit-gate.py");
  const config=join(data,"architecture-governance-"+id+".json");
  const rootPath=project.canonical_root;
  const head=git(root,"rev-parse","HEAD");
  await writeFile(join(root,"a.txt"),"staged\n"); git(root,"add","a.txt");
  const tree=git(root,"write-tree");
  // Test protocol with a fake executable, not the real Python/Dart scanner.
  // A trusted fixture program emits a receipt bound to the supplied immutable tree.
  const receipt = {policy_version:1, status:"PASS", head, tree, scanner_commit:head,
    blockers:[],warnings:[],changed_files:["lib/a.dart"],
    before_source_sha256:"a".repeat(64), after_source_sha256:"b".repeat(64)};
  const install=async (response:unknown, exit=0, extra:Record<string,unknown>={}) => {
    const windows = process.platform === "win32";
    const script=windows
      ? "import sys,json\nprint("+JSON.stringify(JSON.stringify(response))+")\nsys.exit("+exit+")\n"
      : "fixture runner";
    await writeFile(runner,script,{mode:0o600}); privateFixtureAcl(runner);
    const executable=windows ? execFileSync("python",["-c","import sys;print(sys.executable)"],{encoding:"utf8"}).trim() : join(data,"fake-python");
    const content="#!/bin/sh\nprintf '%s\\n' '"+JSON.stringify(response).replaceAll("'","'\\''")+"'\nexit "+exit+"\n";
    if (!windows) await writeFile(executable,content,{mode:0o700});
    const policy={version:1,project_id:id,root:rootPath,python:executable,dart:windows?process.execPath:"/usr/bin/false",
      runner,runner_sha256:hash(script),package_config:join(rootPath,".dart_tool","package_config.json"),
      package_sha256:"0".repeat(64),...extra};
    await writeFile(config,JSON.stringify(policy),{mode:0o600}); privateFixtureAcl(config);
    return policy;
  };
  return {dir,data,root:rootPath,id,head,tree,runner,config,receipt,install,
    close:async()=>{if(old===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=old;await rm(dir,{recursive:true,force:true});}};
}

test("unconfigured and other-project commits stay on existing path",async()=>{
  const f=await fixture();try{
    assert.equal(await governancePolicy(f.id,f.root),null);
    await f.install(f.receipt);
    assert.equal(await governancePolicy("p_"+"f".repeat(32),f.root),null);
  }finally{await f.close();}
});

test("commit enforcement rejects wrong receipt, regression, runtime error and changed runner",async()=>{
  const f=await fixture();try{
    const cases=[
      [{...f.receipt,tree:"0".repeat(40)},0,"GIT_GOVERNANCE_RESPONSE_INVALID"],
      [{...f.receipt,status:"FAIL"},1,"GIT_GOVERNANCE_ARCHITECTURE_REGRESSION"],
      [{status:"BLOCKED"},2,"GIT_GOVERNANCE_EXECUTION_BLOCKED"],
    ] as const;
    for(const [receipt,code,error] of cases){
      await f.install(receipt,code);
      const p=await previewGitCommit(f.id,"fix: 測試阻擋提交");
      await assert.rejects(applyGitCommit(p.proposal_id),new RegExp(error));
      assert.equal(git(f.root,"rev-parse","HEAD"),f.head);
      assert.equal(git(f.root,"write-tree"),f.tree);
    }
    await f.install(f.receipt);
    await writeFile(f.runner,"modified");
    await assert.rejects(verifyCommitGovernance(f.id,f.root,f.head,f.tree),/GIT_GOVERNANCE_RUNNER_CHANGED/);
  }finally{await f.close();}
});

test("exact tree receipt permits commit and preserves unstaged file",async()=>{
  const f=await fixture();try{
    await f.install(f.receipt);
    await writeFile(join(f.root,"a.txt"),"unstaged\n");
    const proposal=await previewGitCommit(f.id,"fix: 驗證暫存內容");
    const result=await applyGitCommit(proposal.proposal_id);
    assert.equal(result.governance?.tree,f.tree);
    assert.equal(result.governance?.status,"PASS");
    assert.equal(git(f.root,"rev-parse","HEAD^{tree}"),f.tree);
    assert.equal(git(f.root,"show","HEAD:a.txt"),"staged");
    assert.equal(await readFile(join(f.root,"a.txt"),"utf8"),"unstaged\n");
  }finally{await f.close();}
});

test("graph smoke probe rejects missing known callers and accepts bounded known relation",async()=>{
  const f=await fixture();try{
    const callee="lib/features/player/services/player_session_resources.dart";
    const caller="lib/features/player/player_view_model.dart";
    await mkdir(join(f.root,"lib/features/player/services"),{recursive:true});
    await writeFile(join(f.root,callee),"Future<void> savePosition() async {}");
    await writeFile(join(f.root,caller),"suspendForOriginalContext(){_resources.savePosition();} _runAudioCommand(){_resources.savePosition();}");
    const cli=join(f.data,"graph.cjs");
    const script=(bad:boolean)=>"const a=process.argv.slice(2);const root="+JSON.stringify(f.root)+";const head="+JSON.stringify(f.head)+";const callee="+JSON.stringify(callee)+";const caller="+JSON.stringify(caller)+";let j;if(a[0]==='status')j={repository:root,status:'up-to-date',current:{commit:head},index:{commit:head,runnerIdentityStatus:'current'}};else if(a[0]==='context')j={status:'found',symbol:{name:'savePosition',kind:'Method',filePath:callee},incoming:{calls:"+ (bad?"[]":"['_runAudioCommand','suspendForOriginalContext'].map(name=>({name,filePath:caller}))") +"}};else j={target:{name:'savePosition',type:'Method',filePath:callee},risk:'CRITICAL',impactedCount:18};console.log(JSON.stringify(j));";
    for(const bad of [true,false]){
      const code=script(bad); await writeFile(cli,code); privateFixtureAcl(cli);
      await f.install(f.receipt,0,{graph:{node:process.execPath,cli,cli_sha256:hash(code)}});
      const result=await probeGovernanceGraph(f.id,f.root,f.head);
      assert.equal(result?.state,bad?"unconfirmed":"canary_pass");
    }
  }finally{await f.close();}
});


test("Windows policy rejects ACL readable by Everyone", {skip:process.platform !== "win32"}, async()=>{
  const f=await fixture();try{
    await f.install(f.receipt);
    const icacls=join(process.env.SystemRoot!,"System32","icacls.exe");
    assert.ok(await governancePolicy(f.id,f.root));
    execFileSync(icacls,[f.config,"/grant","*S-1-1-0:(R)"],{stdio:"ignore"});
    await assert.rejects(governancePolicy(f.id,f.root),(error:unknown)=>{
      assert.ok(error instanceof Error);
      assert.equal(error.message,"GIT_GOVERNANCE_POLICY_INVALID");
      assert.deepEqual(error.cause,{reason:"ACL_CHECK_DENIED"});
      return true;
    });
    execFileSync(icacls,[f.config,"/remove:g","*S-1-1-0"],{stdio:"ignore"});
    assert.ok(await governancePolicy(f.id,f.root));
  }finally{await f.close();}
});
