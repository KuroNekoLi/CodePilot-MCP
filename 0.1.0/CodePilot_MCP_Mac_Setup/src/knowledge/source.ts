import ts from 'typescript';
import {createHash} from 'node:crypto';
import {readFile,readdir,realpath} from 'node:fs/promises';
import {posix,resolve,relative,isAbsolute,sep} from 'node:path';
import {getApprovedProject,resolveProjectFilePath} from '../workspace/registry.js';
import {resolveReadonlyClassUrl} from '../api/typescript-class-url.js';
import {defaultBudget,type Budget,type Knowledge,type Section} from './model.js';
import type {SourceSnapshot} from './store.js';

export const ANALYZER_VERSION='ppi-2.3';
export const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
export function semantic(path:string,text:string):string {
  if(!path.endsWith('.ts'))return digest(text);
  const ast=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true);
  return digest(ts.createPrinter({removeComments:true}).printFile(ast));
}
export const nodeId=(value:string)=>'n_'+digest(value).slice(0,32);
export function safeRoute(value:string):{base_variable:string|null;route_template:string|null} {
  const match=value.match(/^(?:\$\{([\w]+)\}|\{\{([\w]+)\}\})?(\/[\w./{}-]*)$/);
  return match?{base_variable:match[1]??match[2]??null,route_template:match[3]!}:{base_variable:null,route_template:null};
}
export class SourceReader {
  readonly started=performance.now(); reads=0; bytes=0;
  readonly texts=new Map<string,string>();
  readonly directories=new Map<string,string[]>();
  readonly previousFiles=new Map<string,Knowledge["files"][number]>();
  readonly knowledge:Knowledge={format:2,files:[],nodes:[],edges:[],discovery:[],uncertainties:[]};
  readonly budget:Budget;
  constructor(readonly projectId:string,budget:Partial<Budget>={},readonly visitedFiles=new Set<string>()) {this.budget={...defaultBudget,...budget};}
  check(){if(this.budget.signal?.aborted)throw new Error('PPI_CANCELLED');if(performance.now()-this.started>this.budget.timeout_ms)throw new Error('PPI_TIMEOUT');}
  uncertain(code:string){if(!this.knowledge.uncertainties.includes(code)&&this.knowledge.uncertainties.length<100)this.knowledge.uncertainties.push(code);}
  async read(path:string,section:Section):Promise<string>{
    this.check();const cached=this.texts.get(path);if(cached!==undefined)return cached;
    if(!this.visitedFiles.has(path)&&this.visitedFiles.size>=this.budget.max_files)throw new Error('PPI_FILE_BUDGET_EXCEEDED');
    const resolved=await resolveProjectFilePath(this.projectId,path);const text=await readFile(resolved.realFile,'utf8');this.check();
    this.visitedFiles.add(path);this.reads++;this.bytes+=Buffer.byteLength(text);this.texts.set(path,text);
    const sha256=digest(text),previous=this.previousFiles.get(path);
    const fingerprint={path,sha256,semantic_sha256:previous?.sha256===sha256?previous.semantic_sha256:semantic(path,text),section};
    const index=this.knowledge.files.findIndex(f=>f.path===path);if(index>=0)this.knowledge.files[index]=fingerprint;else this.knowledge.files.push(fingerprint);return text;
  }
  async optional(path:string,section:Section):Promise<string|null>{try{return await this.read(path,section);}catch(e){if(e instanceof Error&&e.message==='PATH_NOT_FOUND')return null;throw e;}}
  addNode(kind:Knowledge['nodes'][number]['kind'],label:string,section:Section,path?:string):string {
    const id=nodeId(kind+':'+section+':'+(path??'')+':'+label);if(this.knowledge.nodes.some(n=>n.id===id))return id;
    if(this.knowledge.nodes.length>=this.budget.max_nodes)throw new Error('PPI_NODE_BUDGET_EXCEEDED');
    this.knowledge.nodes.push({id,kind,label,section,...(path?{path}:{})});return id;
  }
  edge(from:string,to:string,kind:Knowledge['edges'][number]['kind'],section:Section){
    if(this.knowledge.edges.some(e=>e.from===from&&e.to===to&&e.kind===kind))return;
    if(this.knowledge.edges.length>=this.budget.max_edges)throw new Error('PPI_EDGE_BUDGET_EXCEEDED');this.knowledge.edges.push({from,to,kind,section});
  }
  async directory(path:string):Promise<string[]> {
    this.check();const cached=this.directories.get(path);if(cached)return cached;
    if(this.directories.size>=500)throw new Error('PPI_DIRECTORY_BUDGET_EXCEEDED');
    const project=await getApprovedProject(this.projectId);
    const target=await realpath(resolve(project.canonical_root,path)).catch(()=>null);
    if(!target){this.knowledge.discovery.push({path,sha256:digest('MISSING')});this.directories.set(path,[]);return [];}
    const rel=relative(project.canonical_root,target);if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))throw new Error('PATH_ESCAPE_DENIED');
    const entries=await readdir(target,{withFileTypes:true});
    if(entries.length>20000)throw new Error('PPI_DIRECTORY_BUDGET_EXCEEDED');
    const names=entries.filter(e=>e.isFile()&&!e.isSymbolicLink()).map(e=>e.name).sort();
    this.check();this.directories.set(path,names);this.knowledge.discovery.push({path,sha256:digest(names.join('\0'))});return names;
  }
}

/** Bounded exact-file analysis. Never evaluates repository expressions. */
export async function analyzeSource(reader:SourceReader,sourcePath:string):Promise<SourceSnapshot> {
  const endpoints:SourceSnapshot['endpoints']=[];const visited=new Set<string>();let complete=true;
  const sourceId=reader.addNode('source',sourcePath,'source',sourcePath);
  const walk=async(path:string,depth:number,method?:string,argumentsValues:Array<string|null>=[],className?:string)=>{
    reader.check();if(depth>reader.budget.max_depth){complete=false;reader.uncertain('MAXIMUM_TRAVERSAL_DEPTH');return;}
    const visitKey=path+':'+(className??'*')+':'+(method??'*')+':'+JSON.stringify(argumentsValues);if(visited.has(visitKey))return;visited.add(visitKey);
    const text=await reader.read(path,'source'),sha256=digest(text),ast=ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true);
    const parseDiagnostics=(ast as ts.SourceFile&{parseDiagnostics:readonly ts.Diagnostic[]}).parseDiagnostics;
    if(parseDiagnostics.length){complete=false;reader.uncertain('SOURCE_PARSE_FAILED');return;}
    const imports=new Map<string,string>(),importNames=new Map<string,string>(),constants=new Map<string,ts.Expression>(),types=new Map<string,string>();
    for(const statement of ast.statements){
      if(ts.isImportDeclaration(statement)&&ts.isStringLiteral(statement.moduleSpecifier)){
        const bindings=statement.importClause?.namedBindings;
        if(bindings&&ts.isNamedImports(bindings))for(const item of bindings.elements){imports.set(item.name.text,statement.moduleSpecifier.text);importNames.set(item.name.text,item.propertyName?.text??item.name.text);}
      }
      if(ts.isVariableStatement(statement)&&(statement.declarationList.flags&ts.NodeFlags.Const))for(const d of statement.declarationList.declarations)if(ts.isIdentifier(d.name)&&d.initializer)constants.set(d.name.text,d.initializer);
    }
    const gather=(n:ts.Node)=>{if((ts.isParameter(n)||ts.isPropertyDeclaration(n))&&ts.isIdentifier(n.name)&&n.type)types.set(n.name.text,n.type.getText(ast));ts.forEachChild(n,gather);};gather(ast);
    const value=(exp:ts.Expression|undefined,bindings:Map<string,string|null>,seen=new Set<string>()):string|null=>{
      if(!exp)return null;if(ts.isParenthesizedExpression(exp)||ts.isAsExpression(exp))return value(exp.expression,bindings,seen);
      if(ts.isStringLiteralLike(exp))return exp.text;const field=resolveReadonlyClassUrl(exp,ast);if(field)return field.value;
      if(ts.isIdentifier(exp)){if(bindings.has(exp.text))return bindings.get(exp.text)??null;if(seen.has(exp.text))return null;const v=constants.get(exp.text);if(v)return value(v,bindings,new Set([...seen,exp.text]));}
      if(ts.isBinaryExpression(exp)&&exp.operatorToken.kind===ts.SyntaxKind.PlusToken){const a=value(exp.left,bindings,seen),b=value(exp.right,bindings,seen);if(a!==null&&b!==null)return a+b;}
      return null;
    };
    const resolveImport=async(spec:string):Promise<string|null>=>{
      let base:string;
      if(spec.startsWith('.'))base=posix.normalize(posix.join(posix.dirname(path),spec));
      else {
        let current=posix.dirname(sourcePath),resolved:string|null=null;
        for(let step=0;step<12;step++){
          const configPath=posix.join(current,'tsconfig.json'),configText=await reader.optional(configPath,'source');
          if(configText!==null){
            const parsed=ts.parseConfigFileTextToJson(configPath,configText);
            const options=parsed.config?.compilerOptions;
            if(parsed.error){reader.uncertain('TSCONFIG_PARSE_FAILED');return null;}
            for(const [pattern,targets] of Object.entries(options?.paths??{})){
              const [prefix,suffix]=pattern.split('*');if(!pattern.includes('*')&&spec!==pattern)continue;if(!spec.startsWith(prefix??'')||suffix&&!spec.endsWith(suffix))continue;
              if(!Array.isArray(targets)||targets.length!==1||typeof targets[0]!=='string')continue;
              const middle=spec.slice((prefix??'').length,suffix?-suffix.length:undefined);
              resolved=posix.normalize(posix.join(current,String(options.baseUrl??'.'),targets[0].replace('*',middle)));break;
            }
            break;
          }
          if(current==='.'||current==='')break;current=posix.dirname(current);
        }
        if(resolved===null)return null;base=resolved;
      }
      await reader.directory(posix.dirname(base));
      for(const candidate of [base+'.ts',base+'/index.ts',base])if(await reader.optional(candidate,'source')!==null)return candidate;
      return null;
    };
    const pending:Array<()=>Promise<void>>=[];let methodFound=method===undefined;
    const receiverType=(call:ts.Node,name:string)=>{
      let owner:ts.Node|undefined=call;while(owner&&!ts.isClassDeclaration(owner)&&!ts.isClassExpression(owner))owner=owner.parent;
      if(!owner)return types.get(name);let result:string|undefined;
      for(const member of owner.members){if(ts.isPropertyDeclaration(member)&&ts.isIdentifier(member.name)&&member.name.text===name)result=member.type?.getText(ast);
        if(ts.isConstructorDeclaration(member))for(const p of member.parameters)if(ts.isIdentifier(p.name)&&p.name.text===name)result=p.type?.getText(ast);}
      return result;
    };
    const visit=(n:ts.Node,bindings:Map<string,string|null>,selected:boolean)=>{
      if(className&&(ts.isClassDeclaration(n)||ts.isClassExpression(n))&&n.name?.text!==className)return;
      if(ts.isMethodDeclaration(n)||ts.isPropertyDeclaration(n)&&n.initializer&&ts.isArrowFunction(n.initializer)){
        const name=n.name?.getText(ast);const active=method===undefined||name===method;if(active)methodFound=true;
        const params=ts.isMethodDeclaration(n)?n.parameters:(n.initializer as ts.ArrowFunction).parameters;
        const local=new Map(bindings);params.forEach((p,i)=>{if(ts.isIdentifier(p.name))local.set(p.name.text,argumentsValues[i]??null);});
        ts.forEachChild(n,c=>visit(c,local,active));return;
      }
      if(selected&&ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)){
        const prop=n.expression,receiver=prop.expression.getText(ast).replace(/^this\./,''),type=receiverType(n,receiver),verb=prop.name.text;
        if(type==='HttpClient'&&/^(get|post|put|patch|delete|head|options)$/.test(verb)){
          let url=value(n.arguments[0],bindings);
          // Resolve imported environment constants structurally; values are never persisted.
          if(url===null&&n.arguments[0]&&ts.isBinaryExpression(n.arguments[0])&&n.arguments[0].operatorToken.kind===ts.SyntaxKind.PlusToken){
            const expr=n.arguments[0],left=expr.left;
            if(ts.isPropertyAccessExpression(left)&&ts.isIdentifier(left.expression)&&imports.has(left.expression.text)){
              const variableName=left.expression.text,tail=value(expr.right,bindings),spec=imports.get(variableName)!;
              pending.push(async()=>{const imported=await resolveImport(spec);if(!imported){complete=false;reader.uncertain('ENVIRONMENT_IMPORT_UNRESOLVED');return;}
                const env=ts.createSourceFile(imported,reader.texts.get(imported)!,ts.ScriptTarget.Latest,true);let found=false;
                for(const statement of env.statements)if(ts.isVariableStatement(statement)&&(statement.declarationList.flags&ts.NodeFlags.Const))for(const d of statement.declarationList.declarations){
                  if(ts.isIdentifier(d.name)&&d.name.text===(importNames.get(variableName)??variableName)&&d.initializer&&ts.isObjectLiteralExpression(d.initializer)){
                    const props=d.initializer.properties.filter(p=>ts.isPropertyAssignment(p)&&p.name.getText(env)===left.name.text);
                    found=props.length===1&&ts.isPropertyAssignment(props[0]!)&&ts.isStringLiteralLike(props[0].initializer);
                  }
                }
                if(found&&tail?.startsWith('/'))addEndpoint('${'+left.name.text+'}'+tail,n,verb);else {complete=false;reader.uncertain('ENVIRONMENT_VALUE_UNRESOLVED');}});
              ts.forEachChild(n,c=>visit(c,bindings,selected));return;
            }
          }
          addEndpoint(url,n,verb);
        } else if(type&&imports.has(type)&&type!=='HttpClient'&&!/^(@angular\/|rxjs(?:\/|$))/.test(imports.get(type)!)){
          pending.push(async()=>{const target=await resolveImport(imports.get(type)!);if(!target){complete=false;reader.uncertain('SERVICE_IMPORT_UNRESOLVED');return;}
            reader.edge(sourceId,reader.addNode('symbol',verb,'source',target),'imports','source');
            await walk(target,depth+1,verb,n.arguments.map(a=>value(a,bindings)),importNames.get(type)??type);});
        } else if(method!==undefined&&prop.expression.kind===ts.SyntaxKind.ThisKeyword){
          pending.push(()=>walk(path,depth+1,verb,n.arguments.map(a=>value(a,bindings)),className));
        } else if(type==='HttpClient'&&verb==='request'){complete=false;reader.uncertain('DYNAMIC_HTTP_METHOD_UNRESOLVED');}
      }
      ts.forEachChild(n,c=>visit(c,bindings,selected));
    };
    const addEndpoint=(url:string|null,n:ts.Node,verb:string)=>{
      const route=url===null?{base_variable:null,route_template:null}:safeRoute(url);
      const evidence={path,sha256,line_start:ast.getLineAndCharacterOfPosition(n.getStart(ast)).line+1,line_end:ast.getLineAndCharacterOfPosition(n.end).line+1};
      if(endpoints.length>=100)throw new Error('PPI_ENDPOINT_BUDGET_EXCEEDED');
      endpoints.push({method:verb.toUpperCase() as SourceSnapshot['endpoints'][number]['method'],...route,resolution:route.route_template?'resolved':'dynamic_unresolved',evidence:[evidence]});
      if(!route.route_template)reader.uncertain('DYNAMIC_API_NOT_RESOLVED');
      const id=reader.addNode('api',verb.toUpperCase()+' '+(route.base_variable?'{{'+route.base_variable+'}}':'')+(route.route_template??'<dynamic>'),'source');reader.edge(sourceId,id,'calls','source');
    };
    visit(ast,new Map(),method===undefined);if(!methodFound){complete=false;reader.uncertain('SERVICE_METHOD_UNRESOLVED');reader.addNode('symbol','unresolved:'+method,'source',path);}for(const task of pending){reader.check();await task();}
  };
  try {await walk(sourcePath,0);}catch(e){if(e instanceof Error&&/^PPI_(?:.*BUDGET_EXCEEDED|TIMEOUT|CANCELLED)$/.test(e.message)){complete=false;reader.uncertain(e.message);}else throw e;}
  const dependencies=reader.knowledge.files.filter(f=>f.section==='source').map(f=>({path:f.path,sha256:f.sha256,line_start:1,line_end:reader.texts.get(f.path)!.split(/\r?\n/).length}));
  return {source_path:sourcePath,analyzer_version:ANALYZER_VERSION,dependency_complete:complete,endpoints,dependencies};
}
