import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import {
  approveProjectRegistration,
  requestProjectRegistration,
  setProjectTrustedMode,
} from "./workspace/registry.js";
import { centralTrust } from "./trust/manager.js";
import { LocalOwnerVerifier } from "./trust/owner.js";
import { distinctResult } from "./approval-ui-stability.js";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { ProtocolDiagnosticTransport, type ProtocolDiagnostic } from "./mcp-protocol-diagnostics.js";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function fixture(
  mode: "full" | "global" | "restricted" | "routine",
  run: (client: Client, p: any, root: string) => Promise<void>,
  terminal: "registered_commands" | "native_commands" = "registered_commands",
) {
  const temp = await mkdtemp(join(tmpdir(), "codepilot-ui-routing-")),
    old = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(temp, "data");
  let client: Client | undefined;
  try {
    const root = join(await realpath(temp), "project");
    await mkdir(root);
    await writeFile(join(root, "patch.txt"), "before\n");
    await writeFile(join(root, "changes.txt"), "before\n");
    const p = await approveProjectRegistration(
      (await requestProjectRegistration(root)).request_id,
      mode === "full" ? "read_only" : "read_write",
    );
    if (mode === "full" || mode === "global") {
      // Simulated owner presence ONLY for this disposable controller/SQLite DB.
      await centralTrust.enableFull(
        {
          ...(mode==="global"?{global:true}:{}),
          projects: [
            {
              project_id: p.project_id,
              canonical_root: p.canonical_root,
              approval_id: p.approval_id,
            },
          ],
          postman_accounts: [],
          adapters: [],
          terminal:mode==="global"?"native_commands":terminal,
          browser_origins: "*",
          desktop_apps: "*",
        },
        await new LocalOwnerVerifier(async () => true).verify(),
      );
    } else if (mode === "routine")
      await setProjectTrustedMode(p.project_id, true);
    client = new Client({ name: "approval-routing-regression", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/index.js")],
      env: {
        ...getDefaultEnvironment(),
        CODEPILOT_DATA_DIR: process.env.CODEPILOT_DATA_DIR!,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    await client.connect(transport);
    await run(client, p, root);
  } finally {
    await client?.close();
    if (old === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = old;
    await rm(temp, { recursive: true, force: true });
  }
}
async function call(c: Client, name: string, args: any) {
  const r = await c.callTool({ name, arguments: args });
  assert.ok(!r.isError, JSON.stringify(r));
  return r.structuredContent as any;
}
const previews = (p: string) => [
  {
    tool: "code_patch",
    args: {
      project_id: p,
      action: "preview",
      path: "patch.txt",
      expected_file_hash: hash("before\n"),
      search_text: "before",
      replacement_text: "after",
    },
  },
  {
    tool: "code_change_set",
    args: {
      project_id: p,
      action: "preview",
      operations: [
        {
          kind: "update",
          path: "changes.txt",
          expected_file_hash: hash("before\n"),
          content: "after\n",
        },
      ],
    },
  },
];
function noIframe(tool: any) {
  assert.equal(tool._meta?.ui?.resourceUri, undefined, tool.name);
  assert.equal(tool._meta?.["ui/resourceUri"], undefined, tool.name);
  assert.equal(tool._meta?.["openai/outputTemplate"], undefined, tool.name);
}
test("Full Trust advertises no data-tool iframe and routes preview directly to apply", () =>
  fixture("full", async (c, p, root) => {
    const { tools } = await c.listTools();
    const show = [
      "change_approval_show",
      "workspace_approval_show",
      "postman_approval_show",
      "git_approval_show",
    ];
    assert.deepEqual(
      tools
        .filter(
          (t) =>
            (t._meta?.ui as any)?.resourceUri || t._meta?.["ui/resourceUri"],
        )
        .map((t) => t.name)
        .sort(),
      show.sort(),
    );
    for (const name of [
      "code_patch",
      "code_change_set",
      "workspace_register",
      "postman_write",
      "git_manage",
    ]) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool);
      noIframe(tool);
    }
    const registration = await call(c, "workspace_register", {
      root_path: root,
    });
    assert.equal(registration.status, "approved");
    assert.equal(registration.ui.required, false);
    assert.equal(registration.next_action, undefined);
    for (const preview of previews(p.project_id)) {
      const data = await call(c, preview.tool, preview.args);
      assert.equal(data.status, "previewed");
      assert.equal(data.data.status, "previewed");
      assert.equal(data.ui.required, false);
      assert.equal(data.approval_mode, "full_trust");
      assert.equal(data.next_action.tool, preview.tool);
      assert.equal(data.next_action.arguments.action, "apply");
      assert.equal(
        await readFile(
          join(
            root,
            preview.tool === "code_patch" ? "patch.txt" : "changes.txt",
          ),
          "utf8",
        ),
        "before\n",
      );
      const applied = await call(
        c,
        data.next_action.tool,
        data.next_action.arguments,
      );
      assert.equal(applied.status, "applied");
      assert.equal(applied.ui.required, false);
    }
    assert.equal(await readFile(join(root, "patch.txt"), "utf8"), "after\n");
    assert.equal(await readFile(join(root, "changes.txt"), "utf8"), "after\n");
    const rejected = await c.callTool({
      name: "code_change_set",
      arguments: {
        project_id: p.project_id,
        action: "preview",
        operations: [
          {
            kind: "update",
            path: "changes.txt",
            expected_file_hash: hash("before\n"),
            content: "stale\n",
          },
        ],
      },
    });
    assert.equal(rejected.isError, true);
    assert.equal((rejected.structuredContent as any).ui.required, false);
    assert.equal((rejected.structuredContent as any).next_action, undefined);
  }));
test("Fresh MCP client starts and uses an authorized session without a trust status preflight", () =>
  fixture("full", async (c, p) => {
    const { tools } = await c.listTools();
    for (const name of ["computer_session", "computer_shell", "hello", "code_patch", "code_change_set"]) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool?.description, name);
      assert.doesNotMatch(tool.description, /(?:Query|Read) trust_manage status(?: first|,| and)/i);
    }
    const session = await call(c, "computer_session", {
      action: "start", project_id: p.project_id, mode: "interactive", scope: {},
    });
    assert.equal(session.authorization, "central_full_trust");
    const args = {
      project_id: p.project_id, session_id: session.session_id,
      command: process.execPath, args: ["--version"],
    };
    try {
      assert.equal((await call(c, "computer_shell", args)).exit_code, 0);
      await call(c, "trust_manage", { action: "revoke" });
      const denied = await c.callTool({ name: "computer_shell", arguments: args });
      assert.equal(denied.isError, true);
    } finally {
      await c.callTool({ name: "computer_session", arguments: {
        action: "stop", project_id: p.project_id, session_id: session.session_id,
      } });
    }
  }, "native_commands"));

test("Full Trust routes user-requested writes outside project roots to the existing native Terminal grant", () =>
  fixture("full", async (c, p, root) => {
    const outside = join(root, "..", "outside project");
    await mkdir(outside);
    const destination = join(outside, "sample.txt");
    const registration = await c.callTool({
      name: "workspace_register",
      arguments: { root_path: outside },
    });
    assert.equal(registration.isError, true);
    const rejected = registration.structuredContent as any;
    assert.equal(rejected.error.code, "TRUST_SCOPE_UPDATE_LOCAL_UI_REQUIRED");
    const alternative = rejected.file_write_alternative;
    assert.deepEqual(alternative.next_action, {
      tool: "trust_manage",
      arguments: { action: "status" },
    });
    assert.match(alternative.message, /scope=\{\}.*computer_shell.*absolute path/);
    const trust = await call(c, alternative.next_action.tool, alternative.next_action.arguments);
    assert.equal(trust.data.grant.scope.terminal, "native_commands");

    const preview = await c.callTool({
      name: "code_change_set",
      arguments: {
        project_id: p.project_id,
        action: "preview",
        operations: [{ kind: "create", path: destination, content: "fixture\n" }],
      },
    });
    assert.equal(preview.isError, true);
    assert.deepEqual((preview.structuredContent as any).file_write_alternative, alternative);
    await assert.rejects(readFile(destination), { code: "ENOENT" });

    const session = await call(c, "computer_session", {
      action: "start", project_id: p.project_id, mode: "interactive", scope: {},
    });
    assert.equal(session.authorization, "central_full_trust");
    assert.deepEqual(session.scope.origins, []);
    assert.deepEqual(session.scope.desktop, []);
    try {
      const result = await call(c, "computer_shell", {
        project_id: p.project_id,
        session_id: session.session_id,
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'fixture\\n')", destination],
      });
      assert.equal(result.exit_code, 0);
      assert.equal(await readFile(destination, "utf8"), "fixture\n");
    } finally {
      await call(c, "computer_session", {
        action: "stop", project_id: p.project_id, session_id: session.session_id,
      });
    }
  }, "native_commands"));

test("Full Trust with registered commands does not offer native Terminal file writes", () =>
  fixture("full", async (c, _p, root) => {
    const outside = join(root, "..", "outside");
    await mkdir(outside);
    const registration = await c.callTool({
      name: "workspace_register",
      arguments: { root_path: outside },
    });
    assert.equal(registration.isError, true);
    assert.equal((registration.structuredContent as any).file_write_alternative, undefined);
  }));

test("Restricted preview explicitly routes to a show-only card and App decisions remain functional", () =>
  fixture("restricted", async (c, p, root) => {
    const { tools } = await c.listTools();
    for (const name of ["code_patch", "code_change_set", "workspace_register"])
      noIframe(tools.find((t) => t.name === name));
    const directory = join(root, "unregistered");
    await mkdir(directory);
    const registration = await call(c, "workspace_register", {
      root_path: directory,
    });
    assert.equal(registration.ui.required, true);
    assert.equal(registration.next_action.tool, "workspace_approval_show");
    assert.equal(registration.file_write_alternative, undefined);
    const workspaceCard = await call(
      c,
      registration.next_action.tool,
      registration.next_action.arguments,
    );
    assert.equal(workspaceCard.status, "pending_approval");
    for (const [i, preview] of previews(p.project_id).entries()) {
      const data = await call(c, preview.tool, preview.args);
      assert.equal(data.status, "pending_approval");
      assert.equal(data.ui.required, true);
      assert.equal(data.next_action.tool, "change_approval_show");
      const card = await call(
        c,
        data.next_action.tool,
        data.next_action.arguments,
      );
      assert.match(card.data.diff, /before/);
      assert.match(card.data.diff, /after/);
      const result = await call(c, "code_change_set_decide", {
        proposal_kind: i === 0 ? "patch" : "changes",
        proposal_id: data.data.proposal_id,
        decision: i === 0 ? "deny" : "approve",
      });
      assert.equal(result.status, i === 0 ? "denied" : "applied");
    }
    assert.equal(await readFile(join(root, "patch.txt"), "utf8"), "before\n");
    assert.equal(await readFile(join(root, "changes.txt"), "utf8"), "after\n");
  }));
test("Restricted workspace routine permission also avoids unnecessary approval UI", () =>
  fixture("routine", async (c, p) => {
    for (const preview of previews(p.project_id)) {
      const data = await call(c, preview.tool, preview.args);
      assert.equal(data.status, "previewed");
      assert.equal(data.ui.required, false);
      assert.equal(data.approval_mode, "restricted_workspace");
      assert.equal(data.next_action.tool, preview.tool);
    }
  }));
test("a cached legacy card hides approval controls for already authorized, applied or failed results", async () => {
  const elements = new Map<string, any>();
  for (const id of ["#title", "#summary", "#files", "#diff", "#status"])
    elements.set(id, { textContent: "", replaceChildren() {}, append() {} });
  const buttons = [
    { disabled: true, hidden: false, addEventListener() {} },
    { disabled: true, hidden: false, addEventListener() {} },
  ];
  let card: any;
  class MockApp {
    constructor() {
      card = this;
    }
  }
  const source = await readFile("src/change-approval-ui.ts", "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  runInNewContext(js, {
    exports: {},
    require: (id: string) =>
      id === "@modelcontextprotocol/ext-apps"
        ? { App: MockApp }
        : { distinctResult, connectApprovalCard: async () => {} },
    document: {
      querySelector: (id: string) => elements.get(id),
      querySelectorAll: () => buttons,
      createElement: () => ({ textContent: "" }),
    },
  });
  for (const status of ["previewed", "applied", "rejected"]) {
    card.ontoolresult({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: status !== "rejected",
            status,
            ui: { required: false },
            data: { proposal_id: "changes_example", diff: "fixture diff" },
            error:
              status === "rejected" ? { code: "STALE_FILE_HASH" } : undefined,
          }),
        },
      ],
    });
    assert.ok(buttons.every((b) => b.hidden && b.disabled));
    assert.doesNotMatch(elements.get("#status").textContent, /請.*核准/);
  }
  card.ontoolresult({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          status: "pending_approval",
          data: {
            proposal_id: "patch_example",
            project_id: "p",
            diff: "fixture diff",
          },
        }),
      },
    ],
  });
  assert.ok(buttons.every((b) => !b.hidden && !b.disabled));
  assert.match(elements.get("#status").textContent, /核准/);
});

test("Global Full Trust automatically registers new canonical roots via real MCP and revoke denies unapproved roots",()=>
 fixture("global",async(c,p,root)=>{
  const child=join(root,"child"),outside=join(root,"..","outside");
  await mkdir(child);await mkdir(outside);
  await writeFile(join(outside,"sample.txt"),"fixture");
  const registrations=await Promise.all([child,outside,outside].map(root_path=>call(c,"workspace_register",{root_path})));
  for(const r of registrations){assert.equal(r.status,"approved");assert.equal(r.ui.required,false);assert.equal(r.data.access_mode,"read_write");}
  assert.equal(registrations[1].data.project_id,registrations[2].data.project_id);
  const id=registrations[1].data.project_id;
  assert.equal((await call(c,"file_read",{project_id:id,path:"sample.txt"})).ok,true);
  await call(c,"trust_manage",{action:"revoke"});
  const denied=await c.callTool({name:"file_read",arguments:{project_id:id,path:"sample.txt"}});
  assert.equal(denied.isError,true);
 }));


test("native Terminal stdin preserves UTF-8, newline, EOF and optional output suppression", () =>
  fixture("global", async (c, p) => {
    const session = await call(c, "computer_session", { action: "start", project_id: p.project_id, mode: "interactive", scope: {} });
    const base = { project_id: p.project_id, session_id: session.session_id, command: process.execPath,
      args: ["-e", "let b=[];process.stdin.on('data',x=>b.push(x));process.stdin.on('end',()=>process.stdout.write(Buffer.concat(b)))"] };
    const sample = "繁體中文\r\nHello\n第二行";
    const result = await call(c, "computer_shell", { ...base, stdin: sample });
    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, sample);
    const empty = await call(c, "computer_shell", { ...base, stdin: "" });
    assert.equal(empty.stdout, "");
    const silent = await call(c, "computer_shell", { ...base, stdin: sample, output_mode: "status_only" });
    assert.deepEqual(silent, {exit_code:0,output_suppressed:true});
    const denied = await c.callTool({ name: "computer_shell", arguments: { ...base, stdin: "中".repeat(22000) } });
    assert.equal((denied.structuredContent as any).error.code, "MCP_SHELL_STDIN_INVALID");
    const sensitive = ["ghp", "_", "A".repeat(36)].join("");
    const blocked = await c.callTool({ name: "computer_shell", arguments: { ...base, stdin: sensitive } });
    assert.equal((blocked.structuredContent as any).error.code, "MCP_SHELL_STDIN_CREDENTIAL_DENIED");
    assert.ok(!JSON.stringify(blocked).includes(sensitive));
    const registered = await c.callTool({ name: "computer_shell", arguments: { project_id:p.project_id, session_id:session.session_id,command_id:"node-version",stdin:"hello" } });
    assert.equal((registered.structuredContent as any).error.code, "MCP_SHELL_REGISTERED_STDIN_DENIED");
    await call(c,"computer_session",{action:"stop",project_id:p.project_id,session_id:session.session_id});
    const revoked = await c.callTool({name:"computer_shell",arguments:{...base,stdin:sample}});
    assert.equal((revoked.structuredContent as any).error.code,"MCP_SESSION_REVOKED_OR_EXPIRED");
  }));

test("registered-only trust cannot acquire native stdin", () =>
  fixture("full", async (c,p) => {
    const session=await call(c,"computer_session",{action:"start",project_id:p.project_id,mode:"interactive",scope:{}});
    const r=await c.callTool({name:"computer_shell",arguments:{project_id:p.project_id,session_id:session.session_id,command:process.execPath,args:["-e","process.exit(0)"],stdin:"fixture"}});
    assert.equal((r.structuredContent as any).error.code,"TRUST_NATIVE_TERMINAL_NOT_GRANTED");
  }));

test("STDIN contents are not included in protocol diagnostics", async () => {
  const [raw, peer] = InMemoryTransport.createLinkedPair();
  const events: ProtocolDiagnostic[] = [];
  const transport = new ProtocolDiagnosticTransport(raw, event => events.push(event));
  await transport.start();
  await peer.start();
  try {
    await peer.send({jsonrpc:"2.0",id:7,method:"tools/call",params:{name:"computer_shell",arguments:{stdin:"stdin-fixture-content"}}});
    assert.ok(events.some(event => event.method === "tools/call"));
    assert.doesNotMatch(JSON.stringify(events), /stdin-fixture-content/);
  } finally { await transport.close(); await peer.close(); }
});
