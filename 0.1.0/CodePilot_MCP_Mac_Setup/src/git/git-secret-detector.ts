import {hasKnownSecretFormat,inspectSecretText,type SecretRule} from './credential-detector.js';

export function inspectSecretDiff(text:string,sourcePath=''){
 const rawSignature=hasKnownSecretFormat(text);
 const oldRules=new Set<SecretRule>(),newRules=new Set<SecretRule>(),otherRules=new Set<SecretRule>();
 const remember=(rules:Set<SecretRule>,content:string,path:string)=>{const rule=inspectSecretText(content,path).rule;if(rule)rules.add(rule);};
 const result=()=>({blocked:rawSignature||oldRules.size>0||newRules.size>0||otherRules.size>0,raw_signature:rawSignature,old_rules:[...oldRules],new_rules:[...newRules],other_rules:[...otherRules]});
 if(!/^(?:diff --git |Index: |--- .+\n\+\+\+ )/m.test(text)){remember(otherRules,text,sourcePath);return result();}
 let path=sourcePath,oldPath=sourcePath,oldLines:string[]=[],newLines:string[]=[],inHunk=false;
 const flush=()=>{
  remember(oldRules,oldLines.join('\n'),oldPath);remember(newRules,newLines.join('\n'),path);
  oldLines=[];newLines=[];
 };
 const readPath=(line:string)=>line.slice(4).split('\t')[0]!.replace(/^["']|["']$/g,'').replace(/^[ab]\//,'');
 for(const line of text.split('\n')){
  if(line.startsWith('diff --git ')||line.startsWith('Index: ')){
   flush();inHunk=false;path=sourcePath;oldPath=sourcePath;
   if(line.startsWith('Index: '))path=oldPath=line.slice(7);
  }else if(line.startsWith('@@ ')){flush();inHunk=true;}
  else if(!inHunk&&line.startsWith('--- ')){oldPath=readPath(line);}
  else if(!inHunk&&line.startsWith('+++ ')){path=readPath(line);if(path==='/dev/null')path=oldPath;if(oldPath==='/dev/null')oldPath=path;}
  else if(inHunk){if(line[0]===' '||line[0]==='-')oldLines.push(line.slice(1));if(line[0]===' '||line[0]==='+')newLines.push(line.slice(1));if(line&&![' ','+','-','\\'].includes(line[0]!))remember(otherRules,line,sourcePath);}
  else remember(otherRules,line,sourcePath);
 }
 flush();return result();
}
/** Existing review policy remains fail-closed on either side of a diff. */
export function hasSecretDiff(text:string,sourcePath=''):boolean{return inspectSecretDiff(text,sourcePath).blocked;}

