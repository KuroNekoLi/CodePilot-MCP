import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { checkCodexLiveAuthorization, enforceCodexHeadroom, verifyCodexUsage,
  type CodexQualificationApproval, type CodexQualificationTransport } from "./codex-staging-provider.js";
import { CODEX_WINDOWS_EXECUTABLE_SHA, codexProfileFingerprint } from "./codex-owner-binding.js";
import { launchCodexExec } from "./codex-exec.js";
import { p41Scope } from "./staging-scope.js";

interface Options {
  readonly instanceId:string;readonly executable:string;readonly executableSha256:string;readonly home:string;
  readonly execution?:CodexQualificationApproval;
}

async function assertUnconfigured(home:string) {
  try {await lstat(join(home,"config.toml"));} catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT")return;
    throw error;
  }
  throw Error("BBC_CODEX_TRANSPORT_PROFILE_INVALID");
}

/** Bind both official interfaces to the same CLI image and dedicated credential store. */
export async function openCodexAccountStdio(input:Options) {
  const options=structuredClone(input);
  const grant=options.execution;
  p41Scope(options.instanceId);
  async function checkProfile() {
    if(!isAbsolute(options.executable)||!isAbsolute(options.home)||basename(options.home)!=="codex-home"||
      basename(dirname(options.home))!==options.instanceId||await realpath(options.home)!==resolve(options.home)||
      createHash("sha256").update(await readFile(options.executable)).digest("hex")!==options.executableSha256)
      throw Error("BBC_CODEX_TRANSPORT_PROFILE_INVALID");
    await assertUnconfigured(options.home);
  }
  await checkProfile();
  const profileSha256=options.executableSha256===CODEX_WINDOWS_EXECUTABLE_SHA
    ? codexProfileFingerprint(options.instanceId,options.executableSha256,options.home) : undefined;
  if(grant&&(!profileSha256||grant.instanceId!==options.instanceId||grant.ownerBinding?.profileSha256!==profileSha256))
    throw Error("BBC_CODEX_TRANSPORT_PROFILE_INVALID");
  const env:NodeJS.ProcessEnv={CODEX_HOME:options.home,HOME:options.home,USERPROFILE:options.home,
    TEMP:join(options.home,"tmp"),TMP:join(options.home,"tmp")};
  for(const key of ["SystemRoot","WINDIR","ComSpec"] as const) if(process.env[key])env[key]=process.env[key];
  const transport:CodexQualificationTransport={
    kind:grant?"official-cli":"official-account-only",
    async readUsage(){
      await checkProfile();
      return new Promise((done,fail)=>{
        const child=spawn(options.executable,["app-server","--listen","stdio://","-c",'forced_login_method="chatgpt"',
          "-c",'model_provider="openai"',"-c",'cli_auth_credentials_store="file"'],
          {cwd:options.home,env,windowsHide:true,shell:false,stdio:["pipe","pipe","ignore"]});
        let buffer="",current=0,account:unknown,limits:unknown,finished=false,total=0;
        let result:Parameters<typeof done>[0]|undefined, failure:Error|undefined;
        let closeDeadline:ReturnType<typeof setTimeout>|undefined;
        let closed=false;
        const timer=setTimeout(()=>end(Error("BBC_CODEX_TIMEOUT")),10_000);
        function end(error?:Error,value?:Parameters<typeof done>[0]) {
          if(finished)return;
          finished=true;
          clearTimeout(timer);
          child.stdin.destroy();
          result=value;
          failure=error;
          if(closed){settle();return;}
          child.kill();
          closeDeadline=setTimeout(()=>fail(Error("BBC_CODEX_TRANSPORT_FAILED")),5000);
        }
        function settle(){
          clearTimeout(closeDeadline);
          if(failure)fail(failure);else done(result!);
        }
        function send(method:string,params?:object,id?:number) {
          child.stdin.write(JSON.stringify({method,...(params?{params}:{}),...(id?{id}:{})})+"\n");
        }
        child.on("error",()=>end(Error("BBC_CODEX_TRANSPORT_FAILED")));
        child.stdin.on("error",()=>end(Error("BBC_CODEX_TRANSPORT_FAILED")));
        child.once("close",()=>{
          closed=true;
          if(finished)settle();else end(Error("BBC_CODEX_TRANSPORT_FAILED"));
        });
        child.stdout.setEncoding("utf8").on("data",(text:string)=>{
          total+=Buffer.byteLength(text);
          if(total>256*1024)return end(Error("BBC_CODEX_TRANSPORT_FAILED"));
          buffer+=text;
          for(let next=buffer.indexOf("\n");next>=0&&!finished;next=buffer.indexOf("\n")) {
            const line=buffer.slice(0,next).trim();
            buffer=buffer.slice(next+1);
            if(!line)continue;
            try {
              const msg=JSON.parse(line);
              if(msg.id===undefined) {
                // Startup may announce the existing login before the first account response.
                if(msg.method==="account/updated"&&current>2)end(Error("BBC_CODEX_ACCOUNT_MISMATCH"));
                continue;
              }
              if(msg.id!==current||!msg.result||msg.error) return end(Error("BBC_CODEX_TRANSPORT_FAILED"));
              switch(current++) {
                case 1:
                  send("initialized");
                  send("account/read",{refreshToken:false},2);
                  break;
                case 2:
                  account=msg.result;
                  send("account/rateLimits/read",undefined,3);
                  break;
                case 3:
                  limits=msg.result;
                  send("account/read",{refreshToken:false},4);
                  break;
                case 4:
                  if(!isDeepStrictEqual(account,msg.result))return end(Error("BBC_CODEX_ACCOUNT_MISMATCH"));
                  end(undefined,{account,limits,observedAtMs:Date.now(),...(profileSha256?{profileSha256}:{})});
                  break;
              }
            } catch {end(Error("BBC_CODEX_TRANSPORT_FAILED"));}
          }
        });
        current=1;
        send("initialize",{clientInfo:{name:"codepilot_p41",version:"0.1.0",title:"CodePilot Staging qualification"}},1);
      });
    },
    async run(input){
      if(!grant)throw Error("BBC_CODEX_INCLUDED_ONLY_UNPROVEN");
      checkCodexLiveAuthorization(grant,Date.now());
      if(input.model!==grant.model||input.tokenTarget!==grant.tokensPerAttempt||input.deadlineMs>grant.validUntilMs||
        !input.beforeDispatch||input.signal.aborted||Date.now()>=input.deadlineMs)
        throw Error("BBC_CODEX_INTENT_REFUSED");
      const workspace=await mkdtemp(join(tmpdir(),"codepilot-codex-job-"));
      try {
        const sample=await transport.readUsage();
        const now=Date.now();
        checkCodexLiveAuthorization(grant,now);
        enforceCodexHeadroom(verifyCodexUsage(sample,grant,now),grant.headroomPercent,input.initial);
        return await launchCodexExec(options.executable,workspace,env,input);
      } finally {await rmdir(workspace);}
    },
  };
  return transport;
}
