import assert from "node:assert/strict";
import { test } from "node:test";
import {approvedSystemCredentialHelpers,classifyGitFailure,gitErrorSource,gitRecoveryMessage} from "./authentication.js";
test("system helper allowlist restores native Windows and Mac credentials without enabling arbitrary config",()=>{
  assert.deepEqual(approvedSystemCredentialHelpers("manager\r\n","win32"),["manager"]);
  assert.deepEqual(approvedSystemCredentialHelpers("osxkeychain\n","darwin"),["osxkeychain"]);
  assert.deepEqual(approvedSystemCredentialHelpers("manager\n\nwincred\n","win32"),["wincred"]);
  for(const raw of ["! arbitrary shell","manager --arg","C:/custom/manager.exe","manager\n! untrusted\n","osxkeychain\n"]){
    assert.deepEqual(approvedSystemCredentialHelpers(raw,"win32"),[]);
  }
  assert.deepEqual(approvedSystemCredentialHelpers("manager\n","linux"),[]);
});
test("native errors are categorized without returning remote text or credential content",()=>{
  const cases=[["fatal: could not read Username for 'https://example.test': terminal prompts disabled","GIT_AUTHENTICATION_REQUIRED"],["Authentication failed","GIT_AUTHENTICATION_REQUIRED"],["[rejected] (non-fast-forward)","GIT_NON_FAST_FORWARD"],["GH013: repository rule violations","GIT_REMOTE_POLICY_REJECTED"],["HTTP 403","GIT_REMOTE_ACCESS_DENIED"],["Could not resolve host","GIT_NETWORK_FAILED"]];
  for(const [msg,code] of cases){assert.equal(classifyGitFailure(msg!,""),code);assert.ok(gitRecoveryMessage(code!));}
  for(const destination of ["C:/fixture/PUSH-DISABLED","/tmp/fixture/PUSH-DISABLED"]){
    const detail="fatal: "+destination+" does not exist\nfatal: Could not read from remote repository.";
    assert.equal(classifyGitFailure(detail,""),"GIT_REMOTE_PUSH_DISABLED");
  }
  assert.equal(classifyGitFailure("fatal: remote does not appear to be a git repository",""),"GIT_REMOTE_DESTINATION_UNAVAILABLE");
  assert.equal(classifyGitFailure("Permission denied (publickey)\nfatal: Could not read from remote repository.",""),"GIT_AUTHENTICATION_REQUIRED");
  for(const code of ["GIT_REMOTE_PUSH_DISABLED","GIT_REMOTE_DESTINATION_UNAVAILABLE"])assert.ok(gitRecoveryMessage(code));
  assert.equal(classifyGitFailure("unknown confidential response",""),"GIT_WRITE_FAILED_REVIEW_STATE");
  assert.equal(classifyGitFailure("","","ETIMEDOUT"),"GIT_NETWORK_TIMEOUT");
});
test("gitErrorSource maps Git error codes to canonical attribution categories without guessing",()=>{
  assert.equal(gitErrorSource("TRUST_GLOBAL_FULL_TRUST_REQUIRED"),"codepilot_policy");
  assert.equal(gitErrorSource("GIT_COMMIT_MESSAGE_POLICY_INVALID"),"codepilot_policy");
  assert.equal(gitErrorSource("GIT_NOT_AVAILABLE"),"local_os");
  assert.equal(gitErrorSource("GIT_DIFF_TOO_LARGE"),"local_os");
  assert.equal(gitErrorSource("NOT_A_GIT_REPOSITORY"),"git");
  assert.equal(gitErrorSource("GIT_COMMAND_FAILED"),"git");
  assert.equal(gitErrorSource("GIT_AUTHENTICATION_REQUIRED"),"remote_service");
  assert.equal(gitErrorSource("GIT_REMOTE_POLICY_REJECTED"),"remote_service");
  assert.equal(gitErrorSource("GIT_NETWORK_TIMEOUT"),"network");
  assert.equal(gitErrorSource("GIT_WRITE_FAILED_REVIEW_STATE"),"unknown");
  assert.equal(gitErrorSource("GIT_OPERATION_FAILED"),"unknown");
  assert.equal(gitErrorSource("GIT_WORKER_OUTPUT_INVALID"),"unknown");
});
