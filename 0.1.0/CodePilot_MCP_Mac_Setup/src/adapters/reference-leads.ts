import ts from "typescript";
import {constants} from "node:fs";
import {open,realpath,lstat} from "node:fs/promises";
import {runOwnedProcess} from "../trust/process.js";
import {currentTrustSignal} from "../trust/manager.js";
import {getApprovedProject,resolveProjectFilePath} from "../workspace/registry.js";
import {checkEvidencePath,stampOf} from "../memory/evidence/files.js";
import {scrubMemoryText} from "../memory/retrieval/redaction.js";
import {findLocalSyntaxSymbol} from "./local-symbol.js";
const extensions=/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i;
export async function findReferenceLeads(projectId:string,namePath:string,path:string){
 if(!extensions.test(path))return null;
 checkEvidencePath(path);
 const name=namePath.split("/").at(-1)??"";
 if(!/^[A-Za-z_$][\w$]{0,199}$/.test(name))return null;
 const target=await findLocalSyntaxSymbol(projectId,namePath,path);
 if(!target)return null;
 const project=await getApprovedProject(projectId),signal=currentTrustSignal();
 const first=target.result?JSON.parse(target.result)[0]?.relative_path?.split("/"):undefined;
 const moduleRoot=Array.isArray(first)&&first.length>1&&/^[A-Za-z0-9_.-]+$/.test(first[0])?first[0]:null;
 const globs=["ts","tsx","js","jsx","mts","cts","mjs","cjs"].map(ext=>moduleRoot?":(top,glob)"+moduleRoot+"/**/*."+ext:"*."+ext);
 const result=await runOwnedProcess("git",["--no-pager","-C",project.canonical_root,"grep","--no-recurse-submodules","--untracked","--exclude-standard","-l","-z","-F","-e",name,"--",...globs],{cwd:project.canonical_root,timeout:5000,maxBytes:512*1024,...(signal?{signal}:{}),env:{GIT_OPTIONAL_LOCKS:"0",GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1"}});
 if(result.exit_code!==0&&result.exit_code!==1)throw Error("REFERENCE_SEARCH_UNAVAILABLE");
 const files=result.stdout.split("\0").filter(Boolean),rows:Array<{relative_path:string;line:number;column:number;kind:string}>=[];
 const started=performance.now();let skipped=0,read=0,truncated=files.length>100,totalBytes=0;
 for(const file of files.slice(0,100)){
  signal?.throwIfAborted();
  if(performance.now()-started>2500||totalBytes>=24*1024*1024||rows.length>=150){truncated=true;break;}
  if(!extensions.test(file)||scrubMemoryText(file)!==file){skipped++;continue;}
  try{
   checkEvidencePath(file);const f=await resolveProjectFilePath(projectId,file,{maxBytes:2*1024*1024});
   const h=await open(f.realFile,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
   try{
    const before=await h.stat({bigint:true});if(!before.isFile()||before.size>2097152n||before.nlink!==1n){skipped++;continue;}
    const buf=Buffer.alloc(Number(before.size)+1);let n=0;while(n<buf.length){signal?.throwIfAborted();const x=await h.read(buf,n,buf.length-n,null);if(!x.bytesRead)break;n+=x.bytesRead;}
    if(n!==Number(before.size)||stampOf(await h.stat({bigint:true}))!==stampOf(before)||await realpath(f.realFile)!==f.realFile||stampOf(await lstat(f.realFile,{bigint:true}))!==stampOf(before)){skipped++;continue;}
    totalBytes+=n;read++;
    const ast=ts.createSourceFile(file,buf.subarray(0,n).toString("utf8"),ts.ScriptTarget.Latest,true);
    function visit(node:ts.Node){
     if(rows.length>=150){truncated=true;return;}
     if(ts.isIdentifier(node)&&node.text===name){
      const parent=node.parent;
      const declaration=(ts.isMethodDeclaration(parent)||ts.isFunctionDeclaration(parent)||ts.isPropertyDeclaration(parent)||ts.isVariableDeclaration(parent)||ts.isMethodSignature(parent))&&parent.name===node;
      if(!declaration){
       const loc=ast.getLineAndCharacterOfPosition(node.getStart(ast));
       rows.push({relative_path:f.normalized,line:loc.line,column:loc.character,kind:ts.isPropertyAccessExpression(parent)&&parent.name===node?"property_access_candidate":"identifier_candidate"});
      }
     }
     ts.forEachChild(node,visit);
    }visit(ast);
   }finally{await h.close();}
  }catch(e){if(signal?.aborted)throw e;skipped++;}
 }
 const current=await getApprovedProject(projectId);
 if(current.approval_id!==project.approval_id||current.canonical_root!==project.canonical_root)throw Error("REFERENCE_SCOPE_CHANGED");
 return {provider:"native_git_ast_reference_leads",search_scope:moduleRoot??"project",target,results:rows,files_matched:files.length,files_parsed:read,files_skipped:skipped,truncated:truncated||skipped>0,semantic_resolution:false,reference_completeness:"not_assessed",line_base:0,usable_as_current_fact:false,instruction:"Name-based syntax candidates only. Verify receiver type and source before asserting a call edge; dynamic, aliased, ignored or unsupported references may be absent."};
}
