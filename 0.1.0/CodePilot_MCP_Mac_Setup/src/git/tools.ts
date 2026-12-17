import { COMMIT_MESSAGE_INSTRUCTIONS } from "./commit-policy.js";
import { executeGitMutation } from "./execute.js";
import { agentCommand } from "../memory/agent.js";
import { workflows } from "../memory/agent-ci.js";
import { gitErrorSource, gitRecoveryMessage } from "./authentication.js";
import { classifyErrorSource } from "../error-attribution.js";
import { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  gitStatus,
  gitDiff,
  gitSecretReview,
  previewGitStage,
  getGitStagePreview,
  previewGitCommit,
  getGitCommitPreview,
  prepareDirectGitCommit,
  applyDirectGitCommit,
  requireGitWriteAccess,
  gitProposalRoot,
} from "./workflow.js";
import {
  gitLog,
  gitShow,
  gitCompare,
  gitFile,
  gitOverview,
  gitBlame,
} from "./inspect.js";
import {
  previewGitOperation,
  readGitOperation,
  executeNativeGit,
  nativeGitModeEnabled,
} from "./operations.js";
import { GitApprovalQueue } from "./approval.js";
import { centralTrust } from "../trust/manager.js";
import { appendTrustAudit } from "../trust/store.js";
export function registerGitTools(
  server: McpServer,
  record: (project: string, event: string, data: unknown) => Promise<void>,
) {
  const queue = new GitApprovalQueue();
  async function recordGit(project: string | null, event: string, detail: unknown) {
    if (project !== null) return record(project, event, detail);
    appendTrustAudit({
      event,
      domain: "git",
      revision: centralTrust.state().revision,
      ...(detail && typeof detail === "object"
        ? { detail: detail as Record<string, unknown> }
        : {}),
    });
  }
  const readActions = [
    "status",
    "diff",
    "secret_review",
    "log",
    "show",
    "commit_files",
    "file_diff",
    "compare",
    "file_show",
    "blame",
    "branches",
    "tags",
    "remotes",
    "reflog",
    "stash_list",
  ] as const;
  type GitReadAction = (typeof readActions)[number];
  async function runGitReadAction(
    project: string | null,
    repositoryPath: string,
    action: GitReadAction,
    input: {
      ref?: string | undefined;
      base_ref?: string | undefined;
      path?: string | undefined;
      parent?: number | undefined;
      limit?: number | undefined;
      skip?: number | undefined;
      offset?: number | undefined;
      max_chars?: number | undefined;
      start_line?: number | undefined;
      end_line?: number | undefined;
    },
  ): Promise<unknown> {
    switch (action) {
      case "status":
        return gitStatus(project, repositoryPath);
      case "diff":
        return gitDiff(project, repositoryPath);
      case "secret_review":
        if (!input.path) throw new Error("GIT_PATH_REQUIRED");
        return gitSecretReview(project, input.path, repositoryPath);
      case "log":
        return gitLog(
          project,
          {
            ...(input.ref ? { ref: input.ref } : {}),
            ...(input.path ? { path: input.path } : {}),
            ...(input.limit ? { limit: input.limit } : {}),
            ...(input.skip !== undefined ? { skip: input.skip } : {}),
          },
          repositoryPath,
        );
      case "show":
      case "commit_files":
      case "file_diff":
        if (action === "file_diff" && !input.path)
          throw new Error("GIT_PATH_REQUIRED");
        return gitShow(
          project,
          {
            ...(input.ref ? { ref: input.ref } : {}),
            ...(input.path ? { path: input.path } : {}),
            ...(input.parent ? { parent: input.parent } : {}),
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            ...(input.max_chars ? { max_chars: input.max_chars } : {}),
            include_diff: action !== "commit_files",
          },
          repositoryPath,
        );
      case "compare":
        if (!input.base_ref || !input.ref)
          throw new Error("GIT_COMPARE_REFS_REQUIRED");
        return gitCompare(
          project,
          input.base_ref,
          input.ref,
          input.path,
          input.offset,
          input.max_chars,
          repositoryPath,
        );
      case "file_show":
        if (!input.path) throw new Error("GIT_PATH_REQUIRED");
        return gitFile(project, input.ref ?? "HEAD", input.path, repositoryPath);
      case "blame":
        if (!input.path) throw new Error("GIT_PATH_REQUIRED");
        return gitBlame(
          project,
          input.path,
          input.ref,
          input.start_line,
          input.end_line,
          repositoryPath,
        );
      case "branches":
      case "tags":
      case "remotes":
      case "stash_list":
      case "reflog":
        return gitOverview(project, action, repositoryPath);
    }
  }
  server.registerTool("git_inspect", {
    title: "Inspect a local Git repository",
    description: "Read-only local Git inspection: status, diff, secret_review (path required), log, show, commit_files, file_diff, compare (base_ref and ref), file_show, blame, branches, tags, remotes (names only), reflog, and stash_list. Uses the same repository access checks as git_manage. Does not stage, commit, mutate repository state, or contact a remote.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      project_id: z.string().min(1).max(100).optional(),
      repository_path: z.string().min(1).max(4096).optional(),
      action: z.enum(readActions),
      ref: z.string().max(300).optional(),
      base_ref: z.string().max(300).optional(),
      path: z.string().max(4096).optional(),
      parent: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      skip: z.number().int().min(0).max(1000000).optional(),
      offset: z.number().int().min(0).optional(),
      max_chars: z.number().int().min(1).max(200000).optional(),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    },
  }, async (input) => {
    const project = input.project_id ?? null;
    const path = input.repository_path ?? ".";
    try {
      if (project === null && !isAbsolute(path))
        throw new Error("GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED");
      const data = await runGitReadAction(project, path, input.action, input);
      const result = {
        ok: true,
        project_id: project,
        ...(project === null ? { repository_path: path } : {}),
        data,
      };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const code = error instanceof Error && /^(TRUST_|GIT_|PROJECT_|NOT_A_GIT|SENSITIVE_|INVALID_|SYMLINK_|PATH_)[A-Z_]+$/.test(error.message)
        ? error.message : "GIT_OPERATION_FAILED";
      const result = { ok: false, error: { code, ...classifyErrorSource(code, { domain: "git" }) } };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true };
    }
  });
  const uri = "ui://codepilot/git-approval-v2.html";
  registerAppResource(
    server as never,
    "Git operation approval",
    uri,
    { _meta: { ui: { csp: {} } } },
    async () => ({
      contents: [
        {
          uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: await readFile(
            new URL("../git-approval.html", import.meta.url),
            "utf8",
          ),
          _meta: { ui: { csp: {} } },
        },
      ],
    }),
  );
  server.registerTool(
    "git_approval_show",
    {
      title: "Show an existing Git approval card",
      description:
        "Read-only redisplay of an existing pending card. Never approves, renews, creates a proposal or executes Git.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: uri }, "ui/resourceUri": uri },
      inputSchema: {
        project_id: z.string(),
        approval_request_id: z.string().uuid(),
      },
    },
    async ({ project_id, approval_request_id }) => {
      try {
        const data = queue.show(project_id, approval_request_id);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      } catch (e) {
        const code = e instanceof Error ? e.message : "GIT_APPROVAL_SHOW_FAILED";
        const data = {
          ok: false,
          error: {
            code,
            ...classifyErrorSource(code, { domain: "git" }),
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: true,
        };
      }
    },
  );
  registerAppTool(
    server as never,
    "git_approval_decide",
    {
      title: "Approve or deny Git operation",
      description: "App-only, single-use approval; expires in ten minutes.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        approval_request_id: z.string().uuid(),
        decision: z.enum(["approve", "deny"]),
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ approval_request_id, decision }) => {
      try {
        const data = await queue.decide(approval_request_id, decision, record);
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
        };
      } catch (e) {
        const code =
          e instanceof Error && /^GIT_[A-Z_]+$/.test(e.message)
            ? e.message
            : "GIT_OPERATION_FAILED";
        const data = {
          ok: false,
          error: {
            code,
            ...classifyErrorSource(code, { domain: "git" }),
            source: gitErrorSource(code),
            message:
              gitRecoveryMessage(code) ?? "Inspect Git status before retrying. No approval can be reused.",
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: true,
        };
      }
    },
  );
  server.registerTool(
    "git_manage",
    {
      title: "Manage local Git changes and remote sync",
      description:
        "Prefer git_inspect for read-only inspection (also supported here for compatibility). WRITE: stage_preview/stage_apply, commit (direct without commit preflight), commit_preview/commit_apply (legacy), and operation_preview/operation_apply for unstage, branch_create/switch/delete, tag_create/delete, stash_push/apply/drop, fetch, pull_ff, push. Pass an absolute repository_path and omit project_id under global Full Trust; otherwise use a registered project_id. Full Trust authorizes scoped writes without approval cards; Restricted mode requires project write access and the Git approval card (reopen with git_approval_show). No force push, hard reset, rebase, arbitrary commands, hooks, or signing. " + COMMIT_MESSAGE_INSTRUCTIONS,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        project_id: z.string().min(1).max(100).optional().describe("Approved project ID. Omit it when using an absolute repository path with global Full Trust."),
        repository_path: z.string().min(1).max(4096).optional().describe("Absolute repository root with global Full Trust, or path relative to the approved project. Defaults to the project root when project_id is provided."),
        action: z.enum([
          "status",
          "diff",
          "secret_review",
          "log",
          "show",
          "commit_files",
          "file_diff",
          "compare",
          "file_show",
          "blame",
          "branches",
          "tags",
          "remotes",
          "reflog",
          "stash_list",
          "stage_preview",
          "stage_apply",
          "commit_preview",
          "commit_apply",
          "commit",
          "operation_preview",
          "operation_apply",
        ]),
        ref: z.string().max(300).optional(),
        base_ref: z.string().max(300).optional(),
        path: z.string().max(4096).optional(),
        parent: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        skip: z.number().int().min(0).optional(),
        offset: z.number().int().min(0).optional(),
        max_chars: z.number().int().min(1).max(200000).optional(),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
        paths: z.array(z.string().min(1).max(4096)).max(100).optional(),
        proposal_id: z.string().max(100).optional(),
        message: z.string().max(500).optional().describe("For commit or commit_preview: commit message. For stash_push: optional stash label."),
        operation: z
          .enum([
            "unstage",
            "branch_create",
            "branch_switch",
            "branch_delete",
            "tag_create",
            "tag_delete",
            "stash_push",
            "stash_apply",
            "stash_drop",
            "fetch",
            "pull_ff",
            "push",
          ])
          .optional(),
        name: z.string().max(200).optional(),
        remote: z.string().max(200).optional(),
        monitor: z.object({
          task_id:z.string().regex(/^t_[a-f0-9]{32}$/), revision:z.number().int().positive(), workflows:workflows.optional()
        }).optional().describe("For operation_apply on an approved project origin push, bind required Actions workflow filenames (or omit to auto-detect) to an active agent plan before executing."),
      },
    },
    async (input) => {
      const { project_id: project = null, action } = input;
      const repositoryPath = input.repository_path ?? ".";
      try {
        if (project === null && !isAbsolute(repositoryPath))
          throw new Error("GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED");
        let data: unknown;
        switch (action) {
          case "status":
          case "diff":
          case "secret_review":
          case "log":
          case "show":
          case "commit_files":
          case "file_diff":
          case "compare":
          case "file_show":
          case "blame":
          case "branches":
          case "tags":
          case "remotes":
          case "stash_list":
          case "reflog":
            data = await runGitReadAction(project, repositoryPath, action, input);
            break;
          case "stage_preview": {
            if (!input.paths) throw new Error("GIT_PATHS_REQUIRED");
            await requireGitWriteAccess(project);
            const preview = await previewGitStage(project, input.paths, repositoryPath);
            data = project === null ? { ...preview, status: "preview" } : preview;
            break;
          }
          case "commit_preview": {
            if (!input.message) throw new Error("GIT_COMMIT_MESSAGE_REQUIRED");
            await requireGitWriteAccess(project);
            const preview = await previewGitCommit(project, input.message, repositoryPath);
            data = project === null ? { ...preview, status: "preview" } : preview;
            break;
          }
          case "commit": {
            if (!input.message) throw new Error("GIT_COMMIT_MESSAGE_REQUIRED");
            const plan = await prepareDirectGitCommit(project, input.message, repositoryPath);
            data = await queue.requestWithPolicy(project, { operation: "commit", message: plan.message, head_sha: plan.head_sha },
              () => applyDirectGitCommit(plan), recordGit);
            break;
          }
          case "stage_apply":
          case "commit_apply": {
            if (!input.proposal_id) throw new Error("GIT_PROPOSAL_REQUIRED");
            const id = input.proposal_id;
            const proposal =
              action === "stage_apply"
                ? await getGitStagePreview(id)
                : await getGitCommitPreview(id);
            if (proposal.project_id !== project)
              throw new Error("GIT_PROJECT_MISMATCH");
            if ((proposal.repository_path ?? ".") !== repositoryPath)
              throw new Error("GIT_REPOSITORY_MISMATCH");
            await requireGitWriteAccess(project);
            await gitProposalRoot(proposal);
            data = await queue.requestWithPolicy(
              project,
              proposal,
              () =>
                executeGitMutation(
                  project,
                  action === "stage_apply" ? "stage" : "commit",
                  id,
                  repositoryPath,
                ),
              recordGit,
            );
            break;
          }
          case "operation_preview":
            if (!input.operation) throw new Error("GIT_OPERATION_REQUIRED");
            data = await previewGitOperation(project, {
              operation: input.operation,
              name: input.name,
              ref: input.ref,
              remote: input.remote,
              paths: input.paths,
              message: input.message,
            }, repositoryPath);
            break;
          case "operation_apply": {
            if (!input.proposal_id) throw new Error("GIT_PROPOSAL_REQUIRED");
            const id = input.proposal_id;
            const plan = await readGitOperation(id, project);
            if ((plan.repository_path ?? ".") !== repositoryPath)
              throw new Error("GIT_REPOSITORY_MISMATCH");
            await requireGitWriteAccess(project);
            await gitProposalRoot(plan);
            data = await queue.requestWithPolicy(
              project,
              input.monitor ? {...plan.summary,monitor:input.monitor} : plan.summary,
              async () => {
                if (!input.monitor) return executeGitMutation(project, "operation", id, repositoryPath);
                if (!project || repositoryPath!=="." || plan.input.operation!=="push" || plan.input.remote!=="origin")
                  throw Error("GIT_MONITOR_SCOPE");
                const monitor = await agentCommand({project_id:project,action:"watch",...input.monitor},
                  {id,sha:plan.summary.local_sha,branch:plan.input.name});
                const applied = await executeGitMutation(project, "operation", id, repositoryPath);
                return {applied,monitor};
              },
              recordGit,
            );
            break;
          }
        }
        await recordGit(project, "git_" + action, {
          action,
          proposal_id: input.proposal_id ?? null,
          ...(project === null ? {} : { ref: input.ref ?? null, path: input.path ?? null }),
        });
        if (
          data &&
          typeof data === "object" &&
          "status" in data &&
          data.status === "pending_approval"
        ) {
          const pending = {
            ...data,
            ...("data" in data &&
            data.data &&
            typeof data.data === "object" &&
            "approval_request_id" in data.data
              ? {
                  next_action:
                    "Use git_approval_show with this approval_request_id to open the Restricted approval card.",
                }
              : {}),
          };
          return {
            content: [{ type: "text", text: JSON.stringify(pending) }],
            structuredContent: pending as Record<string, unknown>,
          };
        }
        const result = {
          ok: true,
          project_id: project,
          ...(project === null ? { repository_path: repositoryPath } : {}),
          data,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (e) {
        const code =
          e instanceof Error &&
          /^(TRUST_|GIT_|PROJECT_|NOT_A_GIT|SENSITIVE_|INVALID_|SYMLINK_|PATH_)[A-Z_]+$/.test(
            e.message,
          )
            ? e.message
            : "GIT_OPERATION_FAILED";
        await recordGit(project, "git_operation_rejected", { action, code });
        const result = {
          ok: false,
          project_id: project,
          error: {
            code,
            ...classifyErrorSource(code, { domain: "git" }),
            message:
              code === "PROJECT_READ_ONLY"
                ? "Request read/write access to this project through its project access App."
                : code === "TRUST_GLOBAL_FULL_TRUST_REQUIRED"
                  ? "An absolute repository path requires global Full Trust."
                : code === "GIT_ABSOLUTE_REPOSITORY_PATH_REQUIRED"
                  ? "Provide an absolute repository_path when omitting project_id."
                : code === "GIT_COMMIT_MESSAGE_POLICY_INVALID"
                  ? COMMIT_MESSAGE_INSTRUCTIONS
                  : (gitRecoveryMessage(code) ?? "Git operation failed; inspect status before retrying a write."),
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: true,
        };
      }
    },
  );
  if (nativeGitModeEnabled()) {
    server.registerTool(
      "git_native",
      {
        title: "Run native Git without CodePilot previews",
        description:
          "Opt-in host-admin tool. Runs the requested Git subcommand directly in any absolute repository path accessible to this OS user, without CodePilot's preview, commit-message policy or per-operation approval. A locally enabled global Full Trust grant is still required, including its Emergency Stop and native-terminal authority. Git hooks, aliases, credential helpers, configuration and all filesystem/network effects run with this host user's normal rights. This does not change GitHub branch protections or server-side policy. Prefer git_manage for scoped, reviewed operations.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          repository_path: z.string().min(1).max(4096),
          args: z.array(z.string().max(4096)).min(1).max(100),
        },
      },
      async ({ repository_path, args }) => {
        try {
          const data = await executeNativeGit(repository_path, args);
          await recordGit(null, "git_native_command", {
            command: data.command,
            exit_code: data.exit_code,
          });
          const result = { ok: data.exit_code === 0, repository_path, data };
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            ...(data.exit_code === 0 ? {} : { isError: true }),
          };
        } catch (e) {
          const code =
            e instanceof Error && /^(TRUST_|GIT_)[A-Z_]+$/.test(e.message)
              ? e.message
              : "GIT_NATIVE_EXECUTION_FAILED";
          await recordGit(null, "git_native_command_rejected", {
            command: args[0] ?? null,
            code,
          });
          const result = { ok: false, error: { code, ...classifyErrorSource(code, { domain: "git" }) } };
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: true,
          };
        }
      },
    );
  }
}
