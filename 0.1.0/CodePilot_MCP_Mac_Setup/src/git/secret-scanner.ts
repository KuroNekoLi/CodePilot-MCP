import {extname} from 'node:path';

// High-confidence formats are never exempted, even in test data or source snippets.
const strong = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:PMAK-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}|xox[baprs]-[A-Za-z0-9-]{16,}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/i;
const key = '(?:proxy-authorization|authorization|set-cookie|cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret|secret)';
const assignment = new RegExp(key + '["\\x27]?\\s*[:=]\\s*', 'gi');
const header = new RegExp('(?:["\\x27]?(?:key|name)["\\x27]?\\s*:\\s*["\\x27]'+key+'["\\x27]\\s*,\\s*["\\x27]?value["\\x27]?\\s*:|\\b(?:put|set|add|upsertHeader)\\s*\\(\\s*["\\x27]'+key+'["\\x27]\\s*,)\\s*','gi');
const scheme = /\b(?:Basic|Bearer)[ \t]+([A-Za-z0-9._~+/-]{20,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
const emptyBuffer = /^[ \t]*\$[A-Za-z_]\w*[ \t]*=[ \t]*New-Object[ \t]+(?:System\.)?Text\.StringBuilder[ \t]+[0-9]{1,5}[ \t]*;?[ \t]*\r?$/gim;
const codeExtensions = new Set(['.ts','.tsx','.js','.jsx','.mjs','.cjs','.java','.kt','.kts','.cs']);
// Exact reviewed non-credential fixtures only. A file name or a "test" prefix is not a bypass.
// Strong signatures still win. New negative tests should construct values at runtime.
const fixtures = new Set(['do-not-store','one-value','another-value','hidden-test-value','opaque-test-fixture','private-test-fixture','private-yaml-fixture','Basic Zml4dHVyZQ==','Basic b3RoZXI=']);
const testPath = (path:string) => /(?:^|\/)(?:[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?)|[^/]+Test\.(?:java|kt))$/i.test(path);
const placeholder = /^(?:(?:Basic|Bearer)[ \t]+)?(?:\{\{(?:[\w.-]+|\$vault:[\w.-]+)\}\}|\$\{[A-Za-z_][\w.:-]*\}|\$env:[A-Za-z_]\w*|\$[A-Za-z_]\w*|\[REDACTED(?:_[A-Z_]+)?\]|<redacted>|<your[-_ ][a-z_-]+>|YOUR_[A-Z_]+|REPLACE_ME)$/i;
const ident = '[$A-Za-z_][\\w$]*';
// Only a complete reference/call chain with identifier arguments, not arbitrary expressions or literals.
const arg = ident+'(?:\\.'+ident+')*';
const member = '(?:\\?\\.|\\.)'+ident;
const call = '(?:\\?\\.)?\\(\\s*(?:'+arg+'(?:\\s*,\\s*'+arg+')*)?\\s*\\)';
const reference = new RegExp('^(?:await\\s+)?'+ident+'(?:'+member+'|'+call+')+\\s*(?=$|[;,)}\\]"\\x27])');
const compactSource = /(?:\b(?:String|CharSequence)(?:accessToken|refreshToken|authorization|password)\s*=|\?(?:authorization|accessToken|refreshToken)\s*:)\s*$/i;
const propertyContext = /[,{]\s*["']?[\w-]*(?:authorization|accessToken|refreshToken|password|apiKey|secret)["']?\s*:\s*$/i;
const declaration = new RegExp('(?:\\b(?:const|let|var|String|CharSequence)\\s+|\\b(?:public|private|protected)\\s+(?:static\\s+)?(?:final\\s+)?String\\s+)'+ident+'\\s*=\\s*$');
const typeDeclaration = /^(?:string|number|boolean|unknown|never|String)\s*(?=[,):;])/;
const placeholderChoice = new RegExp('^'+ident+'\\s*\\?\\s*["\\x27]\\{\\{["\\x27]\\s*\\+\\s*'+ident+'\\s*\\+\\s*["\\x27]\\}\\}["\\x27]\\s*:\\s*["\\x27]\\{\\{[\\w.-]+\\}\\}["\\x27]\\s*(?=[,;}])');
const bareRef = new RegExp('^'+ident+'\\s*(?=$|[;,)}\\]])');
function literalAt(text:string,at:number){
 const first=text[at];
 if(first==='"'||first==="'"||first===String.fromCharCode(96)){
  let value='';
  for(let i=at+1;i<text.length;i++){
   const ch=text[i]!;
   if(ch===first)return {value,quoted:true,end:i+1};
   if(ch==='\\'&&i+1<text.length){value+=text[++i]!;continue;}
   if(ch==='\n'&&first!==String.fromCharCode(96))return {value,quoted:true,end:i};
   value+=ch;
  }
  return {value,quoted:true,end:text.length};
 }
 const line=text.slice(at).split(/\r?\n/,1)[0]??'';
 const raw=line.match(/^(?:\{\{[\w.:-]+\}\}|\$\{[A-Za-z_][\w.:-]*\}|\[REDACTED(?:_[A-Z_]+)?\])(?=$|[\s,;\]}])|^(?:Basic|Bearer)[ \t]+[A-Za-z0-9._~+/=-]+|^[^\s,;}\]]+/i)?.[0]??'';
 return {value:raw,quoted:false,end:at+raw.length};
}
function normalizeEmbedded(text:string){
 // Inspect JSON/JS-escaped source snippets too; do not drop literals or entire comments.
 return text.replace(/\\(?:["'\x60]|[nrt])/g,m=>m==='\\n'?'\n':m==='\\r'?'\r':m==='\\t'?'\t':m.slice(1));
}
// Flutter uses test/**/name_test.dart rather than name.test.ts.
// Only these exact public dummy values are reviewed for Dart fixtures.
const dartTestPath = (path:string) => /(?:^|\/)test\/(?:[^/]+\/)*[^/]+_test\.dart$/i.test(path.replaceAll('\\','/'));
const dartFixtures = new Set(['test-key','demo-key','fake-token']);
function safeFixture(value:string,path:string){
 return (testPath(path)&&fixtures.has(value)) ||
   (dartTestPath(path)&&dartFixtures.has(value));
}
function staticLiteral(text:string,at:number){
 const first=literalAt(text,at);
 if(!first.quoted)return first;
 let value=first.value,end=first.end;
 // Literal concatenation is still a literal, unlike a runtime variable reference.
 while(end<text.length){
  const next=text.slice(end).match(/^\s*\+\s*(?=["'\x60])/);
  if(!next)break;
  const part=literalAt(text,end+next[0].length);
  if(!part.quoted||part.end<=end)break;
  value+=part.value;end=part.end;
 }
 return {value,quoted:true,end};
}
function rawEscapedLiteral(raw:string,path:string){
 for(const pattern of [assignment,header]){
  for(const match of raw.matchAll(pattern)){
   const at=match.index!+match[0].length;
   const literal=staticLiteral(raw,at);
   if(literal.quoted&&literal.value.length>=8&&raw.slice(at,literal.end).includes('\\')&&!placeholder.test(literal.value)&&!safeFixture(literal.value,path))return true;
  }
 }
 return false;
}
function scanContent(raw:string,path:string){
 if(strong.test(raw)||rawEscapedLiteral(raw,path))return true;
 const text=normalizeEmbedded(raw).replace(emptyBuffer,'');
 if(strong.test(text))return true;
 for(const m of text.matchAll(scheme)){
  if(!safeFixture(m[0],path))return true;
 }
 const code=codeExtensions.has(extname(path).toLowerCase());
 for(const pattern of [assignment,header]){
  for(const m of text.matchAll(pattern)){
   const at=m.index!+m[0].length;
   const rest=text.slice(at);
   const {value,quoted}=staticLiteral(text,at);
   if(!value||placeholder.test(value)||safeFixture(value,path))continue;
   // A mapping key on the next indented line is not the scalar value of its parent.
   const matched=m[0];
   if(!quoted&&/:[ \t]*\r?\n[ \t]+$/.test(matched)&&/^[\w.-]+\s*:(?:[ \t]|$)/.test(rest))continue;
   if(quoted){
    // Firebase Emulator's documented owner credential is a public emulator-only
    // sentinel. Recognize only an exact literal HTTP header at its owning test.
    // Strong signatures, appended values and all other assignments still scan.
    if(pattern===assignment&&value==='Bearer owner'&&
       /(?:^|\/)src\/coordinator\/firebase-emulator\.test\.ts$/.test(path.replaceAll('\\','/'))&&
       /(?:^|[,{])\s*authorization\s*:\s*$/i.test(text.slice(text.lastIndexOf('\n',m.index!)+1,at))&&
       /^["']Bearer owner["']\s*(?=[,}])/.test(rest))continue;
    // A Dart interpolated Firebase authorization header is a runtime reference.
    // Match the reviewed source location and complete expression, not escaped
    // dollar signs, concatenation, arbitrary literals or other header schemes.
    if(pattern===assignment&&value==='Firebase $'+'token'&&
       /(?:^|\/)lib\/features\/sync\/data\/firebase_storage_objects\.dart$/.test(path.replaceAll('\\','/'))&&
       /^\s*headers:\s*\{['"]Authorization['"]:\s*$/.test(text.slice(text.lastIndexOf('\n',m.index!)+1,at))&&
       /^'Firebase \$token'\},[ \t]*(?:\r?\n|$)/.test(rest))continue;
    if(code&&text[at]===String.fromCharCode(96)&&/^\{\{\$\{[A-Za-z_][\w$]*\}\}\}$/.test(value))continue;
    // This exact BFF provenance label describes where a value comes from, not its value.
    if(code&&value==='CTBCInterceptor → sessionStorage → CustomPropertyService runtime JSON'&&/caller_header_evidence\s*:\s*\{\s*authorization\s*:\s*$/.test(text.slice(Math.max(0,m.index!-100),at)))continue;
    // This exact exported value is a public workflow capability, not a bearer credential.
    // Other values, paths, and additional assignments remain subject to normal scanning.
    if(code&&value==='bbc.pipeline'&&/(?:^|\/)src\/coordinator\/store\.ts$/.test(path.replaceAll('\\','/'))){
      const start=text.lastIndexOf('\n',m.index!)+1;
      const end=text.indexOf('\n',literalAt(text,at).end);
      const line=text.slice(start,end<0?text.length:end).trim();
      if(/^export const BBC_WORKFLOW_AUTHORIZATION = ["']bbc\.pipeline["'];$/.test(line))continue;
    }
    // Even source snippets and test files can contain hardcoded credentials.
    if(value.length>=8)return true;
    continue;
   }
   // Dart named arguments and a boolean availability check contain runtime
   // references, not credential literals. Do not grant Dart files a blanket
   // exemption, and continue scanning all other assignments on the line.
   if(extname(path).toLowerCase()==='.dart'){
    const prefix=text.slice(text.lastIndexOf('\n',m.index!)+1,at);
    if(pattern===assignment&&/^\s*password\s*:\s*$/.test(prefix)&&reference.test(rest))continue;
    if(pattern===assignment&&/^\s*final\s+canUseUsernamePassword\s*=\s*$/.test(prefix)&&/^endpoint\s*!=\s*null\s*;/.test(rest))continue;
   }
   if(code){
    const lineStart=text.lastIndexOf('\n',m.index!)+1;
    const prefix=text.slice(lineStart,at);
    // Complete call/member grammar excludes literals and operators; nested assignments remain scanned.
    if(reference.test(rest)&&(pattern===header||declaration.test(prefix)||compactSource.test(prefix)||propertyContext.test(prefix)))continue;
    // Firebase Rules emulator returns a test context, not a password. Recognize
    // only the reviewed UID fixtures and exact API call in the owning test.
    // The claims object and all other assignments remain independently scanned.
    if(/(?:^|\/)test\/firebase\/rules\.test\.cjs$/.test(path.replaceAll('\\','/')) &&
       /^\s*const ordinaryPassword\s*=\s*$/.test(prefix) &&
       /^environment\.authenticatedContext\(['"](?:ordinary-password|ordinary-storage-user)['"],\s*\{[ \t]*\r?\n/.test(rest))continue;
    if(typeDeclaration.test(rest)&&/\b(?:function|constructor)\b[^\n]*\([^\n]*$/.test(prefix))continue;
    if(pattern===header&&(bareRef.test(rest)||placeholderChoice.test(rest)))continue;
    if((declaration.test(prefix)||propertyContext.test(prefix))&&bareRef.test(rest))continue;
   }
   if(value.length>=8)return true;
  }
 }
 return false;
}

/** Scan exact source or every old/new hunk, including removed text exposed by review. */
export function hasSecretText(text:string,sourcePath=''):boolean{return scanContent(text,sourcePath);}
export function hasSecretDiff(text:string,sourcePath=''):boolean{
 if(strong.test(text))return true;
 if(!/^(?:diff --git |Index: |--- .+\n\+\+\+ )/m.test(text))return scanContent(text,sourcePath);
 let path=sourcePath,oldPath=sourcePath,oldLines:string[]=[],newLines:string[]=[],inHunk=false;
 const flush=()=>{
  const found=scanContent(oldLines.join('\n'),oldPath)||scanContent(newLines.join('\n'),path);
  oldLines=[];newLines=[];return found;
 };
 const readPath=(line:string)=>line.slice(4).split('\t')[0]!.replace(/^["']|["']$/g,'').replace(/^[ab]\//,'');
 for(const line of text.split('\n')){
  if(line.startsWith('diff --git ')||line.startsWith('Index: ')){
   if(flush())return true;inHunk=false;path=sourcePath;oldPath=sourcePath;
   if(line.startsWith('Index: '))path=oldPath=line.slice(7);
  }else if(line.startsWith('@@ ')){if(flush())return true;inHunk=true;}
  else if(!inHunk&&line.startsWith('--- ')){oldPath=readPath(line);}
  else if(!inHunk&&line.startsWith('+++ ')){path=readPath(line);if(path==='/dev/null')path=oldPath;if(oldPath==='/dev/null')oldPath=path;}
  else if(inHunk){if(line[0]===' '||line[0]==='-')oldLines.push(line.slice(1));if(line[0]===' '||line[0]==='+')newLines.push(line.slice(1));if(line&&![' ','+','-','\\'].includes(line[0]!)&&scanContent(line,sourcePath))return true;}
  else if(scanContent(line,sourcePath))return true;
 }
 return flush();
}
