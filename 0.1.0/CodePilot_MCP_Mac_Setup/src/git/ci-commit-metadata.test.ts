import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {requestProjectRegistration,approveProjectRegistration} from "../workspace/registry.js";
import {prepareDirectGitCommit,applyDirectGitCommit,previewGitCommit,applyGitCommit} from "./workflow.js";
import {appendCiMetadata,isCodePilotOrigin} from "./ci-commit-metadata.js";
const p="0.1.0/CodePilot_MCP_Mac_Setup/",msg="fix: 修正測試";
test("only known CodePilot origin",()=>{for(const origin of ["https://github.com/KuroNekoLi/CodePilot-MCP.git","git@github.com:KuroNekoLi/CodePilot-MCP.git"])assert.ok(isCodePilotOrigin(origin));for(const origin of ["https://github.com/other/CodePilot-MCP.git","https://example.test/KuroNekoLi/CodePilot-MCP.git",""])assert.equal(isCodePilotOrigin(origin),false)});
test("staged source suggests scoped verification",()=>assert.match(appendCiMetadata(msg,[p+"src/agent-intelligence/routing.ts"]),/CI-Scope: agent-intelligence, mcp-runtime\nCI-Level: targeted$/));
test("unknown paths and empty changes widen",()=>{for(const paths of [[],[p+"package.json"],["unknown"]])assert.match(appendCiMetadata(msg,paths),/CI-Scope: full\nCI-Level: full$/)});
test("preserve explicit metadata, do not replace user intent",()=>{const original=msg+"\n\nCI-Scope: full\nCI-Level: full";assert.equal(appendCiMetadata(original,["README.md"]),original)});
test("combine staged domains",()=>assert.match(appendCiMetadata(msg,[p+"scripts/gitnexus-local.mjs",p+"src/memory/shared/store.ts"]),/CI-Scope: code-intelligence, mcp-runtime, memory, memory-image/));
test("actual direct and preview commit paths record trailers in local fixture",async()=>{
 const dir=await mkdtemp(resolve(tmpdir(),"ci-commit-"));
 const prev=process.env.CODEPILOT_DATA_DIR;
 process.env.CODEPILOT_DATA_DIR=resolve(dir,"data");
 const root=resolve(dir,"repo");
 const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
 try{
  await mkdir(root);git("init","-b","main");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
  git("remote","add","origin","https://github.com/KuroNekoLi/CodePilot-MCP.git");
  await writeFile(resolve(root,"README.md"),"baseline");git("add",".");git("commit","-m","initial");
  const request=await requestProjectRegistration(root);const project=await approveProjectRegistration(request.request_id,"read_write");
  await writeFile(resolve(root,"README.md"),"next");git("add","README.md");
  const direct=await prepareDirectGitCommit(project.project_id,"docs: 更新文件");
  assert.match(direct.message,/CI-Scope: docs\nCI-Level: minimal$/);
  await applyDirectGitCommit(direct);assert.match(git("log","-1","--format=%B"),/CI-Scope: docs\nCI-Level: minimal$/);
  await mkdir(resolve(root,p,"scripts"),{recursive:true});await writeFile(resolve(root,p,"scripts/gitnexus-local.mjs"),"// fixture");git("add",".");
  const preview=await previewGitCommit(project.project_id,"fix: 更新索引");
  assert.match(preview.message,/CI-Scope: code-intelligence, mcp-runtime\nCI-Level: targeted$/);
  await applyGitCommit(preview.proposal_id);assert.match(git("log","-1","--format=%B"),/CI-Scope: code-intelligence, mcp-runtime\nCI-Level: targeted$/);
 }finally{if(prev===undefined)delete process.env.CODEPILOT_DATA_DIR;else process.env.CODEPILOT_DATA_DIR=prev;await rm(dir,{recursive:true,force:true});}
});
