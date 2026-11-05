import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node } from "web-tree-sitter";
import { getApprovedProject } from "../workspace/registry.js";

const SKIP_DIRS = new Set([".git", ".gradle", ".idea", "build", "node_modules", "out", "target"]);
const ROUTE_ANNOTATIONS = new Map([["GET", "GET"], ["POST", "POST"], ["PUT", "PUT"], ["PATCH", "PATCH"], ["DELETE", "DELETE"]]);
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

type SourceFile = { path: string; text: string; sha256: string };
type ApiEndpoint = {
  endpoint_id: string;
  service: string;
  function: string;
  method: string;
  normalized_path: string | null;
  path_kind: "literal" | "dynamic";
  request_type: string | null;
  response_type: string | null;
  headers: Array<{ name: string; source: "annotation" | "parameter"; dynamic: boolean; evidence: SourceRef }>;
  call_site_candidates: Array<{ caller: string; evidence: SourceRef; resolution: "name_match_only" }>;
  source_refs: SourceRef[];
  parser: "tree-sitter-kotlin";
  parse_status: "clean" | "has_errors";
  unresolved: string[];
};
type SourceRef = { path: string; line: number; symbol: string; sha256: string };

let parserPromise: Promise<Parser> | undefined;
async function kotlinParser(): Promise<Parser> {
  if (!parserPromise) parserPromise = (async () => {
    await Parser.init();
    const parser = new Parser();
    const grammarPath = fileURLToPath(new URL("../../node_modules/@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm", import.meta.url));
    parser.setLanguage(await Language.load(grammarPath));
    return parser;
  })();
  return parserPromise;
}

async function readKotlinFiles(root: string, maxFiles = 1200, maxTotalBytes = 32 * 1024 * 1024): Promise<SourceFile[]> {
  const output: SourceFile[] = [];
  let totalBytes = 0;
  const visit = async (directory: string): Promise<void> => {
    if (output.length >= maxFiles || totalBytes >= maxTotalBytes) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (output.length >= maxFiles || totalBytes >= maxTotalBytes) break;
      if (entry.isSymbolicLink()) continue;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await visit(absolute);
        continue;
      }
      if (!entry.isFile() || !/\.kts?$/i.test(entry.name)) continue;
      const info = await lstat(absolute).catch(() => undefined);
      if (!info?.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024 || totalBytes + info.size > maxTotalBytes) continue;
      const text = await readFile(absolute, "utf8").catch(() => "");
      totalBytes += Buffer.byteLength(text, "utf8");
      output.push({ path: relative(root, absolute).split(sep).join("/"), text, sha256: createHash("sha256").update(text).digest("hex") });
    }
  };
  await visit(root);
  return output.sort((a, b) => a.path.localeCompare(b.path));
}

function descendants(node: Node, type: string): Node[] {
  const found: Node[] = [];
  const stack = [node];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.type === type) found.push(current);
    for (let index = current.childCount - 1; index >= 0; index--) {
      const child = current.child(index);
      if (child) stack.push(child);
    }
  }
  return found;
}

function firstStringLiteral(text: string): string | null {
  const match = text.match(/"((?:\\.|[^"\\])*)"/);
  if (!match?.[1]) return null;
  try { return JSON.parse(`"${match[1]}"`) as string; }
  catch { return match[1]; }
}

function annotationName(text: string): string {
  return text.trimStart().match(/^@([A-Za-z_][A-Za-z0-9_.]*)/)?.[1]?.split(".").at(-1) ?? "";
}

function functionName(node: Node): string {
  return node.childForFieldName("name")?.text ?? "<unknown>";
}

function extractEndpoints(projectId: string, file: SourceFile): ApiEndpoint[] {
  const tree = parserSync(file.text);
  if (!tree) return [];
  const endpoints: ApiEndpoint[] = [];
  for (const fn of descendants(tree.rootNode, "function_declaration")) {
    const modifiers = fn.namedChildren.find((child) => child.type === "modifiers");
    const annotations = modifiers ? descendants(modifiers, "annotation") : [];
    const route = annotations.find((annotation) => ROUTE_ANNOTATIONS.has(annotationName(annotation.text)));
    if (!route) continue;
    const routeMethod = ROUTE_ANNOTATIONS.get(annotationName(route.text))!;
    const rawPath = firstStringLiteral(route.text);
    const parameters = fn.namedChildren.find((child) => child.type === "function_value_parameters");
    const parameterNodes = parameters ? descendants(parameters, "parameter") : [];
    const parameterAnnotations = new Map<number, Node[]>();
    let pendingParameterAnnotations: Node[] = [];
    for (const child of parameters?.namedChildren ?? []) {
      if (child.type === "parameter_modifiers") pendingParameterAnnotations = descendants(child, "annotation");
      else if (child.type === "parameter") {
        parameterAnnotations.set(child.startIndex, pendingParameterAnnotations);
        pendingParameterAnnotations = [];
      }
    }
    const bodyParameter = parameterNodes.find((parameter) => (parameterAnnotations.get(parameter.startIndex) ?? []).some((annotation) => annotationName(annotation.text) === "Body"));
    const urlParameter = parameterNodes.find((parameter) => (parameterAnnotations.get(parameter.startIndex) ?? []).some((annotation) => annotationName(annotation.text) === "Url"));
    const requestType = bodyParameter?.text.match(/:\s*([A-Za-z_][A-Za-z0-9_.<>?, ]*)/)?.[1]?.trim() ?? null;
    const signature = fn.text.replace(/\s+/g, " ");
    const afterParameters = signature.match(/\)\s*:\s*([^=\{]+?)(?:\s*=|\s*\{|$)/)?.[1]?.trim() ?? null;
    const serviceNode = (() => {
      let parent = fn.parent;
      while (parent && parent.type !== "class_declaration") parent = parent.parent;
      return parent;
    })();
    const service = serviceNode?.childForFieldName("name")?.text ?? "<unknown service>";
    const name = functionName(fn);
    const sourceRef = (line: number, symbol: string): SourceRef => ({ path: file.path, line, symbol, sha256: file.sha256 });
    const routeRef = sourceRef(route.startPosition.row + 1, `${service}.${name}`);
    const functionRef = sourceRef((fn.childForFieldName("name")?.startPosition.row ?? fn.startPosition.row) + 1, `${service}.${name}`);
    const headers: ApiEndpoint["headers"] = annotations.filter((annotation) => annotationName(annotation.text) === "Headers").flatMap((annotation) => {
      const values = annotation.text.matchAll(/"([^"\r\n:]+)\s*:/g);
      return [...values].map((value) => ({ name: value[1]!, source: "annotation" as const, dynamic: false, evidence: sourceRef(annotation.startPosition.row + 1, `${service}.${name}`) }));
    });
    for (const parameter of parameterNodes) {
      const parameterModifiers = parameterAnnotations.get(parameter.startIndex) ?? [];
      for (const annotation of parameterModifiers) {
        const annotationKind = annotationName(annotation.text);
        if (annotationKind !== "Header" && annotationKind !== "HeaderMap") continue;
        headers.push({
          name: annotationKind === "HeaderMap" ? "*" : firstStringLiteral(annotation.text) ?? "<dynamic>",
          source: "parameter",
          dynamic: true,
          evidence: sourceRef(annotation.startPosition.row + 1, `${service}.${name}:${parameter.text}`),
        });
      }
    }
    const method = METHODS.includes(routeMethod as typeof METHODS[number]) ? routeMethod : "UNKNOWN";
    const unresolved: string[] = [];
    if (rawPath === null) unresolved.push("Retrofit route path is not a literal string");
    if (urlParameter) unresolved.push("Dynamic @Url parameter can override the declared route");
    if (!serviceNode || !/^\s*(?:public\s+|internal\s+|private\s+)?interface\b/m.test(serviceNode.text)) unresolved.push("Service declaration is not confirmed as a Retrofit interface");
    const signatureKey = `${projectId}\0${file.path}\0${method}\0${rawPath ?? "dynamic"}\0${service}.${name}`;
    endpoints.push({
      endpoint_id: `ep_${createHash("sha256").update(signatureKey).digest("hex").slice(0, 24)}`,
      service, function: name, method, normalized_path: rawPath, path_kind: rawPath === null || Boolean(urlParameter) ? "dynamic" : "literal",
      request_type: requestType, response_type: afterParameters, headers,
      call_site_candidates: [],
      source_refs: [routeRef, functionRef],
      parser: "tree-sitter-kotlin", parse_status: tree.rootNode.hasError ? "has_errors" : "clean", unresolved,
    });
  }
  tree.delete();
  return endpoints;
}

let sharedParser: Parser | undefined;
function parserSync(source: string) {
  if (!sharedParser) return null;
  return sharedParser.parse(source);
}

function populateCallSiteCandidates(endpoints: ApiEndpoint[], files: SourceFile[]): void {
  if (!sharedParser) return;
  const endpointNames = [...new Set(endpoints.map((endpoint) => endpoint.function))];
  for (const file of files) {
    const tree = sharedParser.parse(file.text);
    if (!tree) continue;
    for (const call of descendants(tree.rootNode, "call_expression")) {
      for (const functionNameValue of endpointNames) {
        const escapedName = functionNameValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`(?:^|\\.)${escapedName}\\s*\\(`).test(call.text)) continue;
        let parent: Node | null = call.parent;
        while (parent && parent.type !== "function_declaration") parent = parent.parent;
        const caller = parent ? functionName(parent) : "<top-level>";
        const nameNode = parent?.childForFieldName("name");
        for (const endpoint of endpoints.filter((candidate) => candidate.function === functionNameValue)) {
          endpoint.call_site_candidates.push({
            caller,
            evidence: { path: file.path, line: (nameNode?.startPosition.row ?? call.startPosition.row) + 1, symbol: caller, sha256: file.sha256 },
            resolution: "name_match_only",
          });
        }
      }
    }
    tree.delete();
  }
}

export async function discoverKotlinApis(projectId: string, query?: string, method?: string, pathFilter?: string) {
  const project = await getApprovedProject(projectId);
  if (!sharedParser) sharedParser = await kotlinParser();
  const files = await readKotlinFiles(project.canonical_root);
  let endpoints = files.flatMap((file) => extractEndpoints(projectId, file));
  populateCallSiteCandidates(endpoints, files);
  const baseUrlCandidates = files.flatMap((file) => file.text.split(/\r?\n/).flatMap((line, index) => {
    const match = line.match(/(?:\.baseUrl\s*\(|\bbaseUrl\s*=)\s*([^,)]+)(?:\)|,|$)/);
    if (!match?.[1]) return [];
    const expression = match[1].trim();
    const hasCredential = /(?:token|password|secret|api[_-]?key|authorization)/i.test(expression);
    const literal = firstStringLiteral(expression);
    const variant = file.path.match(/(?:^|\/)src\/([^/]+)\//)?.[1] ?? null;
    return [{
      expression: hasCredential ? "[REDACTED]" : expression,
      literal_url: hasCredential ? null : literal,
      variant,
      source_ref: { path: file.path, line: index + 1, symbol: "Retrofit.Builder.baseUrl", sha256: file.sha256 },
      binding_status: "unresolved_client_binding" as const,
    }];
  }));
  if (method) endpoints = endpoints.filter((endpoint) => endpoint.method === method.toUpperCase());
  if (pathFilter) endpoints = endpoints.filter((endpoint) => endpoint.normalized_path?.includes(pathFilter) ?? false);
  if (query?.trim()) {
    const normalizedQuery = query.toLowerCase();
    const terms = new Set(normalizedQuery.split(/[^a-z0-9]+/).filter(Boolean));
    const intentTerms: Array<{ pattern: RegExp; terms: string[] }> = [
      { pattern: /登入|登錄|登出|認證|身份驗證|login|sign.?in|auth/, terms: ["login", "auth", "token"] },
      { pattern: /個人資料|使用者資料|用戶資料|帳戶資料|帳號資料|profile|account/, terms: ["profile", "account", "user"] },
      { pattern: /更新|修改|編輯|update|patch|put/, terms: ["update", "patch", "put"] },
      { pattern: /建立|新增|註冊|create|register|sign.?up/, terms: ["create", "register", "signup"] },
      { pattern: /刪除|移除|delete|remove/, terms: ["delete", "remove"] },
    ];
    for (const intent of intentTerms) if (intent.pattern.test(normalizedQuery)) for (const term of intent.terms) terms.add(term);
    endpoints = endpoints.map((endpoint) => ({ ...endpoint, _score: [...terms].reduce((score, term) => score + (JSON.stringify(endpoint).toLowerCase().includes(term) ? 1 : 0), 0) }))
      .filter((endpoint) => endpoint._score > 0).sort((a, b) => b._score - a._score).map(({ _score: _ignored, ...endpoint }) => endpoint);
  }
  const groups = new Map<string, number>();
  for (const endpoint of endpoints) {
    const key = `${endpoint.method} ${endpoint.normalized_path ?? "<dynamic>"}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return {
    parser: "tree-sitter-kotlin",
    scanned_files: files.length,
    truncated: files.length >= 1200,
    base_url_candidates: baseUrlCandidates,
    candidates: endpoints.map((endpoint) => ({ ...endpoint, ambiguity: (groups.get(`${endpoint.method} ${endpoint.normalized_path ?? "<dynamic>"}`) ?? 0) > 1 ? "ambiguous" : "unique" })),
  };
}

function lineNumberAt(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function sourceRef(file: SourceFile, line: number, symbol: string): SourceRef {
  return { path: file.path, line, symbol, sha256: file.sha256 };
}

async function loadEndpoint(projectId: string, endpointId: string) {
  const project = await getApprovedProject(projectId);
  if (!sharedParser) sharedParser = await kotlinParser();
  const files = await readKotlinFiles(project.canonical_root);
  const endpoints = files.flatMap((file) => extractEndpoints(projectId, file));
  const endpoint = endpoints.find((candidate) => candidate.endpoint_id === endpointId);
  if (!endpoint) throw new Error("API_ENDPOINT_NOT_FOUND");
  populateCallSiteCandidates([endpoint], files);
  return { endpoint, files };
}

export async function traceKotlinApi(projectId: string, endpointId: string) {
  const { endpoint } = await loadEndpoint(projectId, endpointId);
  return {
    endpoint_id: endpoint.endpoint_id,
    endpoint: { method: endpoint.method, path: endpoint.normalized_path, service: endpoint.service, function: endpoint.function },
    call_site_candidates: endpoint.call_site_candidates,
    source_refs: endpoint.source_refs,
    resolution: endpoint.call_site_candidates.length ? "candidate_paths_name_matched" : "call_site_unresolved",
    unresolved: endpoint.call_site_candidates.length ? [] : ["No Kotlin call expression with this service function name was found"],
  };
}

export async function traceKotlinAuth(projectId: string, endpointId: string) {
  const { endpoint, files } = await loadEndpoint(projectId, endpointId);
  const retrofitBindings = new Map<string, { client: string | null; base_url: string | null; source: SourceRef }>();
  const serviceBindings = new Map<string, { retrofit: string; api_instance: string; source: SourceRef }>();
  const clientBuilders = new Map<string, { interceptors: string[]; authenticator: string | null; source: SourceRef; conditional: boolean }>();
  for (const file of files) {
    for (const match of file.text.matchAll(/\bval\s+(\w+)\s*=\s*Retrofit\.Builder\(\)([\s\S]*?)\.build\(\)/g)) {
      const variable = match[1]!;
      const chain = match[2] ?? "";
      const client = chain.match(/\.client\s*\(\s*([A-Za-z_]\w*)\s*\)/)?.[1] ?? null;
      const baseUrl = chain.match(/\.baseUrl\s*\(\s*([^)]*)\)/)?.[1]?.trim() ?? null;
      retrofitBindings.set(variable, { client, base_url: baseUrl, source: sourceRef(file, lineNumberAt(file.text, match.index ?? 0), variable) });
    }
    for (const match of file.text.matchAll(/\bval\s+(\w+)\s*=\s*([\w.]+)\.create\(\s*(\w+)::class\.java\s*\)/g)) {
      const [, apiInstance, retrofit, service] = match;
      serviceBindings.set(service!, { retrofit: retrofit!.split(".").at(-1)!, api_instance: apiInstance!, source: sourceRef(file, lineNumberAt(file.text, match.index ?? 0), `${apiInstance}.${service}`) });
    }
    for (const match of file.text.matchAll(/\bval\s+(\w+)\s*=\s*OkHttpClient\.Builder\(\)([\s\S]*?)\.build\(\)/g)) {
      const [, clientName, chain] = match;
      const interceptors = [...(chain ?? "").matchAll(/\.(?:addInterceptor|addNetworkInterceptor)\s*\(\s*(\w+)\s*\(/g)].map((item) => item[1]!);
      const authenticator = (chain ?? "").match(/\.authenticator\s*\(\s*(\w+)\s*\(/)?.[1] ?? null;
      clientBuilders.set(clientName!, { interceptors, authenticator, source: sourceRef(file, lineNumberAt(file.text, match.index ?? 0), clientName!), conditional: /\b(?:if|when)\s*\(/.test(chain ?? "") });
    }
  }

  const service = serviceBindings.get(endpoint.service);
  const retrofit = service ? retrofitBindings.get(service.retrofit) : undefined;
  const clientName = retrofit?.client ?? null;
  const client = clientName ? clientBuilders.get(clientName) : undefined;
  const linkedInterceptorNames = new Set(client?.interceptors ?? []);
  const headers: Array<{ name: string; origin: string; status: "confirmed" | "conditional"; layer: string; mutation: string; order: number | null; evidence: SourceRef[] }> = [...endpoint.headers.map((header) => ({
    name: header.name, origin: header.source === "parameter" ? "Retrofit @Header parameter" : "Retrofit @Headers annotation",
    status: "confirmed" as const, layer: "request", mutation: "request_input", order: null, evidence: [header.evidence],
  }))];
  for (const [interceptorOrder, interceptorName] of (client?.interceptors ?? []).entries()) {
    if (!linkedInterceptorNames.has(interceptorName)) continue;
    for (const file of files) {
      for (const match of file.text.matchAll(/\bclass\s+(\w+)[\s\S]*?(?=\n\s*(?:class|object|interface|data\s+class)\s+|$)/g)) {
        if (match[1] !== interceptorName) continue;
        const classText = match[0];
        for (const headerMatch of classText.matchAll(/\.(header|addHeader)\s*\(\s*"([^"]+)"/g)) {
          const sourceIndex = (match.index ?? 0) + (headerMatch.index ?? 0);
          headers.push({
            name: headerMatch[2]!, origin: `OkHttp interceptor ${interceptorName}`,
            status: client?.conditional ? "conditional" as const : "confirmed" as const,
            layer: "client_interceptor", mutation: headerMatch[1] === "header" ? "replace" : "append", order: interceptorOrder,
            evidence: [sourceRef(file, lineNumberAt(file.text, sourceIndex), interceptorName)],
          });
        }
      }
    }
  }
  const authenticatorEvidence = client?.authenticator ? files.flatMap((file) => {
    const match = file.text.match(new RegExp(`\\bclass\\s+${client.authenticator}\\b`));
    return match ? [sourceRef(file, lineNumberAt(file.text, match.index ?? 0), client.authenticator!)] : [];
  }) : [];
  const authenticatorSource = client?.authenticator ? files.map((file) => ({ file, match: file.text.match(new RegExp(`\\bclass\\s+${client.authenticator}\\b[\\s\\S]*?(?=\\n\\s*(?:class|object|interface|data\\s+class)\\s+|$)`)) })).find((entry) => entry.match) : undefined;
  const authenticatorBehavior = authenticatorSource?.match?.[0] ?? "";
  const refreshEvidence = /(?:code\s*[!=]=?\s*401|HTTP_UNAUTHORIZED|UNAUTHORIZED)/i.test(authenticatorBehavior)
    && /(?:refresh|refreshToken|refresh_token)/i.test(authenticatorBehavior)
    ? "401_refresh_flow_evidence_found"
    : "authenticator_behavior_not_verified";
  const responseEvidence = endpoint.response_type ? files.flatMap((file) => {
    const typeAt = file.text.indexOf(`class ${endpoint.response_type}`);
    if (typeAt < 0 || !/SerializedName\s*\(\s*"access_token"|SerialName\s*\(\s*"access_token"/.test(file.text.slice(typeAt, typeAt + 1200))) return [];
    return [sourceRef(file, lineNumberAt(file.text, typeAt), endpoint.response_type!)];
  }) : [];
  const tokenStoreEvidence = files.flatMap((file) => [...file.text.matchAll(/(?:\.save|\.setAccessToken|\.storeToken)\s*\([^\n]*(?:accessToken|access_token)/g)]
    .map((match) => sourceRef(file, lineNumberAt(file.text, match.index ?? 0), "token_store_write")));
  const loginTokenCapture = responseEvidence.length && tokenStoreEvidence.length
    ? { state: "response_to_token_store_confirmed", response: responseEvidence[0], store_write: tokenStoreEvidence[0] }
    : { state: "unknown", response: responseEvidence[0] ?? null, store_write: tokenStoreEvidence[0] ?? null };
  const signingEvidence = client?.interceptors.flatMap((name) => files.flatMap((file) => {
    const classMatch = file.text.match(new RegExp(`\\bclass\\s+${name}\\b[\\s\\S]*?(?=\\n\\s*(?:class|object|interface|data\\s+class)\\s+|$)`));
    if (!classMatch || !/(?:Mac\.getInstance|KeyStore\.getInstance|AndroidKeyStore|StrongBox|Signature\.getInstance)/.test(classMatch[0])) return [];
    return [sourceRef(file, lineNumberAt(file.text, classMatch.index ?? 0), name)];
  })) ?? [];
  const headerGroups = new Map<string, typeof headers>();
  for (const header of headers) headerGroups.set(header.name.toLowerCase(), [...(headerGroups.get(header.name.toLowerCase()) ?? []), header]);
  const headerPrecedence = [...headerGroups.entries()].filter(([, entries]) => entries.length > 1).map(([name, entries]) => {
    const replacingInterceptor = entries.filter((entry) => entry.layer === "client_interceptor" && entry.mutation === "replace").sort((a, b) => (a.order ?? -1) - (b.order ?? -1)).at(-1);
    return {
      name,
      sources: entries.map(({ origin, mutation, order, evidence }) => ({ origin, mutation, order, evidence })),
      outcome: replacingInterceptor ? "later_interceptor_replaces_earlier_value" : entries.some((entry) => entry.mutation === "append") ? "multiple_values_may_be_appended" : "duplicate_sources_need_runtime_review",
      effective_source: replacingInterceptor?.origin ?? null,
    };
  });
  const baseUrl = retrofit?.base_url ? {
    expression: retrofit.base_url,
    evidence: retrofit.source,
    status: "retrofit_to_client_binding_confirmed" as const,
  } : { expression: null, evidence: null, status: "unresolved_client_binding" as const };
  return {
    endpoint_id: endpoint.endpoint_id,
    endpoint: { method: endpoint.method, path: endpoint.normalized_path, service: endpoint.service, function: endpoint.function },
    client_binding: service && retrofit && client ? {
      status: client.conditional ? "conditional" : "confirmed",
      api_instance: service.api_instance,
      retrofit: service.retrofit,
      client: clientName,
      evidence: [service.source, retrofit.source, client.source],
    } : { status: "unresolved", evidence: [service?.source, retrofit?.source].filter(Boolean) },
    base_url: baseUrl,
    headers,
    header_precedence: headerPrecedence,
    authenticator: client?.authenticator ? { name: client.authenticator, binding_status: "confirmed", behavior_status: refreshEvidence, evidence: authenticatorEvidence } : { name: null, binding_status: "none_observed", behavior_status: "not_applicable", evidence: [] },
    login_token_lifecycle: loginTokenCapture,
    signing: signingEvidence.length ? { status: "blocked_nonportable_crypto", postman_script_allowed: false, evidence: signingEvidence } : { status: "no_nonportable_signing_detected", postman_script_allowed: null, evidence: [] },
    unresolved: [
      ...(!service || !retrofit || !client ? ["Could not prove the service-to-Retrofit-to-client binding"] : []),
      ...(baseUrl.status === "unresolved_client_binding" ? ["Could not resolve a base URL for this endpoint's Retrofit client"] : []),
      ...(loginTokenCapture.state === "unknown" && /login|auth/i.test(endpoint.function) ? ["Login response-to-token-store lifecycle was not confirmed"] : []),
    ],
  };
}
