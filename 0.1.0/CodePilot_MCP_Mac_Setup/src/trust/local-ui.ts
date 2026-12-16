import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, randomInt, timingSafeEqual, createHash } from "node:crypto";
import { readFile,lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { LocalOwnerVerifier, consumeOwnerProof } from "./owner.js";
import { SecurityPolicyManager } from "../security-policy/manager.js";
import { ProjectPolicyManager } from "../project-policy/manager.js";
import { buildPolicyOverview } from "../policy-common/overview.js";
import { policyChangeSchema, expectedRevisionSchema } from "../security-policy/schema.js";
import { projectPolicyChangeSchema } from "../project-policy/schema.js";
import { HistoricalReviewQueue } from "../git/remediation-review.js";
import { appendTrustAudit } from "./store.js";
import { CentralTrustManager, centralTrust } from "./manager.js";
import { loadRegistry, adapterTrustDigest } from "../mcp-adapters/config.js";
import {
  listProjectMetadata,
  getProjectMetadata,
} from "../workspace/registry.js";
import { fullTrustScope, type FullTrustScope } from "./schema.js";
import { z } from "zod";
const selection = z.strictObject({
  global: z.boolean().optional(),
  project_ids: z
    .array(z.string().regex(/^[\w-]{1,100}$/))
    .max(100),
  postman_accounts: z.array(z.string().regex(/^\d+$/)).max(20),
  oracle_profiles: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .max(10)
    .default([]),
  native_terminal: z.boolean(),
  auth_method: z.enum(["native", "windows_uac"]).optional(),
  scope_digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** Local UI only. Test injection is confined to a locally constructed controller;
 * no configuration/env/MCP option can replace the production native verifier. */
// Report only bounded, sanitized metadata; never expose the updater config or credentials.
export async function readRuntimeAutoUpdateStatus(dir=join(process.env.APPDATA||join(homedir(),"AppData","Roaming"),"CodePilotMCP")){
  if(process.platform!=="win32")return {state:"NOT_SUPPORTED"};
  try{
    const file=join(dir,"runtime-auto-update-status.json"),stat=await lstat(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)return {state:"STATUS_UNAVAILABLE"};
    const v=JSON.parse(await readFile(file,"utf8"));
    if(!["BLOCKED","ALREADY_CURRENT","COMPLETED","UPDATE_ROLLED_BACK"].includes(v?.state))return {state:"STATUS_UNAVAILABLE"};
    return {state:v.state,
      code:typeof v.code==="string"&&/^AUTO_UPDATE_[A-Z0-9_]{1,90}$/.test(v.code)?v.code:undefined,
      revision:typeof v.revision==="string"&&/^[a-f0-9]{40}$/.test(v.revision)?v.revision:undefined,
      observed_at_ms:Number.isSafeInteger(v.observed_at_ms)&&v.observed_at_ms>0&&v.observed_at_ms<=Date.now()+60000?v.observed_at_ms:undefined,
      stale_lock_recovered:v.stale_lock_recovered===true};
  }catch(e){return {state:(e as NodeJS.ErrnoException).code==="ENOENT"?"NO_STATUS":"STATUS_UNAVAILABLE"};}
}
export async function startTrustUi(
  options: {
    manager?: CentralTrustManager;
    owner?: LocalOwnerVerifier;
    accounts?: () => Promise<
      Array<{ provider: "postman"; account_id: string }>
    >;
    oracleProfiles?: () => Promise<
      Array<{
        profile_digest: string;
        connection_name: string;
        identity: { user: string; database: string; service: string } | null;
        available: boolean;
        connection_ready: boolean;
        error_code?: string | null;
      }>
    >;
    onEmergency?: () => Promise<unknown>;
  } = {},
) {
  const manager = options.manager ?? centralTrust,
    owner = options.owner ?? new LocalOwnerVerifier(),
    token = randomBytes(32).toString("hex"),
    nonce = randomBytes(18).toString("base64");
  const historicalReviews=new HistoricalReviewQueue();
  const securityPolicy=new SecurityPolicyManager(), projectPolicy=new ProjectPolicyManager();
  async function policyOverview(){
    const records=await listProjectMetadata();
    const summary=buildPolicyOverview(records.map(p=>({project_id:p.project_id,name:p.root_name,access_mode:p.access_mode})),securityPolicy,projectPolicy);
    const projects=await Promise.all(summary.projects.map(async p=>{
      const metadata=records.find(r=>r.project_id===p.project_id)!;
      const available=await getProjectMetadata(p.project_id).then(()=>true,()=>false);
      let effectiveAccess:"read_only"|"read_write"|"unavailable"="unavailable";
      if(available)try{effectiveAccess=manager.effectiveWorkspace(metadata).access_mode;}catch{}
      return {...p,available,effective_access:effectiveAccess};
    }));
    return {...summary,projects,runtime_auto_update:await readRuntimeAutoUpdateStatus(),trust:manager.query(),security_audit:securityPolicy.audit(20),development_audit:projectPolicy.audit(20)};
  }
  let origin = "",
    busy = false;
  let recoveryPreview: {digest:string;revision:number;expires:number}|undefined;
  let verifiedAccounts: Array<{ provider: "postman"; account_id: string }> = [];
  // Provider discovery may involve external processes or network calls. Keep it
  // outside the core trust/registry read, and never retain stale account inventory.
  async function serviceInventory() {
    verifiedAccounts = [];
    const [accounts, oracle] = await Promise.allSettled([
      Promise.resolve().then(() => options.accounts?.() ?? []),
      Promise.resolve().then(() => options.oracleProfiles?.() ?? []),
    ]);
    verifiedAccounts = accounts.status === "fulfilled" ? accounts.value : [];
    return {
      accounts: verifiedAccounts,
      oracle_profiles: oracle.status === "fulfilled" ? oracle.value : [],
      accounts_error: accounts.status === "rejected" ? "TRUST_ACCOUNTS_UNAVAILABLE" : null,
      oracle_error: oracle.status === "rejected" ? "TRUST_ORACLE_INVENTORY_UNAVAILABLE" : null,
    };
  }
  const safeError = (e: unknown) =>
    e instanceof Error &&
    /^(TRUST|PROJECT|MCP|POSTMAN|GIT|SECURITY_POLICY)_[A-Z0-9_]+$/.test(e.message)
      ? e.message
      : "TRUST_LOCAL_UI_FAILED";
  const response = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(value));
  };
  async function snapshot(
    input: z.infer<typeof selection>,
  ): Promise<FullTrustScope> {
    if(input.global)return fullTrustScope.parse({global:true,projects:[],postman_accounts:[],adapters:[],oracle_connections:[],terminal:"native_commands",browser_origins:"*",desktop_apps:"*"});
    if(!input.project_ids.length)throw Error("TRUST_PROJECT_UNAVAILABLE");
    const registered = await loadRegistry();
    const projects = [];
    for (const id of [...new Set(input.project_ids)]) {
      const p = await getProjectMetadata(id).catch(() => {
        throw Error("TRUST_PROJECT_UNAVAILABLE");
      });
      projects.push({
        project_id: p.project_id,
        canonical_root: p.canonical_root,
        approval_id: p.approval_id,
      });
    }
    if (
      input.postman_accounts.some(
        (id) => !verifiedAccounts.some((a) => a.account_id === id),
      )
    )
      throw Error("TRUST_SERVICE_ACCOUNT_UNVERIFIED");
    const oracleProfiles =
      input.oracle_profiles.length && options.oracleProfiles
        ? await options.oracleProfiles()
        : [];
    const oracle_connections = input.oracle_profiles.map((digest) => {
      const p = oracleProfiles.find(
        (p) => p.profile_digest === digest && p.available,
      );
      if (!p) throw Error("TRUST_ORACLE_PROFILE_UNAVAILABLE");
      return {
        profile_digest: p.profile_digest,
        connection_name: p.connection_name,
        identity: p.identity,
      };
    });
    return fullTrustScope.parse({
      projects,
      oracle_connections,
      postman_accounts: input.postman_accounts,
      adapters: registered.adapters
        .filter((a) => a.enabled)
        .map((a) => ({ id: a.id, digest: adapterTrustDigest(a) })),
      terminal: input.native_terminal
        ? "native_commands"
        : "registered_commands",
      browser_origins: "*",
      desktop_apps: "*",
    });
  }
  const server = createServer(async (req, res) => {
    try {
      if (
        req.headers.host !== new URL(origin).host ||
        !["127.0.0.1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress ?? "",
        )
      ) {
        response(res, 403, { error: { code: "TRUST_LOCAL_ORIGIN_REQUIRED" } });
        return;
      }
      const url = new URL(req.url ?? "/", origin);
      if (req.method === "GET" && url.pathname === "/") {
        const html = (
          await readFile(new URL("./local-ui.html", import.meta.url), "utf8")
        ).replaceAll("__NONCE__", nonce);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        });
        res.end(html);
        return;
      }
      const supplied = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const authorized =
        Buffer.byteLength(supplied) === Buffer.byteLength(token) &&
        timingSafeEqual(Buffer.from(supplied), Buffer.from(token));
      if (
        !authorized ||
        (req.headers.origin && req.headers.origin !== origin) ||
        req.headers["sec-fetch-site"] === "cross-site"
      ) {
        response(res, 403, { error: { code: "TRUST_LOCAL_SESSION_REQUIRED" } });
        return;
      }
      if(req.method==="GET" && url.pathname==="/api/policies"){
        response(res,200,{ok:true,...await policyOverview()});return;
      }
      if (req.method === "GET" && url.pathname === "/api/services") {
        response(res, 200, { ok: true, ...await serviceInventory() });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/state") {
        const registry = await loadRegistry();
        const projects = await Promise.all(
          (await listProjectMetadata()).map(async (p) => ({
            ...p,
            available: await getProjectMetadata(p.project_id).then(
              () => true,
              () => false,
            ),
          })),
        );
        response(res, 200, {
          ok: true,
          trust: manager.query(),
          projects,
          ...(url.searchParams.get("view") === "core" ? {} : await serviceInventory()),
          adapters: registry.adapters.map((a) => ({
            id: a.id,
            label: a.label,
            enabled: a.enabled,
          })),
          activation: "native_local_owner_authentication",
          windows_uac_available: process.platform === "win32",
          terminal_notice:
            "Native commands have OS-user rights. Cwd is not a filesystem sandbox.",
        });
        return;
      }
      if (
        req.method !== "POST" ||
        req.headers.origin !== origin ||
        !String(req.headers["content-type"]).startsWith("application/json")
      ) {
        response(res, 403, { error: { code: "TRUST_LOCAL_ORIGIN_REQUIRED" } });
        return;
      }
      if (busy) {
        response(res, 409, { error: { code: "TRUST_LOCAL_OPERATION_BUSY" } });
        return;
      }
      let body = "";
      for await (const chunk of req) {
        body += String(chunk);
        if (Buffer.byteLength(body) > 32768) throw Error("TRUST_REQUEST_LIMIT");
      }
      const input = JSON.parse(body || "{}");
      if (busy) {
        response(res, 409, { error: { code: "TRUST_LOCAL_OPERATION_BUSY" } });
        return;
      }
      busy = true;
      try {
        if(url.pathname==="/api/recovery/preview"||url.pathname==="/api/recovery/archive"){
          if(process.platform!=="win32")throw Error("TRUST_RECOVERY_PLATFORM_UNSUPPORTED");
          const revision=manager.assertRunning().revision;
          const recovery=await import(new URL("../../scripts/windows-owner-recovery.mjs",import.meta.url).href);
          const report=await recovery.inspectWindowsRecovery();
          const plan=report.plan;
          const summary={kind:plan.kind,executable:plan.executable,plan_digest:plan.plan_digest,
            device_id:plan.device_id,session_state:plan.session_state,expected_revision:plan.expected_revision,
            artifacts_to_archive:plan.artifacts_to_archive,blockers:plan.blockers};
          if(url.pathname==="/api/recovery/preview"){
            z.strictObject({}).parse(input);
            recoveryPreview=plan.kind==="ARCHIVE_TERMINAL_ARTIFACTS"&&plan.executable===true
              ? {digest:plan.plan_digest,revision,expires:Date.now()+120000}:undefined;
            response(res,200,{ok:true,plan:summary});return;
          }
          const selected=z.strictObject({plan_digest:z.string().regex(/^[a-f0-9]{64}$/),auth_method:z.enum(["native","windows_uac"]).optional()}).parse(input);
          const preview=recoveryPreview;
          recoveryPreview=undefined;
          if(!preview||preview.expires<Date.now()||preview.revision!==revision||
            selected.plan_digest!==preview.digest||plan.kind!=="ARCHIVE_TERMINAL_ARTIFACTS"||
            !plan.executable||plan.plan_digest!==preview.digest)throw Error("TRUST_RECOVERY_PLAN_CHANGED");
          const result=await recovery.executeWindowsRecovery({
            planKind:"ARCHIVE_TERMINAL_ARTIFACTS",planDigest:preview.digest,
            confirm:async(snapshot:{plan:{kind:string;plan_digest:string;executable:boolean}})=>{
              if(snapshot.plan.kind!=="ARCHIVE_TERMINAL_ARTIFACTS"||!snapshot.plan.executable||
                snapshot.plan.plan_digest!==preview.digest)throw Error("TRUST_RECOVERY_PLAN_CHANGED");
              const proof=await owner.verify(selected.auth_method);
              const fresh=await recovery.inspectWindowsRecovery();
              if(res.destroyed||manager.assertRunning().revision!==revision||preview.expires<Date.now()||
                fresh.plan.kind!=="ARCHIVE_TERMINAL_ARTIFACTS"||!fresh.plan.executable||
                fresh.plan.plan_digest!==preview.digest)throw Error("TRUST_RECOVERY_PLAN_CHANGED");
              consumeOwnerProof(proof);
              return true;
            },
          });
          response(res,200,{ok:true,state:result.state,recovery_id:result.recovery_id,
            admission:result.admission,archived_artifacts:result.archived_artifacts});return;
        }
        if(url.pathname==="/api/policies/update"){
          const selection=z.discriminatedUnion("domain",[
            z.strictObject({domain:z.literal("security"),expectedRevision:expectedRevisionSchema,change:policyChangeSchema}),
            z.strictObject({domain:z.literal("development"),expectedRevision:expectedRevisionSchema,change:projectPolicyChangeSchema}),
          ]).parse(input);
          const before=manager.assertRunning().revision;
          const identity=async()=>{
            if(selection.change.scope!=="project")return null;
            const p=await getProjectMetadata(selection.change.projectId);
            return hash([p.project_id,p.canonical_root,p.approval_id]);
          };
          const projectIdentity=await identity();
          const current=selection.domain==="security"?securityPolicy.status():projectPolicy.status();
          if(current.revision!==selection.expectedRevision)throw Error("PROJECT_POLICY_REVISION_CONFLICT");
          const proof=await owner.verify();
          if(await identity()!==projectIdentity)throw Error("PROJECT_POLICY_IDENTITY_CHANGED");
          if(manager.assertRunning().revision!==before)throw Error("TRUST_STATE_CHANGED_DURING_AUTH");
          if(res.destroyed)return;
          consumeOwnerProof(proof);
          if(selection.domain==="security")securityPolicy.update(selection.expectedRevision,selection.change);
          else projectPolicy.update(selection.expectedRevision,selection.change);
          response(res,200,{ok:true,...await policyOverview()});return;
        }
        if(url.pathname==="/api/secret-review/preview"){
          const selection=z.strictObject({project_id:z.string().min(1).max(100),repository_path:z.string().min(1).max(4096),path:z.string().min(1).max(4096)}).parse(input);
          const revision=manager.assertRunning().revision;
          const review=await historicalReviews.prepare(selection,revision);
          response(res,200,{ok:true,...review});return;
        }
        if(url.pathname==="/api/secret-review/decide"){
          const decision=z.strictObject({review_id:z.string().uuid(),disposition:z.enum(["CONFIRMED_TEST_FIXTURE","CONFIRMED_REMOVAL_REQUIRES_SECURITY_REVIEW","REJECTED"])}).parse(input);
          const receipt=await historicalReviews.decide(decision.review_id,decision.disposition,()=>manager.assertRunning().revision,()=>owner.verify(),data=>{
            if(res.destroyed)throw Error("GIT_REMEDIATION_SESSION_CLOSED");
            appendTrustAudit({event:"git_historical_review",domain:"git",operation:"historical_review",decision:decision.disposition,revision:manager.assertRunning().revision,detail:data});
          });
          response(res,200,{ok:true,receipt});return;
        }
        if (url.pathname === "/api/preview") {
          const selected = selection.parse(input),
            scope = await snapshot(selected);
          response(res, 200, { ok: true, scope, scope_digest: hash(scope) });
          return;
        }
        if (url.pathname === "/api/enable") {
          const selected = selection.parse(input);
          if (!selected.scope_digest)
            throw Error("TRUST_SCOPE_REVIEW_REQUIRED");
          const scope = await snapshot(selected);
          if (hash(scope) !== selected.scope_digest)
            throw Error("TRUST_SCOPE_CHANGED");
          if (selected.auth_method === "windows_uac" && !scope.global)
            throw Error("TRUST_UAC_GLOBAL_SCOPE_REQUIRED");
          const revision = manager.query().revision;
          const proof = await owner.verify(selected.auth_method);
          const fresh = await snapshot(selected);
          if (hash(fresh) !== selected.scope_digest)
            throw Error("TRUST_SCOPE_CHANGED");
          if (res.destroyed) return;
          await manager.enableFull(fresh, proof, revision);
          response(res, 200, { ok: true, trust: manager.query() });
          return;
        }
        if (url.pathname === "/api/revoke") {
          manager.revoke();
          await options.onEmergency?.();
          response(res, 200, { ok: true, trust: manager.query() });
          return;
        }
        if (url.pathname === "/api/emergency") {
          manager.emergencyStop();
          await options.onEmergency?.();
          response(res, 200, { ok: true, trust: manager.query() });
          return;
        }
        if (url.pathname === "/api/restricted") {
          manager.restricted(await owner.verify());
          await options.onEmergency?.();
          response(res, 200, { ok: true, trust: manager.query() });
          return;
        }
        response(res, 404, { error: { code: "TRUST_LOCAL_ROUTE_NOT_FOUND" } });
      } finally {
        busy = false;
      }
    } catch (e) {
      response(res, 400, { ok: false, error: { code: safeError(e) } });
    }
  });
  let listening = false;
  for (let attempt = 0; attempt < 64 && !listening; attempt++) {
    // Keep the loopback UI in the IANA dynamic/private range. Some browsers
    // reject common low ports (for example 5061) before sending any request.
    const port = randomInt(49152, 65536);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    }).then(
      () => { listening = true; },
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EADDRINUSE") throw error;
      },
    );
  }
  if (!listening) throw Error("TRUST_LOCAL_LISTEN_FAILED");
  const address = server.address();
  if (!address || typeof address === "string")
    throw Error("TRUST_LOCAL_LISTEN_FAILED");
  origin = "http://127.0.0.1:" + address.port;
  const timer = setTimeout(
    () => {
      server.close();
    },
    15 * 60 * 1000,
  ).unref();
  return {
    // Windows URL handlers and browser bridges may discard URL fragments before
    // the page script can read them. Keep the one-time bearer in a loopback-only
    // query parameter; the page removes it from the address bar immediately.
    url: origin + "/?session=" + token,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        clearTimeout(timer);
        server.close(() => resolve());
      }),
  };
}
