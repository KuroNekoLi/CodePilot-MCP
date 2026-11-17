import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  readdir,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import {
  requestProjectRegistration,
  approveProjectRegistration,
} from "../workspace/registry.js";
import { centralTrust, currentTrustSignal } from "../trust/manager.js";
import { LocalOwnerVerifier } from "../trust/owner.js";
import { oracleProfile, callOracleWorker } from "./profile.js";
import { runOracleOperation, prepareOracleApproval } from "./service.js";
import { packOracleResult, readOracleResult } from "./results.js";
const python = resolve("../../tools/oracle-knowledge-mcp/.venv/bin/python");
const enabled = { skip: !existsSync(python) };
const identity = {
  user: "FIXTURE_USER",
  database: "FIXTURE_DB",
  service: "FIXTURE_SERVICE",
};
const owner = () => new LocalOwnerVerifier(async () => true).verify();
async function fixture(
  run: (f: any) => Promise<void>,
  mode: "full" | "restricted" | "missing" | "catalog" = "full",
) {
  const temp = await mkdtemp(join(tmpdir(), "codepilot-oracle-")),
    keys = [
      "CODEPILOT_DATA_DIR",
      "CODEPILOT_ORACLE_PYTHON",
      "CODEPILOT_ORACLE_SQLCL_BIN",
      "CODEPILOT_ORACLE_CONNECTION_NAME",
      "CODEPILOT_ORACLE_CATALOG_FILE",
    ],
    before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.CODEPILOT_DATA_DIR = join(temp, "data");
    process.env.CODEPILOT_ORACLE_CATALOG_FILE = join(temp, "catalog.sqlite3");
    process.env.CODEPILOT_ORACLE_CONNECTION_NAME = "OracleFixture";
    process.env.CODEPILOT_ORACLE_PYTHON = python;
    const state = join(temp, "sqlcl-state.json"),
      calls = join(temp, "sqlcl-requests.jsonl");
    await writeFile(state, JSON.stringify({ identity, rows: 3, slow: false }));
    const fake = join(temp, "sqlcl");
    process.env.CODEPILOT_ORACLE_SQLCL_BIN = fake;
    await writeFile(
      fake,
      `#!${python}\nimport sys,json,re,time\nfrom pathlib import Path\nstate=json.loads(Path(${JSON.stringify(state)}).read_text())\nscript=sys.stdin.read()\nwith Path(${JSON.stringify(calls)}).open('a') as f: f.write(json.dumps({'argv':sys.argv[1:],'script':script})+'\\n')\ndef output(items): print(json.dumps({'results':[{'items':items}]}))\nif 'AS SESSION_USER' in script:\n output([{'session_user':state['identity']['user'],'db_unique_name':state['identity']['database'],'service_name':state['identity']['service']}]);sys.exit(0)\nif 'CODEPILOT_IDENTITY_CHECK' not in script:\n print('SP2-0001 missing guard');sys.exit(1)\nfor key,param in [('user','SESSION_USER'),('database','DB_UNIQUE_NAME'),('service','SERVICE_NAME')]:\n literal=state['identity'][key].replace(\"'\",\"''\")\n if \"SYS_CONTEXT('USERENV','\"+param+\"')='\"+literal+\"'\" not in script:\n  print('ORA-01476 identity mismatch');sys.exit(1)\noutput([{'codepilot_identity_check':1}])\nif 'CODEPILOT_DIVIDE' in script:\n print('ORA-01476 application query divide by zero');sys.exit(1)\nif state.get('slow'): time.sleep(60)\noutput([{'n':i,'value':'fixture '*10} for i in range(state['rows'])])\n`,
      { mode: 0o700 },
    );
    const root = join(temp, "project");
    await mkdir(root);
    const p = await approveProjectRegistration(
      (await requestProjectRegistration(root)).request_id,
      mode === "restricted" ? "read_write" : "read_only",
    );
    const profile = oracleProfile();
    const grant = async (which = "full") =>
      centralTrust.enableFull(
        {
          projects: [
            {
              project_id: p.project_id,
              canonical_root: p.canonical_root,
              approval_id: p.approval_id,
            },
          ],
          oracle_connections:
            which === "missing"
              ? []
              : [
                  {
                    profile_digest: profile.digest,
                    connection_name: profile.connection_name,
                    identity: which === "catalog" ? null : identity,
                  },
                ],
        },
        await owner(),
      );
    if (mode !== "restricted") await grant(mode);
    await run({ p, profile, root, state, calls, temp, grant });
  } finally {
    for (const key of keys)
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    await rm(temp, { recursive: true, force: true });
  }
}
const sql = "SELECT :value AS CODEPILOT_VALUE FROM DUAL";
const run = (
  f: any,
  operation: string,
  args: any = {},
  confirmed = false,
): Promise<any> =>
  runOracleOperation(
    f.p.project_id,
    operation,
    args,
    confirmed
      ? {
          profile_digest: f.profile.digest,
          revision: centralTrust.state().revision,
          identity: null,
        }
      : undefined,
  );
const requests = async (f: any) =>
  readFile(f.calls, "utf8")
    .then((s) =>
      s
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s)),
    )
    .catch(() => []);

test(
  "real Python catalog preserves aliases, versions, audit and deprecation across processes under one Full grant",
  enabled,
  () =>
    fixture(async (f) => {
      const catalog = await run(f, "list_commands");
      assert.ok(
        catalog.data.commands.some((c: any) => c.name === "query_system_codes"),
      );
      const saved = await run(f, "save_query", {
        name: "fixture_query",
        aliases: ["fixture alias"],
        description: "fixture",
        sql_template: "SELECT :value AS VALUE FROM DUAL",
        scope: "personal",
      });
      assert.equal(saved.data.saved, true);
      assert.equal(saved.ui.required, false);
      assert.equal(saved.approval_mode, "full_trust");
      assert.equal(
        (await run(f, "find_query", { phrase: "fixture alias" })).data
          .matches[0].version,
        1,
      );
      await run(f, "update_query", {
        name: "fixture_query",
        aliases: ["fixture alias v2"],
        description: "new version",
        sql_template: "SELECT :value AS VALUE FROM DUAL",
      });
      assert.equal(
        (await run(f, "find_query", { phrase: "fixture alias v2" })).data
          .matches[0].version,
        2,
      );
      const history = await run(f, "query_history", { name: "fixture_query" });
      assert.equal(history.data.versions.length, 2);
      assert.equal(history.data.events.length, 2);
      await run(f, "deprecate_query", { name: "fixture_query" });
      assert.deepEqual(
        (await run(f, "find_query", { phrase: "fixture alias v2" })).data
          .matches,
        [],
      );
      assert.equal(
        (await run(f, "query_history", { name: "fixture_query" })).data.versions
          .length,
        3,
      );
      assert.equal(
        (await requests(f)).length,
        0,
        "catalog operations must not call SQLcl",
      );
    }),
);
test(
  "real Python SELECT parser rejects mutations/multiple statements before native dispatch",
  enabled,
  () =>
    fixture(async (f) => {
      for (const template of [
        "DELETE FROM A",
        "UPDATE A SET B=1",
        "DROP TABLE A",
        "BEGIN NULL; END;",
        "SELECT 1 FROM DUAL; SELECT 2 FROM DUAL",
        "SELECT * INTO X FROM A",
        "SELECT * FROM A FOR UPDATE",
        "SELECT DBMS_LOCK.SLEEP(5) FROM DUAL",
      ]) {
        await assert.rejects(
          run(f, "run_readonly_query", { sql_template: template }),
          /ORACLE_SQL_REJECTED/,
        );
      }
      assert.equal((await requests(f)).length, 0);
    }),
);
test(
  "named values remain SQL literals and cannot become SQLcl line commands or DEFINE substitutions",
  enabled,
  () =>
    fixture(async (f) => {
      const value =
        "quoted'\nHOST touch injected\r\n&native_substitution; DELETE FROM A";
      const result = await run(f, "run_readonly_query", {
        sql_template: sql,
        parameters: { value },
        max_rows: 1,
      });
      assert.equal(
        JSON.parse(result.data.output).results[0].items.length,
        3,
        "max_rows compatibility argument must not cap rows",
      );
      const [{ script, argv }] = await requests(f);
      assert.deepEqual(argv, ["-S", "-L", "-name", "OracleFixture"]);
      assert.match(script, /SET DEFINE OFF/);
      assert.match(script, /CHR\(10\)/);
      assert.ok(!script.split("\n").some((l: string) => l.startsWith("HOST ")));
      assert.match(script, /CODEPILOT_IDENTITY_CHECK/);
      assert.ok(
        script.indexOf("CODEPILOT_IDENTITY_CHECK") <
          script.indexOf(" AS CODEPILOT_VALUE"),
      );
      assert.equal(
        result.data.save_prompt,
        undefined,
        "Full Trust must not relay a legacy permission prompt",
      );
    }),
);
test(
  "changing the principal behind an unchanged named profile cannot inherit database authority",
  enabled,
  () =>
    fixture(async (f) => {
      await writeFile(
        f.state,
        JSON.stringify({
          identity: { ...identity, user: "OTHER_USER" },
          rows: 3,
        }),
      );
      await assert.rejects(
        run(f, "run_readonly_query", { sql_template: "SELECT 1 FROM DUAL" }),
        /ORACLE_IDENTITY_CHANGED/,
      );
      assert.equal((await requests(f)).length, 1);
    }),
);
test(
  "an application ORA-01476 after a successful identity assertion remains a query error",
  enabled,
  () =>
    fixture(async (f) => {
      await assert.rejects(
        run(f, "run_readonly_query", {
          sql_template: "SELECT 1 AS CODEPILOT_DIVIDE FROM DUAL",
        }),
        /ORACLE_SQLCL_ERROR/,
      );
    }),
);
test(
  "new profiles never silently inherit an old Full Trust grant",
  enabled,
  () =>
    fixture(async (f) => {
      await assert.rejects(
        run(f, "run_readonly_query", { sql_template: "SELECT 1 FROM DUAL" }),
        /TRUST_ORACLE_PROFILE_NOT_GRANTED/,
      );
      assert.equal((await requests(f)).length, 0);
    }, "missing"),
);
test(
  "catalog-only offline scope allows persistent catalog but not database execution",
  enabled,
  () =>
    fixture(async (f) => {
      assert.ok((await run(f, "list_commands")).data.commands.length);
      await assert.rejects(
        run(f, "execute_saved_query", { name_or_alias: "query_system_codes" }),
        /TRUST_ORACLE_IDENTITY_UNVERIFIED/,
      );
      assert.equal((await requests(f)).length, 0);
    }, "catalog"),
);
test(
  "Restricted writes need the central approval, not a caller-controlled legacy flag",
  enabled,
  () =>
    fixture(async (f) => {
      const args = {
        name: "fixture_query",
        aliases: ["fixture alias"],
        description: "fixture",
        sql_template: "SELECT 1 FROM DUAL",
      };
      await assert.rejects(
        run(f, "save_query", args),
        /ORACLE_APPROVAL_REQUIRED/,
      );
      assert.equal((await run(f, "save_query", args, true)).data.saved, true);
    }, "restricted"),
);
test(
  "large results preserve all rows in private paged artifacts and revoke invalidates retrieval",
  enabled,
  () =>
    fixture(async (f) => {
      await writeFile(f.state, JSON.stringify({ identity, rows: 7000 }));
      const r = await run(f, "run_readonly_query", {
        sql_template: "SELECT 1 FROM DUAL",
        max_rows: 1,
      });
      assert.equal(r.data.large_result, true);
      let offset = 0,
        text = "";
      do {
        const page = await readOracleResult(
          f.p.project_id,
          r.data.result_id,
          offset,
          64000,
        );
        text += page.chunk;
        offset = page.next_offset;
      } while (offset !== null);
      const original = JSON.parse(text);
      assert.equal(JSON.parse(original.output).results[0].items.length, 7000);
      centralTrust.revoke();
      await assert.rejects(
        readOracleResult(f.p.project_id, r.data.result_id, 0, 64000),
        /TRUST_AUTHORIZATION_CHANGED/,
      );
    }),
);
test(
  "Emergency Stop cancels the owned Python and native SQLcl process group",
  enabled,
  () =>
    fixture(async (f) => {
      await writeFile(
        f.state,
        JSON.stringify({ identity, rows: 1, slow: true }),
      );
      const start = Date.now();
      const operation = centralTrust.instrument(
        "oracle_run_readonly_query",
        () =>
          run(f, "run_readonly_query", { sql_template: "SELECT 1 FROM DUAL" }),
        f.p.project_id,
      );
      const deadline = Date.now() + 5000;
      while (!(await requests(f)).length) {
        if (Date.now() > deadline) throw Error("fake SQLcl did not start");
        await new Promise((r) => setTimeout(r, 50));
      }
      centralTrust.emergencyStop();
      await assert.rejects(
        operation,
        /TRUST_OPERATION_CANCELLED|TRUST_EMERGENCY_STOPPED|TRUST_AUTHORIZATION_CHANGED/,
      );
      assert.ok(Date.now() - start < 7000);
    }),
);
test(
  "fresh real Gateway exposes Oracle tools without iframe or legacy confirmation arguments",
  enabled,
  () =>
    fixture(async (f) => {
      const c = new Client({ name: "oracle-contract", version: "1" });
      const env = {
        ...getDefaultEnvironment(),
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k, v]) =>
              (k === "CODEPILOT_DATA_DIR" ||
                k.startsWith("CODEPILOT_ORACLE_")) &&
              v !== undefined,
          ),
        ),
      } as Record<string, string>;
      const t = new StdioClientTransport({
        command: process.execPath,
        args: [resolve("dist/index.js")],
        env,
        stderr: "pipe",
      });
      t.stderr?.on("data", () => {});
      try {
        await c.connect(t);
        const { tools } = await c.listTools();
        for (const name of [
          "oracle_status",
          "oracle_list_commands",
          "oracle_run_readonly_query",
          "oracle_execute_saved_query",
          "oracle_save_query",
          "oracle_result_read",
        ]) {
          const tool = tools.find((t) => t.name === name);
          assert.ok(tool);
          assert.equal((tool._meta?.ui as any)?.resourceUri, undefined);
          assert.equal(tool._meta?.["ui/resourceUri"], undefined);
        }
        const r = await c.callTool({
          name: "oracle_list_commands",
          arguments: { project_id: f.p.project_id },
        });
        assert.ok(!r.isError);
        assert.equal((r.structuredContent as any).approval_mode, "full_trust");
        const rejected = await c
          .callTool({
            name: "oracle_save_query",
            arguments: {
              project_id: f.p.project_id,
              name: "fixture_query",
              aliases: ["alias"],
              description: "fixture",
              sql_template: "SELECT 1 FROM DUAL",
              user_confirmed: true,
            },
          })
          .catch((e) => e);
        assert.ok(rejected instanceof Error || rejected.isError);
      } finally {
        await c.close();
        await t.close();
      }
    }),
);

test("ambiguous saved aliases never select an arbitrary query", enabled, () =>
  fixture(async (f) => {
    for (const name of ["fixture_one", "fixture_two"])
      await run(f, "save_query", {
        name,
        aliases: ["shared fixture alias"],
        description: "fixture",
        sql_template: "SELECT 1 FROM DUAL",
      });
    await assert.rejects(
      run(f, "execute_saved_query", { name_or_alias: "shared fixture alias" }),
      /ORACLE_QUERY_AMBIGUOUS/,
    );
    assert.equal((await requests(f)).length, 0);
  }),
);
test(
  "control characters in an observed Oracle principal cannot become an approved identity",
  enabled,
  () =>
    fixture(async (f) => {
      await writeFile(
        f.state,
        JSON.stringify({
          identity: { ...identity, user: "BAD\nHOST injected" },
          rows: 1,
        }),
      );
      const r = await callOracleWorker(
        f.profile,
        { operation: "identity" },
        true,
      );
      assert.equal(r.ok, false);
      assert.equal(r.error?.code, "ORACLE_IDENTITY_INVALID");
    }),
);

test(
  "Restricted approval pins the observed account and exact saved query version",
  enabled,
  () =>
    fixture(async (f) => {
      const name = "fixture_query",
        args = {
          name,
          aliases: ["fixture alias"],
          description: "fixture",
          sql_template: "SELECT 1 FROM DUAL",
        };
      await run(f, "save_query", args, true);
      const input = { name_or_alias: "fixture alias" };
      const review = await prepareOracleApproval(
        f.p.project_id,
        "execute_saved_query",
        input,
        f.profile,
        centralTrust.state().revision,
      );
      assert.match(review.message, /FIXTURE_USER/);
      assert.match(review.message, /Saved version 1/);
      await run(
        f,
        "update_query",
        { ...args, sql_template: "SELECT 2 FROM DUAL" },
        true,
      );
      await assert.rejects(
        runOracleOperation(
          f.p.project_id,
          "execute_saved_query",
          input,
          review.approval,
        ),
        /ORACLE_QUERY_CHANGED/,
      );
      assert.ok(
        !(await requests(f)).some((r: any) =>
          r.script.includes("CODEPILOT_IDENTITY_CHECK"),
        ),
      );
    }, "restricted"),
);
