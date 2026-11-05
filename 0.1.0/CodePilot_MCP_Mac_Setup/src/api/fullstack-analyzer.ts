import {resolveReadonlyClassUrl} from './typescript-class-url.js';
import { createHash } from 'node:crypto';
import { readdir, lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { getApprovedProject, resolveProjectFilePath } from '../workspace/registry.js';
import { JavaDependencyReader, javaClassContext, type DependencySource } from '../adapters/java-dependencies.js';
import { scrub } from '../memory/tasks.js';

export type FlowEvidence = { path: string; line_start: number; line_end: number; sha256: string; origin: 'source' | 'configuration' | 'deployment_sql' | 'decompiled'; dependency?: DependencySource['provenance'] };
export type FlowNode = { id: string; layer: 'angular' | 'route' | 'java' | 'transform' | 'sql'; kind: string; name: string; details: Record<string, unknown>; evidence: FlowEvidence; keys: string[]; refs: string[] };
type File = { path: string; text: string; sha256: string };
type Edge = { from: string; to: string; relation: string; certainty: 'explicit_configuration' | 'static_candidate'; runtime_verified: false };
const SKIP = new Set(['.git', '.gitnexus', '.idea', '.serena', 'node_modules', 'dist', 'target', 'build', 'out', '.gradle', 'logs', 'docs', 'tools', 'Document', 'ForCICD']);
const EXT = new Set(['.ts', '.html', '.java', '.xml', '.json', '.sql']);
const common = new Set(['String', 'Object', 'List', 'Map', 'Integer', 'input', 'output', 'data', 'result', 'response', 'request', 'get', 'set', 'invoke', 'handle', 'post', 'value', 'name', 'id', 'SELECT', 'FROM']);
const clean = (s: string) => scrub(s).replace(/((?:password|secret|api[_-]?key|access[_-]?token|authorization)[\"']?\s*[:=]\s*[\"'])([^\"']*)/ig, '$1[REDACTED]').replace(/\bPMAK-[\w-]+/g, '[REDACTED]').slice(0, 1000);
const line = (s: string, n: number) => s.slice(0, n).split('\n').length;
function attrs(s: string): Record<string, string> { return Object.fromEntries([...s.matchAll(/([\w:.-]+)\s*=\s*["']([^"']*)["']/g)].map(m => [m[1]!, m[2]!])); }
function strings(s: string): string[] { return [...s.matchAll(/"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)'/g)].map(m => (m[1] ?? m[2] ?? '').replace(/''/g, "'")); }
function symbols(s: string): string[] { return [...s.matchAll(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)].map(m => m[0]).filter(x => x.length > 3 && !common.has(x)); }
function maskComments(s: string, sql = false): string {
  // Preserve offsets and quoted literals. Comments cannot create route/call evidence.
  return s.replace(sql ? /'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g : /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    x => x.startsWith('/*') || x.startsWith('//') || (sql && x.startsWith('--')) ? x.replace(/[^\n\r]/g, ' ') : x);
}
function splitSql(s: string): string[] {
  const out: string[] = []; let start = 0, depth = 0, quoted = false;
  for (let i = 0; i < s.length; i++) { const c = s[i]; if (c === "'") { if (quoted && s[i + 1] === "'") i++; else quoted = !quoted; } else if (!quoted) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && depth === 0) { out.push(s.slice(start, i).trim()); start = i + 1; } } }
  out.push(s.slice(start).trim()); return out;
}
function tableNames(sql: string): string[] { return [...new Set([...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+([\w$.]+)/gi)].map(m => m[1]!))]; }
export function javaParameterBindings(body:string):Array<{parameter:string;expression:string}>{
 const bindings:Array<{parameter:string;expression:string}>=[];
 for(const m of body.matchAll(/\bsetParameter\s*\(/g)){
  const start=m.index!+m[0].length;let depth=1,quote='',escaped=false,comma=-1,end=-1;
  for(let i=start;i<body.length;i++){const c=body[i]!;if(quote){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c===quote)quote='';continue;}if(c==='"'||c==="'"){quote=c;continue;}if(c==='(')depth++;if(c===')'&&--depth===0){end=i;break;}if(c===','&&depth===1&&comma<0)comma=i;}
  if(comma>0&&end>comma){const key=body.slice(start,comma).trim();if(/^"[^"\\]+"$/.test(key))bindings.push({parameter:key.slice(1,-1),expression:clean(body.slice(comma+1,end).trim())});}
 }
 return bindings;
}
function bodyEnd(s: string, start: number): number {
  let depth = 0; const masked = s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, x => ' '.repeat(x.length));
  for (let i = start; i < masked.length; i++) { if (masked[i] === '{') depth++; if (masked[i] === '}' && --depth === 0) return i + 1; }
  return s.length;
}

export function extractFlowFacts(file: File): FlowNode[] {
  const nodes: FlowNode[] = []; const offsets = new Map<string, [number, number]>(); const ext = extname(file.path); const text = ext === '.xml' || ext === '.html' ? file.text.replace(/<!--[\s\S]*?-->/g, x => x.replace(/[^\r\n]/g, ' ')) : maskComments(file.text, ext === '.sql');
  const add = (layer: FlowNode['layer'], kind: string, name: string, offset: number, length: number, details: Record<string, unknown>, keys: string[] = [], refs: string[] = []) => {
    const id = createHash('sha256').update(`${file.path}:${offset}:${kind}:${name}`).digest('hex').slice(0,20); offsets.set(id,[offset,offset+length]);
    nodes.push({ id, layer, kind, name: clean(name), details, keys: [...new Set(keys.filter(Boolean))], refs: [...new Set(refs.filter(Boolean))], evidence: { path: file.path, line_start: line(file.text, offset), line_end: line(file.text, offset + length), sha256: file.sha256, origin: ext === '.sql' ? 'deployment_sql' : ['.xml', '.json'].includes(ext) ? 'configuration' : 'source' } });
  };
  if (ext === '.ts') {
    const ast = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);
    const constants = new Map<string, ts.Expression>(); const receivers = new Set<string>();
    const gather = (n: ts.Node): void => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0 && ts.isVariableStatement(n.parent.parent) && ts.isSourceFile(n.parent.parent.parent)) constants.set(n.name.text, n.initializer); if (ts.isParameter(n) && n.type?.getText(ast) === 'HttpClient' && ts.isIdentifier(n.name)) receivers.add(n.name.text); if (ts.isPropertyDeclaration(n) && n.type?.getText(ast) === 'HttpClient' && ts.isIdentifier(n.name)) receivers.add(n.name.text); ts.forEachChild(n, gather); }; gather(ast);
    const literal = (n: ts.Expression | undefined, seen = new Set<string>()): string | null => {
      if (!n) return null; if (ts.isStringLiteralLike(n)) return n.text; const field=resolveReadonlyClassUrl(n,ast);if(field)return field.value;
      if (ts.isIdentifier(n) && !seen.has(n.text)) { const v = constants.get(n.text); if (v) return literal(v, new Set([...seen, n.text])); }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) { const a = literal(n.left, seen), b = literal(n.right, seen); return a !== null && b !== null ? a + b : null; }
      return null;
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(get|post|put|patch|delete|request)$/.test(n.expression.name.text)) {
        const exp = n.expression; const receiver = exp.expression.getText(ast); const rname = receiver.replace(/^this\./, '');
        if (receivers.has(rname)) { const url = literal(n.arguments[0]); add('angular', 'http_call', `${exp.name.text.toUpperCase()} ${url ?? '<dynamic URL>'}`, n.getStart(ast), n.getWidth(ast), { method: exp.name.text.toUpperCase(), url, url_expression: clean(n.arguments[0]?.getText(ast) ?? ''), payload_expression: clean(n.arguments[1]?.getText(ast) ?? ''), dynamic: url === null, url_resolution: resolveReadonlyClassUrl(n.arguments[0],ast) }, url ? [url] : [], symbols(n.getText(ast))); }
      }
      if (ts.isPropertyAssignment(n) && /^(path|url|serviceId|serviceCode|transactionCode|bizAttributes|name)$/.test(n.name.getText(ast).replace(/["']/g, ''))) { const v = literal(n.initializer); if (v && v.length > 3) add('angular', 'service_metadata', v, n.getStart(ast), n.getWidth(ast), { property: n.name.getText(ast), value: clean(v) }, [v]); }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) { const lhs = n.left.getText(ast); const rhs = n.right.getText(ast); if (/\b(reqBody|payload|svcInData|response|resp|result|scrnObj|bizAttributes)\b/.test(lhs + ' ' + rhs)) add('angular', 'field_assignment', clean(lhs), n.getStart(ast), n.getWidth(ast), { target: clean(lhs), source_expression: clean(rhs) }, [], symbols(lhs + ' ' + rhs)); }
      ts.forEachChild(n, visit);
    }; visit(ast);
    const methods: Array<{node: ts.MethodDeclaration; key: string}> = [];
    const components: Array<{node: ts.ClassDeclaration; template: string | null}> = [];
    const structure = (n: ts.Node): void => {
      if(ts.isClassDeclaration(n)) {
        const decoratorText = ts.getDecorators(n)?.map(d => d.getText(ast)).join(' ') ?? '';
        const template = decoratorText.match(/templateUrl\s*:\s*['"]([^'"]+)['"]/)?.[1];
        components.push({node:n, template: template ? resolve('/', dirname(file.path),template).slice(1) : null});
      }
      if(ts.isMethodDeclaration(n)) methods.push({node:n,key:`tsmethod:${file.path}:${n.name.getText(ast)}`});
      ts.forEachChild(n, structure);
    }; structure(ast);
    for(const {node,key} of methods) {
      const children=nodes.filter(n=>offsets.get(n.id)![0]>=node.getStart(ast) && offsets.get(n.id)![1]<=node.getEnd());
      for(const child of children)child.keys.push(`fact:${child.id}`);
      const refs=children.map(n=>`fact:${n.id}`);
      for(const c of node.getText(ast).matchAll(/this\.(\w+)\s*\(/g))refs.push(`tsmethod:${file.path}:${c[1]}`);
      const component=components.find(c=>node.getStart(ast)>c.node.getStart(ast)&&node.getEnd()<c.node.getEnd());
      if(component?.template)refs.push(`template:${component.template}`);
      add('angular','typescript_method',node.name.getText(ast),node.getStart(ast),node.getWidth(ast),{class:component?.node.name?.text??null},[key],refs);
    }
  }
  if (ext === '.html') for (const m of text.matchAll(/(?:\[\(([^)]+)\)\]|\[([^\]]+)\]|\(([^)]+)\))\s*=\s*["']([^"']+)["']/g)) add('angular', 'template_binding', m[1] ?? m[2] ?? m[3]!, m.index!, m[0].length, { expression: clean(m[4]!) }, [`template:${file.path}`], []);
  if (ext === '.sql') {
    for (const m of text.matchAll(/INSERT\s+INTO\s+(?:[\w$]+\.)?(BOA_URIS|BOA_URI_TXN_BPM_PROCESS_MPNG)\s*\(([^;]+?)\)\s*VALUES\s*\(([^;]+?)\)\s*;/gi)) {
      const columns = splitSql(m[2]!).map(x => x.toUpperCase()); const values = splitSql(m[3]!); if (columns.length !== values.length) continue;
      const row = Object.fromEntries(columns.map((k, i) => [k, values[i]!.replace(/^'|'$/g, '').replace(/''/g, "'")]));
      const table = m[1]!.toUpperCase(); const path = row.URI; const service = row.BIZ_SERVICE_ID;
      const identity = ['CHANNEL_ID', 'ENTITY_ID', 'URI_ID', 'OPERATION_ID'].map(k => row[k] ?? '?').join(':');
      const keys = [`route:${identity}`, ...(path ? [path] : [])];
      const serviceId = service?.match(/^springsInvoker\.(.+)\.json$/)?.[1];
      add('route', table === 'BOA_URIS' ? 'route_registration' : 'route_mapping', path ?? service ?? row.URI_ID ?? table, m.index!, m[0].length,
        { table, row, deployed: 'unknown', identity }, keys, serviceId ? [`service:${serviceId}`] : service ? [service] : []);
    }
    for (const m of text.matchAll(/\b(?:SELECT|UPDATE|DELETE\s+FROM|INSERT\s+INTO)\b[^;]+;/gi)) { const sql = m[0]; if (/BOA_URIS|BOA_URI_TXN_BPM_PROCESS_MPNG/i.test(sql)) continue; add('sql', 'sql_script', tableNames(sql).join(', ') || 'SQL', m.index!, sql.length, { tables: tableNames(sql), parameters: [...new Set(sql.match(/:[A-Za-z_]\w*/g) ?? [])], execution: 'not_executed' }, tableNames(sql)); }
  }
  if (ext === '.xml') {
    for (const m of text.matchAll(/<(?:service|service-extension)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:service|service-extension)>)/g)) {
      const a = attrs(m[1]!); if (!a.id) continue; const body = m[2] ?? ''; const refs: string[] = [];
      const calls = [...body.matchAll(/<java-service\b([^>]*)/g)].map(c => attrs(c[1]!));
      for (const c of calls) { if (c['bean-id']) refs.push(`bean:${c['bean-id']}`); }
      const transforms = [...body.matchAll(/<(request-transform|response-transform)\b([^>]*)/g)].map(t => ({ direction: t[1]!, ...attrs(t[2]!) }));
      for (const t of transforms) { const v = (t as Record<string, string>).value; const token = `transform:${a.id}:${t.direction}`; refs.push(token); add('transform', 'service_transform', `${a.id} ${t.direction}`, m.index! + m[0].indexOf(`<${t.direction}`), 0, t, [token], v ? [v, basename(v), `class:${v.split('.').at(-1)}`] : []); }
      add('route', 'service_definition', a.id, m.index!, m[0].length, { java_services: calls, transforms }, [`service:${a.id}`], refs);
    }
    for (const m of text.matchAll(/<bean\b([^>]*?)(?:\/>|>([\s\S]*?)<\/bean>)/g)) { const a = attrs(m[1]!); if (a.id && a.class) add('java', 'bean_definition', a.id, m.index!, m[0].length, { class: a.class }, [`bean:${a.id}`], [`class:${a.class.split('.').at(-1)}`]); }
    for (const m of text.matchAll(/<(?:select|insert|update|delete)\b([^>]*)>([\s\S]*?)<\/(?:select|insert|update|delete)>/gi)) { const a = attrs(m[1]!); const namespace = text.match(/<mapper\b[^>]*namespace=["']([^"']+)["']/)?.[1]; add('sql', 'mapper_statement', a.id ?? 'mapper', m.index!, m[0].length, { tables: tableNames(m[2]!), parameters: [...m[2]!.matchAll(/[# $]\{([^}]+)\}/g)].map(x => x[1]) }, a.id ? [a.id, ...(namespace ? [`mapper:${namespace}.${a.id}`,`method:${namespace.split('.').at(-1)}.${a.id}`] : [])] : [], []); }
    for (const m of text.matchAll(/["']([^"']+\.(?:json|xml|bpmn2?))["']/g)) add('transform', 'resource_reference', m[1]!, m.index!, m[0].length, {}, [], [m[1]!, basename(m[1]!)]);
  }
  if (ext === '.json') {
    try { const json: unknown = JSON.parse(text); const walk = (v: unknown, p: string[]): void => { if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...p, String(i)])); else if (v && typeof v === 'object') { const r = v as Record<string, unknown>; if (typeof r.operation === 'string' && r.spec) add('transform', 'jolt_operation', r.operation, 0, text.length, { json_pointer: '/' + p.join('/'), operation: r.operation, mappings: flattenSpec(r.spec) }, [basename(file.path)]); for (const [k, x] of Object.entries(r)) { if (typeof x === 'string' && /service|transform|bean|method|resource|uri|path/i.test(k) && !/password|token|secret/i.test(k)) add('transform', 'json_configuration', `${k}: ${clean(x)}`, 0, text.length, { json_pointer: '/' + [...p, k].join('/'), value: clean(x) }, [basename(file.path)], [x, basename(x), ...(k.toLowerCase().includes('service') ? [`service:${x}`] : [])]); else walk(x, [...p, k]); } } }; walk(json, []); } catch { add('transform','parse_warning',basename(file.path),0,0,{reason:'JSON_PARSE_FAILED'},[basename(file.path)]); }
  }
  if (ext === '.java') {
    for (const q of text.matchAll(/@(?:Query|NamedNativeQuery|NamedQuery|Select|Update|Insert|Delete)\s*\(([^)]*)\)/g)) { const sql = strings(q[1]!).join(' '); if (/\b(?:SELECT|UPDATE|INSERT|DELETE)\b/i.test(sql)) add('sql', 'query_annotation', tableNames(sql).join(', '), q.index!, q[0].length, { tables: tableNames(sql), parameters: [...new Set(sql.match(/:[A-Za-z_]\w*/g) ?? [])], execution: 'not_executed' }, tableNames(sql)); }
    const cls = text.match(/\bclass\s+(\w+)(?:\s+extends\s+([\w.]+))?/); const className = cls?.[1];
    if (className) {
      const prefixArea = text.slice(0, cls!.index!); const classPrefix = prefixArea.match(/@RequestMapping\s*\(([^)]*)\)/)?.[1];
      const bean = text.match(/@(?:Service|Component|Repository)\s*(?:\(\s*"([^"]+)"\s*\))?/); const beanName = bean ? bean[1] ?? className[0]!.toLowerCase() + className.slice(1) : undefined;
      add('java', 'java_class', className, cls!.index!, cls![0].length, { superclass: cls?.[2] ?? null }, [`class:${className}`, ...(beanName ? [`bean:${beanName}`] : [])], cls?.[2] ? [`class:${cls[2].split('.').at(-1)}`] : []);
      const fieldTypes = new Map([...text.matchAll(/\b([A-Z]\w*)(?:<[^;=]+>)?\s+(\w+)\s*(?:;|=)/g)].map(m => [m[2]!, m[1]!]));
      for (const m of text.matchAll(/\b(?:public|protected|private)\s+(?:(?:static|final|synchronized|abstract)\s+)*[\w<>?,.\[\]\s]+?\s+(\w+)\s*\([^;{}]*\)\s*(?:throws\s+[\w.,\s]+)?\{/g)) {
        const start = m.index!; const end = bodyEnd(text, start + m[0].lastIndexOf('{')); const body = text.slice(start, end); const name = m[1]!;
        const calls = [...body.matchAll(/\b([\w]+)\.(\w+)\s*\(/g)].map(c => ({ receiver: c[1]!, method: c[2]!, type: c[1] === 'this' ? className : c[1] === 'super' ? cls?.[2] ?? null : fieldTypes.get(c[1]!) ?? null }));
        const refs = calls.filter(c => c.type).map(c => `method:${c.type!.split('.').at(-1)}.${c.method}`);
        for(const q of body.matchAll(/(?:selectList|selectOne|update|insert|delete)\s*\(\s*"([^"]+)"/g))refs.push(`mapper:${q[1]}`);
        add('java', 'java_method', `${className}.${name}`, start, end - start, { class: className, method: name, signature: clean(m[0].replace(/\s+/g,' ')), field_mappings: [...body.matchAll(/\.put\s*\(\s*"([^"]+)"\s*,([^;]+?)\)|\.(set[A-Z]\w*)\s*\(([^;]+?)\)/g)].slice(0,40).map(f=>({target:f[1]??f[3],expression:clean(f[2]??f[4]??'')})), calls, resolution: 'lexical_candidates_not_typechecked' }, [`method:${className}.${name}`], refs);
        const chunks = strings(body).filter(s => /\b(SELECT|FROM|JOIN|UPDATE|INSERT|DELETE|WHERE)\b/i.test(s));
        if (chunks.length && /createNativeQuery|createQuery|prepareStatement|JdbcTemplate|\.query\s*\(|\.update\s*\(/.test(body)) { const sql = chunks.join(' '); add('sql', 'embedded_sql', `${className}.${name}`, start, end - start, { tables: tableNames(sql), parameters: [...new Set(sql.match(/:[A-Za-z_]\w*/g) ?? [])], bindings: javaParameterBindings(body), sql_fragments: chunks.slice(0,20).map(clean), dynamic: !/createNativeQuery\s*\(\s*"/.test(body), extraction: 'SQL string fragments; concatenation/data flow not proven', execution: 'not_executed' }, [`sql:${className}.${name}`]); }
        const annotationArea = text.slice(Math.max(0, start - 700), start); const mapping = [...annotationArea.matchAll(/@(Get|Post|Put|Patch|Delete|Request)Mapping\s*\(([^)]*)\)/g)].at(-1);
        // Only adjacent annotations belong to this method, never a previous method's annotation.
        if (mapping && !/[;}]/.test(annotationArea.slice(mapping.index! + mapping[0].length))) { const paths = strings(mapping[2]!); add('route', 'spring_mapping', paths[0] ?? '<dynamic mapping>', start, end - start, { method: mapping[1] === 'Request' ? 'unspecified' : mapping[1]!.toUpperCase(), paths, class_prefix: classPrefix ? strings(classPrefix)[0] ?? null : null }, paths, [`method:${className}.${name}`]); }
      }
    }
  }
  return nodes;
}
function flattenSpec(v: unknown, prefix: string[] = []): Array<{ from: string; to: string }> {
  if (typeof v === 'string') return [{ from: prefix.join('.'), to: clean(v) }];
  if (Array.isArray(v)) return v.flatMap(x => flattenSpec(x, prefix)).slice(0, 100);
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => flattenSpec(x, [...prefix, k])).slice(0, 100);
  return [];
}

function sanitizeDetails(value: Record<string, unknown>): Record<string, unknown> {
 const walk=(v:unknown,k=''):unknown=> /password|secret|authorization|cookie|api.?key|access.?token/i.test(k)?'[REDACTED]': typeof v==='string'?clean(v):Array.isArray(v)?v.map(x=>walk(x)):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([key,x])=>[key,walk(x,key)])):v;
 return walk(value) as Record<string,unknown>;
}

export async function traceFullStack(projectId: string, query: string, maxNodes = 120) {
  if (!query.trim() || query.length > 500) throw new Error('FULLSTACK_QUERY_INVALID');
  const project = await getApprovedProject(projectId); const root = project.canonical_root;
  const files: Array<{path: string; bytes: number}> = []; const omitted: Record<string, number> = {}; let bytes = 0; let visited = 0; let truncated = false;
  const omit = (reason: string) => { omitted[reason] = (omitted[reason] ?? 0) + 1; };
  const visit = async (dir: string): Promise<void> => {
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > 150000 || files.length >= 30000) { truncated = true; return; }
      if (e.isSymbolicLink()) { omit('symlink'); continue; }
      const full = resolve(dir, e.name);
      if (e.isDirectory()) { if (SKIP.has(e.name) || e.name.startsWith('.')) { omit('excluded_directory'); continue; } const canonical = await realpath(full); const rel = relative(root, canonical); if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('PATH_ESCAPE_DENIED'); await visit(full); continue; }
      if (!EXT.has(extname(e.name))) continue;
      const path = relative(root, full).split(sep).join('/');
      if (/secret|credential|application[^/]*\.json|package-lock\.json|tsconfig[^/]*\.json/i.test(e.name)) { omit('sensitive_or_dependency_config'); continue; }
      const info = await lstat(full); if (info.size > 2 * 1024 * 1024) { omit('large_file'); continue; }
      files.push({path, bytes: info.size}); bytes += info.size;
    }
  }; await visit(root);
  const availableClasses = new Set(files.filter(f => f.path.endsWith('.java')).map(f => basename(f.path, '.java')));
  const javaTexts = new Map<string,string>();
  const all: FlowNode[] = []; const parsed = new Set<string>(); const terms = new Set([query.trim(), ...(query.includes('/') ? [query.split('/').filter(Boolean).at(-1)!] : [])]);
  const scanned = new Set<string>();
  for (let hop = 0; hop < 6; hop++) {
    if (terms.size > 250) truncated = true;
    const needles = [...terms].filter(s => s.length > 3 && !common.has(s)).slice(0, 250);
    const search = new RegExp(needles.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
    let passBytes = 0;
    for (const f of files) {
      if (parsed.has(f.path)) continue;
      if (passBytes + f.bytes > 512 * 1024 * 1024) { truncated = true; continue; }
      passBytes += f.bytes;
      try {
        const safe = await resolveProjectFilePath(projectId, f.path); const text = await readFile(safe.realFile, 'utf8'); scanned.add(f.path);
        if (!search.test(text) && !search.test(f.path)) continue;
        if (parsed.size >= 240) { truncated = true; continue; }
        parsed.add(f.path); if(f.path.endsWith('.java'))javaTexts.set(f.path,text); all.push(...extractFlowFacts({path:f.path,text,sha256:createHash('sha256').update(text).digest('hex')}));
      } catch(error) { if(error instanceof Error && /PATH_ESCAPE/.test(error.message))throw error; omit('unreadable_or_sensitive'); }
    }
    const previousSize = terms.size;
    for(const fact of all)if(fact.evidence.path===query&&fact.kind==='http_call'&&typeof fact.details.url==='string')terms.add(fact.details.url);
    for (const n of all) if (n.layer !== 'angular' && needles.some(term => JSON.stringify([n.name,n.keys,n.refs,n.details]).includes(term))) {
      for (const key of [...n.keys,...n.refs]) {
        terms.add(key);
        if (/^(class|method):/.test(key)) { const cls = key.replace(/^(class|method):/, '').split('.')[0]!; if (availableClasses.has(cls) && !common.has(cls)) terms.add(cls); continue; }
        const v = key.replace(/^(?:bean|class|method|service|sql):/, '');
        if(v.length > 5 && !common.has(v) && !v.includes(':') && !v.includes('/')) { terms.add(v); if (/^[A-Z]\w+\.\w+$/.test(v)) terms.add(v.split('.')[0]!); }
      }
    }
    if (terms.size === previousSize) break;
    if (hop === 5) truncated = true;
  }
  const dependencyReport: {status:string; inspected_classes:number; errors:Array<{symbol:string;reason:string}>; truncated:boolean} = {status:'not_configured',inspected_classes:0,errors:[],truncated:false};
  let dependencyReader: JavaDependencyReader | undefined;
  try {
    dependencyReader=await JavaDependencyReader.create(projectId);dependencyReport.status='configured';
    const contexts=new Map([...javaTexts].map(([path,text])=>[path,javaClassContext(text)]));
    const names=new Map<string,string>();
    for(const ctx of contexts.values())for(const [simple,fqn]of ctx)names.set(simple,fqn);
    for(const n of all)if(n.kind==='service_transform' && typeof n.details.value==='string' && /^[a-z][\w.]+\.[A-Z]\w+$/.test(n.details.value))names.set(n.details.value.split('.').at(-1)!,n.details.value);
    const attempted=new Set<string>();
    const pending:Array<{fqn:string;factory?:FlowNode}>=[];
    const collect=(facts:FlowNode[])=>{for(const n of facts)for(const ref of n.refs){
      if(!/^(class|method):/.test(ref))continue;
      const raw=ref.replace(/^(class|method):/,'');const simple=raw.split('.')[0]!;
      if(all.some(x=>x.kind==='java_class'&&x.name===simple))continue;
      if(ref.startsWith('method:') && /^(get[A-Z]|set[A-Z]|toString|add|forEach|contains|info|debug|error|warn)/.test(raw.split('.')[1]??''))continue;
      const ctx=contexts.get(n.evidence.path);const fqn=ctx?.get(simple)??names.get(simple);
      if(fqn && !/^(java|javax|jakarta|org\.slf4j|org\.springframework)\./.test(fqn))pending.push({fqn});
    }};
    collect(all);
    while(pending.length && attempted.size<16){
      const item=pending.shift()!;if(attempted.has(item.fqn))continue;attempted.add(item.fqn);
      try{
        const source=await dependencyReader.inspect(item.fqn);dependencyReport.inspected_classes++;
        const facts=extractFlowFacts(source);
        contexts.set(source.path,javaClassContext(source.text));
        for(const [simple,fqn] of contexts.get(source.path)!)names.set(simple,fqn);
        for(const n of facts){n.evidence.origin='decompiled';n.evidence.dependency=source.provenance;n.details.fully_qualified_class=item.fqn;}
        if(item.factory){const cls=facts.find(n=>n.kind==='java_class');if(cls){item.factory.refs.push(`class:${cls.name}`);item.factory.details.reflection_dispatch='Candidate from class-name concatenation; runtime database selector not evaluated';}}
        all.push(...facts);
        if(source.dispatch_candidates.length){const factory=facts.find(n=>n.kind==='java_method'&&n.name.endsWith('.get'));if(factory)for(const fqn of source.dispatch_candidates)pending.unshift({fqn,factory});}
        collect(facts);
      }catch(error){dependencyReport.errors.push({symbol:item.fqn,reason:error instanceof Error?error.message:'JAVA_DEPENDENCY_FAILED'});}
    }
    dependencyReport.truncated=pending.some(x=>!attempted.has(x.fqn));
  }catch(error){dependencyReport.errors.push({symbol:'<project dependencies>',reason:error instanceof Error?error.message:'JAVA_DEPENDENCIES_UNAVAILABLE'});}
  finally{await dependencyReader?.close();}
  const edges: Edge[] = []; const edgeKeys = new Set<string>();
  const link = (a: FlowNode, b: FlowNode, relation: string, certainty: Edge['certainty']) => { const k = `${a.id}:${b.id}:${relation}`; if (a.id !== b.id && !edgeKeys.has(k)) { edgeKeys.add(k); edges.push({ from: a.id, to: b.id, relation, certainty, runtime_verified: false }); } };
  const keys = new Map<string, FlowNode[]>(); for (const n of all) for (const key of n.keys) keys.set(key, [...keys.get(key) ?? [], n]);
  for (const n of all) {
    for (const ref of n.refs) for (const to of keys.get(ref) ?? []) link(n, to, 'references', n.kind === 'java_method' || (keys.get(ref)?.length ?? 0) > 1 ? 'static_candidate' : 'explicit_configuration');
    if (n.kind === 'route_registration') for (const key of n.keys.filter(k => k.startsWith('route:'))) if (!key.includes('?')) for (const to of keys.get(key) ?? []) if (to.kind === 'route_mapping') link(n, to, 'route_composite_key', 'explicit_configuration');
    if (n.kind === 'service_definition') for (const ref of n.refs.filter(x => x.startsWith('bean:'))) for (const bean of keys.get(ref) ?? []) {
      const cls = bean.details.class as string | undefined ?? (bean.kind === 'java_class' ? bean.name : undefined);
      if (cls) for (const call of (n.details.java_services as Array<Record<string, string>>).filter(c=>c['bean-id']===ref.slice(5))) for (const method of keys.get(`method:${cls.split('.').at(-1)}.${call.method}`) ?? []) link(n, method, 'configured_bean_method', 'explicit_configuration');
    }
    if (n.kind === 'java_class') for (const method of all.filter(x => x.kind === 'java_method' && x.evidence.path === n.evidence.path)) link(n, method, 'declares_method', 'explicit_configuration');
    if (n.kind === 'java_method') { for (const sql of keys.get(`sql:${n.name}`) ?? []) link(n, sql, 'contains_sql_fragments', 'static_candidate'); for (const sql of all.filter(x => x.kind === 'query_annotation' && x.evidence.path === n.evidence.path && x.evidence.line_end <= n.evidence.line_start && n.evidence.line_start - x.evidence.line_end < 5)) link(n, sql, 'adjacent_query_annotation', 'static_candidate'); }
    if (n.kind === 'http_call' && typeof n.details.url === 'string') for (const to of all.filter(x => x.kind === 'route_registration' || x.kind === 'spring_mapping')) if (n.details.url === to.name || n.details.url.endsWith(to.name)) link(n, to, 'url_path_candidate', 'static_candidate');
  }
  // Keep a connected neighborhood of literal query hits. Whole-file co-occurrence is not a call edge.
  const fileQuery=all.some(n=>n.evidence.path===query);
  const seed = all.filter(n => n.evidence.path===query || JSON.stringify([n.name,n.keys,n.details]).toLowerCase().includes(query.toLowerCase()) || (n.layer === 'route' && n.name.startsWith('/') && query.endsWith(n.name)));
  const selected = new Set(seed.map(n => n.id));
  for (let hop = 0; hop < 8; hop++) for (const e of edges) if (selected.has(e.from) || selected.has(e.to)) { selected.add(e.from); selected.add(e.to); }
  const nodes = all.filter(n => selected.has(n.id)).sort((a,b) => (fileQuery?Number(b.kind==='http_call')-Number(a.kind==='http_call'):0)||Number(seed.includes(b)) - Number(seed.includes(a))).slice(0,maxNodes);
  const ids = new Set(nodes.map(n => n.id)); const keptEdges = edges.filter(e => ids.has(e.from) && ids.has(e.to));
  const angularToSqlPaths: string[][] = []; const queue = nodes.filter(n=>n.kind==='http_call').map(n=>[n.id]); let traversed = 0;
  while(queue.length && angularToSqlPaths.length<5 && traversed++<5000) {
    const path=queue.shift()!; const end=nodes.find(n=>n.id===path.at(-1))!;
    if(end.layer==='sql' && path.some(id=>nodes.find(n=>n.id===id)?.layer==='route') && path.some(id=>nodes.find(n=>n.id===id)?.layer==='java')) {angularToSqlPaths.push(path);continue;}
    if(path.length>=16)continue;
    for(const edge of keptEdges.filter(e=>e.from===end.id))if(!path.includes(edge.to))queue.push([...path,edge.to]);
  }
  const missing = (['angular','route','java','transform','sql'] as const).filter(layer => !nodes.some(n => n.layer === layer));
  return { query, dependencies: dependencyReport, analysis: 'static_source_evidence', runtime_verified: false, end_to_end_status: angularToSqlPaths.length ? 'static_candidate_path' : 'unresolved', angular_to_sql_paths: angularToSqlPaths, nodes: nodes.map(({keys,refs,...n}) => ({...n,details: sanitizeDetails(n.details)})), edges: keptEdges,
    coverage: { scanned_files: scanned.size, eligible_files: files.length, parsed_files: parsed.size, scanned_bytes: bytes, omitted, parse_warnings: all.filter(n=>n.kind==='parse_warning').map(n=>n.evidence.path), truncated: truncated || selected.size > maxNodes, missing_layers: missing },
    unresolved_symbols: [...new Set(nodes.flatMap(n => n.refs).filter(ref => /^(class|bean|method|service):/.test(ref) && !keys.has(ref)))].slice(0, 100),
    unresolved: [ ...missing.map(layer => `No connected ${layer} evidence was resolved in the scanned source.`), 'Database route rows, deployment, profiles, reflection, runtime payload values and SQL execution are not verified.', 'Configured JAR dependencies are decompiled via the IDE or verified CFR fallback; unresolved/version-ambiguous classes and bounded expansion are reported separately.', 'Java calls are lexical candidates; JOLT mappings describe configuration, not evaluated results.', ...(truncated ? ['Scan/expansion limit reached; absence is not proof of missing implementation.'] : []) ],
  };
}
