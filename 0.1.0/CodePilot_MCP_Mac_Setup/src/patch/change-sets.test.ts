import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { test } from "node:test";
import {
  approveProjectRegistration,
  requestProjectRegistration,
  setProjectTrustedMode,
} from "../workspace/registry.js";
import {
  applyApprovedChangeSet,
  approveChangeSet,
  previewChangeSet,
  ChangePathConflictError,
  type FileChangeInput,
} from "./change-sets.js";
import { previewCodePatch, approvePatch, applyApprovedPatch } from "./proposals.js";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
async function fixture(run: (id: string, root: string) => Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(), "codepilot-change-set-"));
  const old = process.env.CODEPILOT_DATA_DIR;
  process.env.CODEPILOT_DATA_DIR = join(temp, "data");
  try {
    const root = join(await realpath(temp), "project");
    await mkdir(root);
    await writeFile(join(root, "a.txt"), "original a\n");
    await writeFile(join(root, "b.txt"), "original b\n");
    const project = await approveProjectRegistration(
      (await requestProjectRegistration(root)).request_id,
    );
    await run(project.project_id, root);
  } finally {
    if (old === undefined) delete process.env.CODEPILOT_DATA_DIR;
    else process.env.CODEPILOT_DATA_DIR = old;
    await rm(temp, { recursive: true, force: true });
  }
}
const update = (path = "a.txt"): FileChangeInput => ({
  kind: "update",
  path,
  expected_file_hash: hash(path === "a.txt" ? "original a\n" : "original b\n"),
  content: "changed\n",
});
async function apply(id: string, inputs: FileChangeInput[]) {
  const preview = await previewChangeSet(id, inputs);
  const approval = await approveChangeSet(preview.proposal_id);
  return applyApprovedChangeSet(preview.proposal_id, approval.approval_id);
}
test("a single update does not conflict with its own source/destination", () =>
  fixture(async (id, root) => {
    const preview = await previewChangeSet(id, [update()]);
    assert.equal(preview.files.length, 1);
    assert.match(preview.diff, /-original a/);
    assert.match(preview.diff, /\+changed/);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original a\n");
    const approval = await approveChangeSet(preview.proposal_id);
    await applyApprovedChangeSet(preview.proposal_id, approval.approval_id);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "changed\n");
  }));
test("a single delete does not conflict with its own source/destination", () =>
  fixture(async (id, root) => {
    await apply(id, [
      {
        kind: "delete",
        path: "a.txt",
        expected_file_hash: hash("original a\n"),
      },
    ]);
    await assert.rejects(readFile(join(root, "a.txt")), { code: "ENOENT" });
    assert.equal(await readFile(join(root, "b.txt"), "utf8"), "original b\n");
  }));
test("a mixed create/update/delete/move proposal previews without writes and applies all files", () =>
  fixture(async (id, root) => {
    await writeFile(join(root, "move.txt"), "move content\n");
    const inputs: FileChangeInput[] = [
      update(),
      {
        kind: "delete",
        path: "b.txt",
        expected_file_hash: hash("original b\n"),
      },
      { kind: "create", path: "created.txt", content: "new content\n" },
      {
        kind: "move",
        from: "move.txt",
        to: "moved.txt",
        expected_file_hash: hash("move content\n"),
      },
    ];
    const preview = await previewChangeSet(id, inputs);
    assert.equal(preview.files.length, 4);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original a\n");
    assert.equal(
      await readFile(join(root, "move.txt"), "utf8"),
      "move content\n",
    );
    const approval = await approveChangeSet(preview.proposal_id);
    const result = await applyApprovedChangeSet(
      preview.proposal_id,
      approval.approval_id,
    );
    assert.equal(result.status, "applied");
    assert.deepEqual((await readdir(root)).sort(), [
      "a.txt",
      "created.txt",
      "moved.txt",
    ]);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "changed\n");
    assert.equal(
      await readFile(join(root, "created.txt"), "utf8"),
      "new content\n",
    );
    assert.equal(
      await readFile(join(root, "moved.txt"), "utf8"),
      "move content\n",
    );
  }));
test("separate operations sharing a normalized path still conflict without writing", () =>
  fixture(async (id, root) => {
    await mkdir(join(root, "nested"));
    const duplicateCases: FileChangeInput[][] = [
      [update(), update()],
      [
        update(),
        {
          kind: "delete",
          path: "a.txt",
          expected_file_hash: hash("original a\n"),
        },
      ],
      [
        update(),
        {
          kind: "move",
          from: "a.txt",
          to: "moved.txt",
          expected_file_hash: hash("original a\n"),
        },
      ],
      [
        {
          kind: "move",
          from: "a.txt",
          to: "moved.txt",
          expected_file_hash: hash("original a\n"),
        },
        {
          kind: "move",
          from: "b.txt",
          to: "moved.txt",
          expected_file_hash: hash("original b\n"),
        },
      ],
      [
        { kind: "create", path: "nested/new.txt", content: "one\n" },
        { kind: "create", path: "nested\\new.txt", content: "two\n" },
      ],
    ];
    for (const inputs of duplicateCases)
      await assert.rejects(previewChangeSet(id, inputs), (error: unknown) => {
        assert.ok(error instanceof ChangePathConflictError);
        assert.equal(error.message, "CHANGE_PATH_DUPLICATED");
        assert.equal(error.details.first_operation, 1);
        assert.equal(error.details.conflicting_operation, 2);
        assert.ok(
          ["a.txt", "moved.txt", "nested/new.txt"].includes(error.details.path),
        );
        return true;
      });
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original a\n");
    assert.equal(await readFile(join(root, "b.txt"), "utf8"), "original b\n");
    assert.deepEqual(await readdir(join(root, "nested")), []);
  }));
test("stale hashes abort the complete proposal without partial installation", () =>
  fixture(async (id, root) => {
    const preview = await previewChangeSet(id, [update(), update("b.txt")]);
    const approval = await approveChangeSet(preview.proposal_id);
    await writeFile(join(root, "b.txt"), "external change\n");
    await assert.rejects(
      applyApprovedChangeSet(preview.proposal_id, approval.approval_id),
      /STALE_FILE_HASH/,
    );
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "original a\n");
    assert.equal(
      await readFile(join(root, "b.txt"), "utf8"),
      "external change\n",
    );
    assert.ok(!(await readdir(root)).some((p) => p.startsWith(".codepilot-")));
  }));
test("path traversal, symlink writes and sensitive paths stay denied", () =>
  fixture(async (id, root) => {
    await assert.rejects(
      previewChangeSet(id, [
        { kind: "create", path: "../escape.txt", content: "no" },
      ]),
      /INVALID_CHANGE_PATH/,
    );
    await assert.rejects(
      previewChangeSet(id, [{ kind: "create", path: ".env", content: "no" }]),
      /SENSITIVE_FILE_DENIED/,
    );
    if (process.platform !== "win32") {
      await symlink(join(root, "a.txt"), join(root, "alias.txt"));
      await assert.rejects(
        previewChangeSet(id, [
          { ...update(), path: "alias.txt" } as FileChangeInput,
        ]),
        /SYMLINK_WRITE_DENIED/,
      );
    }
  }));

test("MCP reports actual conflict details and applies a valid update/delete proposal under effective trust", () =>
  fixture(async (id, root) => {
    await setProjectTrustedMode(id, true);
    const client = new Client({ name: "change-set-regression", version: "1" });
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
    try {
      await client.connect(transport);
      const conflict = await client.callTool({
        name: "code_change_set",
        arguments: {
          project_id: id,
          action: "preview",
          operations: [update(), update()],
        },
      });
      assert.equal(conflict.isError, true);
      const error = (conflict.structuredContent as any).error;
      assert.equal(error.code, "CHANGE_PATH_DUPLICATED");
      assert.deepEqual(error.details, {
        path: "a.txt",
        first_operation: 1,
        conflicting_operation: 2,
      });
      assert.match(error.message, /Combine all edits/);
      const preview = await client.callTool({
        name: "code_change_set",
        arguments: {
          project_id: id,
          action: "preview",
          operations: [
            update(),
            {
              kind: "delete",
              path: "b.txt",
              expected_file_hash: hash("original b\n"),
            },
          ],
        },
      });
      assert.ok(!preview.isError);
      const proposal = (preview.structuredContent as any).data.proposal_id;
      const result = await client.callTool({
        name: "code_change_set",
        arguments: { project_id: id, action: "apply", proposal_id: proposal },
      });
      assert.ok(!result.isError, JSON.stringify(result));
      assert.equal((result.structuredContent as any).status, "applied");
      assert.equal(await readFile(join(root, "a.txt"), "utf8"), "changed\n");
      await assert.rejects(readFile(join(root, "b.txt")), { code: "ENOENT" });
    } finally {
      await client.close();
      await transport.close();
    }
  }));

test("Flutter dummy fixture patch and change set share the Git scanner", () =>
  fixture(async (id, root) => {
    await mkdir(join(root, "test"));
    const path = "test/firebase_sync_test.dart";
    const field = "apiKey";
    const old = field + ": " + JSON.stringify("test-key") + ",";
    const next = field + ": " + JSON.stringify("demo-key") + ",";
    const unknown = field + ": " + JSON.stringify("unknown-opaque-value") + ",";
    await writeFile(join(root,path), old);
    const patch = await previewCodePatch({project_id:id,path,expected_file_hash:hash(old),search_text:old,replacement_text:next});
    const approved = await approvePatch(patch.proposal_id);
    await applyApprovedPatch(patch.proposal_id,approved.approval_id);
    assert.equal(await readFile(join(root,path),"utf8"),next);
    await apply(id,[{kind:"update",path,expected_file_hash:hash(next),content:old}]);
    assert.equal(await readFile(join(root,path),"utf8"),old);
    await assert.rejects(previewCodePatch({project_id:id,path,expected_file_hash:hash(old),search_text:old,replacement_text:unknown}),/SECRET_LEAK_PREVENTED/);
    await assert.rejects(previewChangeSet(id,[{kind:"update",path,expected_file_hash:hash(old),content:unknown}]),/SECRET_LEAK_PREVENTED/);
    await assert.rejects(previewChangeSet(id,[{kind:"move",from:path,to:"production.dart",expected_file_hash:hash(old)}]),/SECRET_LEAK_PREVENTED/);
  }));

test("source-aware change sets accept type declarations and preserve secret review", () =>
 fixture(async (id,root)=>{
  const field=["access","Token"].join("");
  const path="provider.ts";
  const content="export type Provider = { "+field+":()=>Promise<string> };\n";
  const preview=await previewChangeSet(id,[{kind:"create",path,content}]);
  assert.equal(preview.files.length,1);
  const approval=await approveChangeSet(preview.proposal_id);
  await applyApprovedChangeSet(preview.proposal_id,approval.approval_id);
  assert.equal(await readFile(join(root,path),"utf8"),content);
  const fake=["tA7","qB4","zC2","vD9"].join("");
  const bad=content+"const "+["pass","word"].join("")+" = "+JSON.stringify(fake)+";\n";
  await assert.rejects(()=>previewChangeSet(id,[{kind:"update",path,expected_file_hash:hash(content),content:bad}]),/SECRET_LEAK_PREVENTED/);
  assert.equal(await readFile(join(root,path),"utf8"),content);
 }));
