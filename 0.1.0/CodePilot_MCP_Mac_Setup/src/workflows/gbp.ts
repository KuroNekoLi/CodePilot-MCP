import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getApprovedProject, resolveProjectFilePath } from '../workspace/registry.js';
import { getDataDirectory } from '../storage.js';

export const GBP_WORKFLOW = {
  project: 'GBP', workflow: 'api_to_postman', version: 5,
  identity: { remote_repository_path: 'twn_ctbc_ec/gbp', required_markers: ['BFF/gbp2-extn-parent/pom.xml', 'BFF/gbp2-extn-parent/gbp2-extn-mw-boot/src/main/resources/application.yml'] },
  yaml_source: 'BFF/gbp2-extn-parent/gbp2-extn-mw-boot/src/main/resources/application.yml',
  steps: [
    { id: 'analyze_angular', tools: ['fullstack_trace','file_read','code_graph_search'], rule: 'Start from the exact component path. Follow imported/injected service and HttpClient calls. Cite source ranges for method, URL, middlewareBaseUrl, query and body, including dynamic conditions. Never infer an API from a component name. Unresolved expressions block executable request generation.' },
    { id: 'trace_interceptors', tools: ['fullstack_trace','file_read'], rule: 'Identify registered interceptors for the actual Angular app and environment. Trace Authorization, boa-authentication-token, datetime, traceparent, x-client-system and other headers; do not assume every app shares one interceptor.' },
    { id: 'trace_bff', tools: ['fullstack_trace','java_dependency_inspect'], rule: 'Follow route definition, service mapping, Service XML, s1/s2 method and URL, request/response transforms. Resolve dependency JAR implementations. For database-driven routes request SELECT-only Oracle evidence; unavailable evidence stays unresolved.' },
    { id: 'trace_service_xml', tools: ['file_read','fullstack_trace'], rule: 'Read actual service XML and record each downstream service and its exact header-inserter attribute separately.' },
    { id: 'trace_header_inserter', tools: ['gbp_header_inserters','fullstack_trace','java_dependency_inspect','file_read'], rule: 'Resolve the exact named bean/class. Follow @Value property expressions, getHeadersForInsertion(), headers.put, conditionals and Token Providers. Record source evidence linking each property to its service; never choose a key from URL similarity.' },
    { id: 'resolve_yaml_properties', tools: ['postman_sync_header'], rule: 'Resolve complete YAML property paths with unique-key validation. Never use line numbers or next-line-after-comment parsing. Missing/duplicate keys, unresolved placeholders and non-scalar values fail closed. Never return YAML credential values to the agent.' },
    { id: 'build_postman_request', tools: ['postman_lookup'], rule: 'Keep Browser→BFF, BFF→SIP and BFF→CTBC authentication separate. Distinguish Basic, BOA session token, SECP access token and x-authorization-ap. Determine whether BFF obtains SECP internally; generate caller pre-request scripts only with proven caller-side requirements. Use Postman variable/Vault references, not literal credentials; do not log secrets in scripts.' },
    { id: 'write_postman', tools: ['gbp_postman_readiness','postman_request_workflow','postman_sync_header'], rule: 'Obtain gbp_postman_readiness analysis_id with actual component/interceptor/login/runtime/XML/inserter evidence and an explicit read-only reference request. For a new empty Collection only, explicit bootstrap_empty_collection with frontend_base_url_property must prove middlewareBaseUrl equals the selected property of frontend_config; inherited auth/scripts, nonempty or concurrently changed collections block this source-bound bootstrap. Never fabricate a reference Request. Use returned headers/script; raw postman_write is blocked for GBP request mutations. Never copy fixed session tokens. Credential mode is selected by the configured server policy. shared_mcp_default automatically supplies the authorized common GBP test account for every connected MCP user, including fresh chats, without their local Vault; the server materializes credentials only during approved apply and members of the destination Collection can inspect those credentials. local_vault is retained for private credentials. Every request independently awaits pm.sendRequest to a verified BFF /authenticate URL using either the server-provisioned shared test credential (shared_mcp_default, no per-user Vault) or private Vault gbp_boa_username and gbp_boa_password, Web Crypto SHA-1 proven from password-login source (sso:false and encryptionEnabled:false). No login Request ID or cross-Collection dependency. Vault password input is plaintext by default; explicitly configured private project/Collection SHA-1 input is passed unchanged, never auto-detected or double-hashed. Readiness reports the selected input format. Automatically reuse the already-provisioned local Vault credentials to assemble every authenticate form; never ask the user to re-enter credentials for each Request or collect them in chat. An existing successful local setup is reused in fresh chats and after restart; only a genuinely missing/revoked credential needs setup. Use configured boaLoginUrl or middlewareBaseUrl; changed environments require new readiness. Missing/denied Vault, unknown modes, URL or login failures fail closed. Token remains local run scope; it never substitutes SECP. Private Vault mode requires Postman Desktop manual HTTP execution with script support and collection access enabled; CLI/Newman/monitors are unsupported. Login errors skip the business request. Require explicit user Workspace/Collection target. Find exact method+URL matches recursively; ambiguous matches stop. Update the specified existing request or create when absent. Preview, use the saved project/account Always allow decision or obtain App approval, reread remote state, patch only chosen fields, stop on conflicts. Never overwrite a whole collection. A literal credential header sync must disclose collection-member visibility in its approval.' },
    { id: 'verify_postman', tools: ['postman_request_workflow','postman_request_verify','postman_lookup'], rule: 'Reread the request after writing and compare all requested fields, headers and scripts. If apply is uncertain or readback fails, use read-only postman_request_verify with the existing plan_id; never retry a create/write blindly. Verification may recover a started historical plan after expiry without renewing write permission. Record configuration_verified separately from authentication_runtime_verified. A missing/expired token or unresolved variable must not be called verified authentication. Record sanitized verification outcome. Never execute bank APIs or claim Postman Desktop local conflicts are repaired by cloud writes.' },
  ],
  examples: [{ api: 'POST {{middlewareBaseUrl}}/twct-api/dcisi/list-dci-otmbp-setting-4002', downstream: [{ service: 's1', inserter: 'headerInserterGspSipTwct', property: 'ctbc.authorization.gbp-nvbk-sip' },{ service: 's2', inserter: 'headerInserterCTBCExtnRqFrQuotation', property: 'ctbc.authorization.gbp-nvbk-ctbc-rqfrquotation' }], excluded_s2_property: 'ctbc.authorization.ctbc-nvmp-wm-rqforquot', conditional_token_provider: 'SecpApAccessTokenProvider', rule: 'Regression example only; re-establish source evidence for every other API.' }],
};
export async function getProjectWorkflow(projectId: string) {
  const project = await getApprovedProject(projectId);
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && !['GIT_OPTIONAL_LOCKS','GIT_TERMINAL_PROMPT'].includes(key)) delete (env as Record<string,string|undefined>)[key];
  let remotes: string[] = [];
  try { remotes = execFileSync('git', ['-C', project.canonical_root, 'config', '--get-regexp', '^remote\\..*\\.url$'], {env, encoding:'utf8', timeout:5000, stdio:['ignore','pipe','ignore']}).trim().split('\n').map(x => x.replace(/^\S+\s+/, '')); } catch { /* No proven repository identity. */ }
  const repositoryMatch = remotes.some(value => { const normalized = value.replace(/\\/g,'/').replace(/\.git\/?$/,'').replace(/\/$/,''); return /(?:\/|:)twn_ctbc_ec\/gbp$/i.test(normalized); });
  let markers = true;
  for (const marker of GBP_WORKFLOW.identity.required_markers) {
    try { const path = await resolveProjectFilePath(projectId, marker); await access(path.realFile); } catch { markers = false; }
  }
  if (!repositoryMatch || !markers) return { matched:false, reason:'GBP_IDENTITY_NOT_PROVEN' };
  return { matched:true, ...GBP_WORKFLOW, persistent_intelligence:{version:1,analysis_tool:'gbp_api_analysis',knowledge_tool:'project_knowledge',recipe_tool:'postman_recipe',rule:'Validate persistent knowledge and reuse source-bound recipes before new exploration. All existing readiness, preview, approval, apply and readback steps remain mandatory. Dynamic/unknown evidence never authorizes a request; runtime evidence remains separate.'} };
}
export type RuntimeTarget = { collection_id:string; collection_uid?:string | undefined; request_id:string; yaml_property:string; header:string };
function bindingPath(projectId:string, name:string) {
  if (!/^[\w-]{1,100}$/.test(projectId) || !/^[\w-]{1,100}$/.test(name)) throw new Error('WORKFLOW_BINDING_ID_INVALID');
  return resolve(getDataDirectory(),'workflow-bindings',projectId,`${name}.json`);
}
export async function saveTargetBinding(projectId:string,name:string,target:RuntimeTarget) {
  if (!(await getProjectWorkflow(projectId)).matched) throw new Error('GBP_IDENTITY_NOT_PROVEN');
  if (![target.collection_id,target.request_id,target.yaml_property,target.header].every(x=> typeof x==='string' && /^[\w.-]+$/.test(x))) throw new Error('WORKFLOW_TARGET_INVALID');
  const path=bindingPath(projectId,name); await mkdir(resolve(path,'..'),{recursive:true,mode:0o700});
  const temp=`${path}.${randomUUID()}.tmp`; await writeFile(temp,JSON.stringify(target),{mode:0o600,flag:'wx'}); await rename(temp,path);
}
export async function readTargetBinding(projectId:string,name:string):Promise<RuntimeTarget> {
  if (!(await getProjectWorkflow(projectId)).matched) throw new Error('GBP_IDENTITY_NOT_PROVEN');
  try { return JSON.parse(await readFile(bindingPath(projectId,name),'utf8')) as RuntimeTarget; } catch { throw new Error('WORKFLOW_TARGET_NOT_BOUND'); }
}
