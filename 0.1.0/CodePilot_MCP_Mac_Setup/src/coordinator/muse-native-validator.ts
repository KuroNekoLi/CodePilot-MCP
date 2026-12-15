import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const exec=promisify(execFile);
export type NativeValidatorConfig={python:string;wrapper:string;bundle:string;manifestSha256:string;dart:string};
export type NativeValidationInput={subtitlePath:string;learningPath:string;subtitleSha256:string;learningSha256:string};
export async function runCoordinatorNativeValidation(config:NativeValidatorConfig,input:NativeValidationInput){
  if(![config.python,config.wrapper,config.bundle,config.dart].every(isAbsolute)||!/^[a-f0-9]{64}$/.test(config.manifestSha256))throw Error("COORDINATOR_NATIVE_CONFIG_INVALID");
  const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
  if(hash(await readFile(input.subtitlePath))!==input.subtitleSha256||hash(await readFile(input.learningPath))!==input.learningSha256)throw Error("COORDINATOR_NATIVE_INPUT_HASH_MISMATCH");
  let output:string;
  try{
    const result=await exec(config.python,[config.wrapper,"--bundle",config.bundle,"--expected-manifest-sha256",config.manifestSha256,"--srt",input.subtitlePath,"--learning",input.learningPath,"--dart",config.dart],{timeout:130000,maxBuffer:512*1024,env:{PATH:process.platform==="win32"?"":"/usr/bin:/bin",HOME:config.bundle,LANG:"C.UTF-8",PYTHONUTF8:"1",...(process.platform==="win32"&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}});
    output=result.stdout;
  }catch{throw Error("COORDINATOR_NATIVE_EXECUTION_FAILED");}
  const evidence=JSON.parse(output);
  if(evidence.status!=="PASSED"||evidence.engine!=="ELP Dart VM"||evidence.native_manifest_sha256!==config.manifestSha256||evidence.subtitle_sha256!==input.subtitleSha256||evidence.learning_content_sha256!==input.learningSha256||!/^[a-f0-9]{40}$/.test(evidence.elp_revision))throw Error("COORDINATOR_NATIVE_EVIDENCE_INVALID");
  if(hash(await readFile(input.subtitlePath))!==input.subtitleSha256||hash(await readFile(input.learningPath))!==input.learningSha256)throw Error("COORDINATOR_NATIVE_INPUT_CHANGED");
  return {status:"PASSED",engine:"ELP Dart VM",native_manifest_sha256:config.manifestSha256,elp_revision:String(evidence.elp_revision),subtitle_sha256:input.subtitleSha256,learning_content_sha256:input.learningSha256};
}
