import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, randomInt, timingSafeEqual, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { LocalOwnerVerifier } from "./owner.js";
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
  let origin = "",
    busy = false;
  let verifiedAccounts: Array<{ provider: "postman"; account_id: string }> = [];
  const safeError = (e: unknown) =>
    e instanceof Error &&
    /^(TRUST|PROJECT|MCP|POSTMAN|GIT)_[A-Z0-9_]+$/.test(e.message)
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
      if (req.method === "GET" && url.pathname === "/api/state") {
        verifiedAccounts = options.accounts
          ? await options.accounts().catch(() => [])
          : [];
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
          accounts: verifiedAccounts,
          oracle_profiles: options.oracleProfiles
            ? await options.oracleProfiles()
            : [],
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
