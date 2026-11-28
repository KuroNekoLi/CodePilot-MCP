import ts from "typescript";
import {constants} from "node:fs";
import {open,realpath,stat} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolveProjectFilePath,getApprovedProject} from "../workspace/registry.js";
import {checkEvidencePath,stampOf} from "../memory/evidence/files.js";
import {scrubMemoryText} from "../memory/retrieval/redaction.js";
const LIMIT=2*1024*1024;
export async function findLocalSyntaxSymbol(projectId:string,namePath:string,path:string){
 checkEvidencePath(path);
 if(!/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/i.test(path))return null;
 const target=namePath.split("/");if(target.length>8||target.some(x=>!x||scrubMemoryText(x)!==x))return null;
 const resolved=await resolveProjectFilePath(projectId,path,{maxBytes:LIMIT});
 const h=await open(resolved.realFile,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{
  const before=await h.stat({bigint:true});if(!before.isFile()||before.size>BigInt(LIMIT))return null;
  const buf=Buffer.alloc(Number(before.size)+1);let n=0;while(n<buf.length){const r=await h.read(buf,n,buf.length-n,null);if(!r.bytesRead)break;n+=r.bytesRead;}
  if(n!==Number(before.size))throw Error("SOURCE_SNAPSHOT_CHANGED");
  const ast=ts.createSourceFile(resolved.normalized,buf.subarray(0,n).toString("utf8"),ts.ScriptTarget.Latest,true);
  const found:Array<{name_path:string;kind:string;relative_path:string;body_location:{start_line:number;end_line:number}}>=[];
  const visit=(node:ts.Node,parents:string[])=>{
   if(found.length>20)return;
   let name:string|undefined;
   if(ts.isClassDeclaration(node)||ts.isInterfaceDeclaration(node)||ts.isFunctionDeclaration(node)||ts.isMethodDeclaration(node)||ts.isMethodSignature(node)||ts.isPropertyDeclaration(node)||ts.isVariableDeclaration(node)||ts.isGetAccessorDeclaration(node)||ts.isSetAccessorDeclaration(node)){
    if(node.name&&(ts.isIdentifier(node.name)||ts.isStringLiteral(node.name)))name=node.name.text;
   }
   const next=name?[...parents,name]:parents;
   if(name&&target.every((x,i)=>x===next[next.length-target.length+i])){
    const first=ast.getLineAndCharacterOfPosition(node.getStart(ast)).line,last=ast.getLineAndCharacterOfPosition(Math.max(node.getStart(ast),node.end-1)).line;
    found.push({name_path:next.join("/"),kind:ts.SyntaxKind[node.kind],relative_path:resolved.normalized,body_location:{start_line:first,end_line:last}});
   }
   ts.forEachChild(node,child=>visit(child,next));
  };visit(ast,[]);
  const p=await getApprovedProject(projectId);
  if(p.approval_id!==resolved.project.approval_id||p.canonical_root!==resolved.project.canonical_root||stampOf(await h.stat({bigint:true}))!==stampOf(before)||await realpath(resolved.realFile)!==resolved.realFile||stampOf(await stat(resolved.realFile,{bigint:true}))!==stampOf(before))throw Error("SOURCE_SNAPSHOT_CHANGED");
  if(!found.length)return null;
  return {result:JSON.stringify(found.slice(0,20)),provider:"native_typescript_ast",scope:"single_file",semantic_resolution:false,reference_completeness:"not_assessed",truncated:found.length>20,source_sha256:createHash("sha256").update(buf.subarray(0,n)).digest("hex"),line_base:0};
 }finally{await h.close();}
}
