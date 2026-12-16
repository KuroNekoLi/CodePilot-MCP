import { spawn } from "node:child_process";
import { count, digest } from "./schedule-policy.js";
import { codexObject as object } from "./codex-owner-binding.js";
import type { CodexResult, CodexRunInput } from "./codex-staging-provider.js";

const OUTPUT_MAX=2*1024*1024;
const INVALID="BBC_CODEX_RESULT_UNKNOWN";

export function codexExecArgs(model:string) {
  if(!/^[A-Za-z0-9_.-]{1,64}$/.test(model)) throw Error("BBC_CODEX_INTENT_REFUSED");
  return ["exec","--json","--ephemeral","--ignore-user-config","--skip-git-repo-check","--sandbox","read-only",
    "--strict-config","--model",model,"-c",'approval_policy="never"',"-c",'forced_login_method="chatgpt"',
    "-c",'model_provider="openai"',"-c",'cli_auth_credentials_store="file"',"-c",'web_search="disabled"',
    "-c","mcp_servers={}", "--disable","hooks","--disable","plugins","--disable","remote_plugin",
    "--disable","shell_tool","--disable","step_model_switching","-"];
}

export function parseCodexExec(stdout:string,requestedModel:string):CodexResult {
  if(Buffer.byteLength(stdout)>OUTPUT_MAX) throw Error(INVALID);
  let threadStarted=false,turnStarted=false,text:string|undefined,result:CodexResult|undefined;
  for(const line of stdout.split(/\r?\n/)) {
    if(!line.trim())continue;
    let event:Record<string,unknown>;
    try {event=object(JSON.parse(line));} catch {throw Error(INVALID);}
    if(result)throw Error(INVALID);
    switch(event.type) {
      case "thread.started":
        if(threadStarted||typeof event.thread_id!=="string"||!event.thread_id)throw Error(INVALID);
        threadStarted=true;
        break;
      case "turn.started":
        if(!threadStarted||turnStarted)throw Error(INVALID);
        turnStarted=true;
        break;
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const item=object(event.item);
        if(!turnStarted||(item.type!=="reasoning"&&item.type!=="agent_message"))throw Error(INVALID);
        if(item.type==="agent_message"&&event.type==="item.completed") {
          if(typeof item.text!=="string"||!item.text.trim()||Buffer.byteLength(item.text)>512*1024)throw Error(INVALID);
          text=item.text;
        }
        break;
      }
      case "turn.completed": {
        const usage=object(event.usage);
        const inputTokens=usage.input_tokens,outputTokens=usage.output_tokens;
        if(!turnStarted||!text||!count(inputTokens)||!count(outputTokens)||!count(inputTokens+outputTokens))
          throw Error(INVALID);
        const cached=usage.cached_input_tokens;
        if(cached!==undefined&&(!count(cached)||cached>inputTokens))throw Error(INVALID);
        result={model:requestedModel,inputTokens,outputTokens,text,...(cached===undefined?{}:{cachedInputTokens:cached})};
        break;
      }
      default: throw Error(INVALID);
    }
  }
  if(!result)throw Error(INVALID);
  return result;
}

export function launchCodexExec(executable:string,cwd:string,env:NodeJS.ProcessEnv,input:CodexRunInput) {
  if(!digest(input.intentId)||Buffer.byteLength(input.prompt)>256*1024||!input.beforeDispatch||
    input.signal.aborted||Date.now()>=input.deadlineMs)throw Error("BBC_CODEX_INTENT_REFUSED");
  const args=codexExecArgs(input.model);
  const permission=input.beforeDispatch();
  return permission?permission.then(start):start();
  function start(){
  if(input.signal.aborted||Date.now()>=input.deadlineMs)throw Error("BBC_CODEX_INTENT_REFUSED");
  return new Promise<CodexResult>((resolve,reject)=>{
    const child=spawn(executable,args,{cwd,env,windowsHide:true,shell:false,stdio:["pipe","pipe","ignore"]});
    const chunks:Buffer[]=[];
    let total=0,done=false;
    const abort=()=>fail("BBC_CODEX_TIMEOUT");
    const timeout=setTimeout(abort,Math.max(1,input.deadlineMs-Date.now()));
    function cleanup(){
      done=true;
      clearTimeout(timeout);
      input.signal.removeEventListener("abort",abort);
    }
    function fail(reason:string){
      if(done)return;
      cleanup();
      child.stdin.destroy();
      child.kill();
      reject(Error(reason));
    }
    input.signal.addEventListener("abort",abort,{once:true});
    child.on("error",()=>fail("BBC_CODEX_TRANSPORT_FAILED"));
    child.stdin.on("error",()=>fail("BBC_CODEX_TRANSPORT_FAILED"));
    child.stdout.on("data",(chunk:Buffer)=>{
      total+=chunk.length;
      if(total>OUTPUT_MAX)fail(INVALID);else chunks.push(chunk);
    });
    child.on("close",(code)=>{
      if(done)return;
      cleanup();
      if(code!==0)return reject(Error(INVALID));
      try{resolve(parseCodexExec(Buffer.concat(chunks).toString("utf8"),input.model));}catch(error){reject(error);}
    });
    child.stdin.end(input.prompt,"utf8");
  });
  }
}
