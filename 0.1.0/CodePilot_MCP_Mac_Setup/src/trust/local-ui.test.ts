import { execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTrustUi,readRuntimeAutoUpdateStatus } from "./local-ui.js";
import { LocalOwnerVerifier } from "./owner.js";
import { centralTrust } from "./manager.js";
import {
  approveProjectRegistration,
  requestProjectRegistration,
  requireProjectWriteAccess,
} from "../workspace/registry.js";
async function fixture(
  run: (
    ui: Awaited<ReturnType<typeof startTrustUi>>,
    p: any,
    calls: () => number,
  ) => Promise<void>,
  oracleProfiles?: NonNullable<
    Parameters<typeof startTrustUi>[0]
  >["oracleProfiles"],
) {
  const root = await mkdtemp(join(tmpdir(), "trust-ui-")),
    old = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(root, "data");
  let ui: Awaited<ReturnType<typeof startTrustUi>> | undefined;
  let ownerCalls = 0;
  try {
    await mkdir(join(root, "project"));
    const p = await approveProjectRegistration(
      (await requestProjectRegistration(join(root, "project"))).request_id,
      "read_only",
    );
    ui = await startTrustUi({
      owner: new LocalOwnerVerifier(async () => {
        ownerCalls++;
        return true;
      }),
      accounts: async () => [{ provider: "postman", account_id: "123" }],
      ...(oracleProfiles ? { oracleProfiles } : {}),
    });
    await run(ui, p, () => ownerCalls);
  } finally {
    await ui?.close();
    if (old === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = old;
    await rm(root, { recursive: true, force: true });
  }
}
function headers(ui: Awaited<ReturnType<typeof startTrustUi>>) {
  return {
    Authorization:
      "Bearer " +
      (new URL(ui.url).searchParams.get("session") ??
        new URL(ui.url).hash.slice(1)),
    Origin: ui.origin,
    "Content-Type": "application/json",
  };
}
test("trusted local UI rejects missing token, foreign origins, rebinding and unreviewed expansion", () =>
  fixture(async (ui, p, calls) => {
    const page = await fetch(ui.origin);
    assert.match(
      page.headers.get("content-security-policy") ?? "",
      /frame-ancestors 'none'/,
    );
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.ok(!(await page.text()).includes(p.canonical_root));
    assert.equal((await fetch(ui.origin + "/api/state")).status, 403);
    assert.equal(
      (
        await fetch(ui.origin + "/api/state", {
          headers: { ...headers(ui), Origin: "https://foreign.invalid" },
        })
      ).status,
      403,
    );
    assert.equal(
      await new Promise<number>((resolve, reject) => {
        const r = httpRequest(
          ui.origin + "/api/state",
          { headers: { ...headers(ui), Host: "foreign.invalid" } },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        r.once("error", reject);
        r.end();
      }),
      403,
    );
    const state = await fetch(ui.origin + "/api/state", {
      headers: headers(ui),
    });
    assert.equal(state.status, 200);
    const response = await fetch(ui.origin + "/api/enable", {
      method: "POST",
      headers: headers(ui),
      body: JSON.stringify({
        project_ids: [p.project_id],
        postman_accounts: ["123"],
        native_terminal: true,
      }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /TRUST_SCOPE_REVIEW_REQUIRED/);
    assert.equal(calls(), 0);
    assert.equal(centralTrust.query().mode, "restricted");
  }));
test("local UI native-owner fixture activation creates one persistent grant and no per-tool auth prompts", () =>
  fixture(async (ui, p, calls) => {
    await fetch(ui.origin + "/api/state", { headers: headers(ui) });
    const selection = {
      project_ids: [p.project_id],
      postman_accounts: ["123"],
      native_terminal: true,
    };
    const preview = (await (
      await fetch(ui.origin + "/api/preview", {
        method: "POST",
        headers: headers(ui),
        body: JSON.stringify(selection),
      })
    ).json()) as any;
    assert.ok(preview.scope_digest);
    const enabled = await fetch(ui.origin + "/api/enable", {
      method: "POST",
      headers: headers(ui),
      body: JSON.stringify({
        ...selection,
        scope_digest: preview.scope_digest,
      }),
    });
    assert.equal(enabled.status, 200, await enabled.text());
    assert.equal(calls(), 1);
    assert.equal(
      (await requireProjectWriteAccess(p.project_id)).access_mode,
      "read_write",
    );
    for (const domain of [
      "postman",
      "git",
      "terminal",
      "computer_use",
    ] as const)
      assert.equal(
        centralTrust.decision({
          project: p,
          domain,
          operation: "fixture_write",
          effect: "write",
          ...(domain === "postman" ? { account_id: "123" } : {}),
        }).decision,
        "allow",
      );
    assert.equal(calls(), 1);
    const revoked = await fetch(ui.origin + "/api/revoke", {
      method: "POST",
      headers: headers(ui),
      body: "{}",
    });
    assert.equal(revoked.status, 200);
    assert.equal(centralTrust.query().mode, "restricted");
    assert.equal(calls(), 1);
  }));

test("stale registered roots are visibly unavailable and cannot be included in a grant", () =>
  fixture(async (ui, p, calls) => {
    await rm(p.canonical_root, { recursive: true, force: true });
    const state = (await (
      await fetch(ui.origin + "/api/state", { headers: headers(ui) })
    ).json()) as any;
    assert.equal(
      state.projects.find((v: any) => v.project_id === p.project_id).available,
      false,
    );
    const response = await fetch(ui.origin + "/api/preview", {
      method: "POST",
      headers: headers(ui),
      body: JSON.stringify({
        project_ids: [p.project_id],
        postman_accounts: [],
        native_terminal: true,
      }),
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /TRUST_PROJECT_UNAVAILABLE/);
    assert.equal(calls(), 0);
    assert.equal(centralTrust.query().mode, "restricted");
  }));

const oracleIdentity = {
  user: "FIXTURE_USER",
  database: "FIXTURE_DB",
  service: "FIXTURE_SERVICE",
};
const oracleInventory = (identity: typeof oracleIdentity | null) => [
  {
    profile_digest: "a".repeat(64),
    connection_name: "OracleFixture",
    identity,
    available: true,
    connection_ready: identity !== null,
    error_code: identity ? null : "ORACLE_SQLCL_ERROR",
  },
];
test("local owner review persists an exact Oracle profile and account in the shared grant", () =>
  fixture(
    async (ui, p, calls) => {
      await fetch(ui.origin + "/api/state", { headers: headers(ui) });
      const selection = {
        project_ids: [p.project_id],
        postman_accounts: [],
        oracle_profiles: ["a".repeat(64)],
        native_terminal: false,
      };
      const preview = (await (
        await fetch(ui.origin + "/api/preview", {
          method: "POST",
          headers: headers(ui),
          body: JSON.stringify(selection),
        })
      ).json()) as any;
      assert.deepEqual(
        preview.scope.oracle_connections[0].identity,
        oracleIdentity,
      );
      const enabled = await fetch(ui.origin + "/api/enable", {
        method: "POST",
        headers: headers(ui),
        body: JSON.stringify({
          ...selection,
          scope_digest: preview.scope_digest,
        }),
      });
      assert.equal(enabled.status, 200, await enabled.text());
      assert.equal(calls(), 1);
      assert.equal(
        centralTrust.decision({
          project: p,
          domain: "oracle",
          operation: "run_readonly_query",
          effect: "observe",
          oracle: { profile_digest: "a".repeat(64), requires_database: true },
        }).decision,
        "allow",
      );
    },
    async () => oracleInventory(oracleIdentity),
  ));
test("Oracle identity changes after review cannot silently expand a Full Trust scope", () => {
  let identity = oracleIdentity;
  return fixture(
    async (ui, p, calls) => {
      await fetch(ui.origin + "/api/state", { headers: headers(ui) });
      const selection = {
        project_ids: [p.project_id],
        postman_accounts: [],
        oracle_profiles: ["a".repeat(64)],
        native_terminal: false,
      };
      const preview = (await (
        await fetch(ui.origin + "/api/preview", {
          method: "POST",
          headers: headers(ui),
          body: JSON.stringify(selection),
        })
      ).json()) as any;
      identity = { ...oracleIdentity, user: "OTHER_USER" };
      const enabled = await fetch(ui.origin + "/api/enable", {
        method: "POST",
        headers: headers(ui),
        body: JSON.stringify({
          ...selection,
          scope_digest: preview.scope_digest,
        }),
      });
      assert.equal(enabled.status, 400);
      assert.match(await enabled.text(), /TRUST_SCOPE_CHANGED/);
      assert.equal(calls(), 0);
      assert.equal(centralTrust.query().mode, "restricted");
    },
    async () => oracleInventory(identity),
  );
});

test("global scope preview and one native owner authentication are required before all-project authorization",()=>fixture(async(ui,p,calls)=>{
 const selection={global:true,project_ids:[],postman_accounts:[],native_terminal:true};
 const send=(path:string,body:unknown)=>fetch(ui.origin+"/api/"+path,{method:"POST",headers:headers(ui),body:JSON.stringify(body)});
 assert.equal((await send("enable",selection)).status,400);
 assert.equal(calls(),0);
 const preview=await (await send("preview",selection)).json() as any;
 assert.equal(preview.scope.global,true);
 assert.equal(preview.scope.terminal,"native_commands");
 const response=await send("enable",{...selection,scope_digest:preview.scope_digest});
 assert.equal(response.status,200);
 assert.equal(calls(),1);
 for(const domain of ["postman","adapter","oracle"] as const)
  assert.equal(centralTrust.decision({project:p,domain,operation:"fixture",effect:"observe",...(domain==="postman"?{account_id:"987"}:{}),...(domain==="adapter"?{adapter:{id:"new",digest:"a".repeat(64)}}:{}),...(domain==="oracle"?{oracle:{profile_digest:"b".repeat(64),requires_database:true}}:{})}).decision,"allow");
 await send("revoke",{});
 assert.equal(centralTrust.query().grant,null);
}));

test("historical review uses local authenticated UI, redacted result, native owner and single-use decision",()=>fixture(async(ui,p,calls)=>{
 const root=p.canonical_root,path="settings.yaml",field=["pass","word"].join(""),value=["gA9","vJ4","mQ6","pF3"].join("");
 const git=(...args:string[])=>execFileSync("git",["-C",root,...args],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
 git("init","-b","main");git("config","user.name","Fixture");git("config","user.email","fixture@example.test");
 await writeFile(join(root,path),field+": "+value+"\n");git("add","--",path);git("commit","-m","fixture");
 await writeFile(join(root,path),"enabled: true\n");
 const before=git("status","--porcelain"),head=git("rev-parse","HEAD");
 const post=async(route:string,input:unknown,authorized=true)=>fetch(ui.origin+"/api/secret-review/"+route,{method:"POST",headers:authorized?headers(ui):{"Content-Type":"application/json",Origin:ui.origin},body:JSON.stringify(input)});
 const selection={project_id:p.project_id,repository_path:".",path};
 assert.equal((await post("preview",selection,false)).status,403);
 const preview=await post("preview",selection);assert.equal(preview.status,200);
 const raw=await preview.text();assert.equal(raw.includes(value),false);
 const review=JSON.parse(raw);assert.equal(review.review.review.scope,"HISTORICAL_ONLY");assert.equal(review.write_authorized,false);
 const decision={review_id:review.review_id,disposition:"CONFIRMED_TEST_FIXTURE"};
 const response=await post("decide",decision);assert.equal(response.status,200);
 const receipt=await response.json() as any;assert.equal(receipt.receipt.owner_authenticated,true);assert.equal(receipt.receipt.write_authorized,false);
 assert.equal(calls(),1);assert.equal((await post("decide",decision)).status,400);
 assert.equal(git("status","--porcelain"),before);assert.equal(git("rev-parse","HEAD"),head);
 const next=await (await post("preview",selection)).json() as any;
 await writeFile(join(root,path),"enabled: false\n");
 const changed=await post("decide",{...decision,review_id:next.review_id});
 assert.equal(changed.status,400);assert.match(await changed.text(),/GIT_REMEDIATION_CONTENT_CHANGED/);assert.equal(calls(),1);
}));

test("core and policy reads do not wait for provider discovery; services still require a valid local session", () => {
  let calls = 0;
  let resolveDiscovery!: (value: []) => void;
  const gate = new Promise<[]>(resolve => { resolveDiscovery = resolve; });
  return fixture(async (ui,p,ownerCalls) => {
    const read = (path:string) => fetch(ui.origin + "/api/" + path, { headers: headers(ui), signal: AbortSignal.timeout(5000) });
    try {
      const core = await read("state?view=core");
      assert.equal(core.status,200);
      const state = await core.json() as any;
      assert.equal(state.projects[0].project_id,p.project_id);
      assert.equal(calls,0);
      assert.equal((await fetch(ui.origin+"/api/services")).status,403);
      const services = read("services");
      const policy = await read("policies");
      assert.equal(policy.status,200);
      assert.equal((await policy.json() as any).projects.length,1);
      resolveDiscovery([]);
      const result = await services;
      assert.equal(result.status,200);
      assert.equal((await result.json() as any).accounts.length,1);
      assert.equal(calls,1);
      assert.equal(ownerCalls(),0);
    } finally { resolveDiscovery([]); }
  }, async () => { calls++; return gate; });
});

test("owner policy UI loads registered projects and requires local proof for persisted supplemental settings", () =>
  fixture(async (ui,p,calls) => {
    const get=async()=>await (await fetch(ui.origin+"/api/policies",{headers:headers(ui)})).json() as any;
    const post=async(body:unknown)=>await fetch(ui.origin+"/api/policies/update",{method:"POST",headers:headers(ui),body:JSON.stringify(body)});
    assert.equal((await fetch(ui.origin+"/api/policies")).status,403);
    const initial=await get();
    assert.equal(initial.projects.length,1);
    assert.equal(initial.projects[0].project_id,p.project_id);
    assert.equal(initial.projects[0].name,p.root_name);
    assert.equal(initial.projects[0].effective_access,"read_only");
    assert.equal(initial.projects[0].optionalRepositoryAudit.enabled,false);
    assert.equal(initial.security_revision,0);
    assert.equal(calls(),0);
    const missing=await post({domain:"security",expectedRevision:0,change:{scope:"project",projectId:"p_unknown",mode:"enabled"}});
    assert.equal(missing.status,400);assert.equal(calls(),0);
    const change={domain:"security",expectedRevision:0,change:{scope:"project",projectId:p.project_id,mode:"enabled"}};
    const result=await post(change);
    assert.equal(result.status,200,await result.text());assert.equal(calls(),1);
    const after=await get();
    assert.equal(after.security_revision,1);
    assert.equal(after.projects[0].optionalRepositoryAudit.enabled,true);
    assert.equal(after.projects[0].optionalRepositoryAudit.source,"project");
    assert.equal(after.security_audit.length,1);
    assert.equal(after.trust.revision,initial.trust.revision);
    assert.equal((await post(change)).status,400);assert.equal(calls(),1);
    const development=await post({domain:"development",expectedRevision:0,change:{scope:"global",check:"lint",enabled:true}});
    assert.equal(development.status,200,await development.text());assert.equal(calls(),2);
    const final=await get();
    assert.equal(final.development_revision,1);
    assert.equal(final.projects[0].development.checks.lint.enabled,true);
    assert.equal(final.projects[0].development.checks.lint.source,"global");
    assert.equal(final.trust.revision,initial.trust.revision);
  }));

test("Windows runtime status exposes only bounded metadata",{skip:process.platform!=="win32"},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"runtime-status-"));
 try{
  assert.deepEqual(await readRuntimeAutoUpdateStatus(dir),{state:"NO_STATUS"});
  const file=join(dir,"runtime-auto-update-status.json");
  await writeFile(file,JSON.stringify({state:"BLOCKED",code:"AUTO_UPDATE_SUPERVISOR_ALREADY_ACTIVE",observed_at_ms:Date.now(),ssh_identity:"private-path",token:"private"}));
  const v=await readRuntimeAutoUpdateStatus(dir);
  assert.equal(v.state,"BLOCKED");assert.match(v.code??"",/ALREADY_ACTIVE/);
  assert.equal(Object.hasOwn(v,"token"),false);assert.equal(Object.hasOwn(v,"ssh_identity"),false);
  await writeFile(file,JSON.stringify({state:"UPDATE_ROLLED_BACK",code:"AUTO_UPDATE_ROLLED_BACK",observed_at_ms:Date.now(),ssh_identity:"private-path",token:"private"}));
  const rb=await readRuntimeAutoUpdateStatus(dir);
  assert.equal(rb.state,"UPDATE_ROLLED_BACK");assert.equal(rb.code,"AUTO_UPDATE_ROLLED_BACK");
  assert.equal(Object.hasOwn(rb,"token"),false);assert.equal(Object.hasOwn(rb,"ssh_identity"),false);
  await writeFile(file,JSON.stringify({state:"invalid",code:"secret"}));
  assert.deepEqual(await readRuntimeAutoUpdateStatus(dir),{state:"STATUS_UNAVAILABLE"});
 }finally{await rm(dir,{recursive:true,force:true});}
});
