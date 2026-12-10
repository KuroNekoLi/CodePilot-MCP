import { centralTrust, currentTrustSignal } from "../trust/manager.js";
import { getProjectMetadata } from "../workspace/registry.js";
import { canonicalApp } from "./native-scope.js";
import {
  Client,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/client/stdio";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  getApprovedProject,
  requireProjectTrustedMode,
} from "../workspace/registry.js";
import { recordProjectEvent } from "../memory/tasks.js";
import {
  loadRegistry,
  configDigest,
  adapterTrustDigest,
  type AdapterConfig,
} from "./config.js";
import { Sessions, type Session, type Scope } from "./sessions.js";
import { forwardResult, resultJson } from "./forward.js";
import { desktopScreenshotTarget, guardCall, filterResult } from "./guards.js";
import { captureScopedWindow } from "./native-screenshot.js";
export type Handle = {
  config: AdapterConfig;
  digest: string;
  trust_revision: number;
  client: Client;
  transport: StdioClientTransport;
  tools: Tool[];
  touched: number;
};
export type RawCall = (
  tool: string,
  args: Record<string, unknown>,
) => Promise<CallToolResult>;
export type AdapterObservation = {
  project_id: string;
  session_id: string;
  adapter_id: string;
  tool: string;
  arguments: Record<string, unknown>;
  is_error: boolean;
  at: number;
};
const schema7 = new Ajv({ strict: false, useDefaults: true }),
  schema2020 = new Ajv2020({ strict: false, useDefaults: true });
export function validateArgs(
  schema: Tool["inputSchema"] | Record<string, unknown>,
  args: Record<string, unknown>,
) {
  try {
    const validator = (
      String(schema.$schema ?? "").includes("2020-12") ? schema2020 : schema7
    ).compile(schema);
    if (!validator(args)) throw new Error("MCP_TOOL_ARGUMENTS_INVALID");
  } catch (e) {
    if (e instanceof Error && e.message === "MCP_TOOL_ARGUMENTS_INVALID")
      throw e;
    throw new Error("MCP_TOOL_SCHEMA_UNSUPPORTED");
  }
}
export class AdapterManager {
  private shutdownHooks = new Set<() => Promise<unknown>>();
  onClose(hook: () => Promise<unknown>) {
    this.shutdownHooks.add(hook);
  }
  private observers = new Set<(event: AdapterObservation) => void>();
  observe(listener: (event: AdapterObservation) => void) {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }
  readonly sessions = new Sessions();
  private handles = new Map<string, Handle>();
  private pending = new Map<string, Promise<Handle>>();
  private disabled = new Set<string>();
  private stopped = false;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private epochs = new Map<string, number>();
  private starting = new Map<
    string,
    { client: Client; transport: StdioClientTransport; trust_revision: number }
  >();
  private idle = setInterval(() => {
    for (const [key, h] of this.handles)
      if (Date.now() - h.touched > 120000)
        void this.stop(key.split(":")[0]!, h.config.id);
  }, 30000).unref();
  private trustWatch = setInterval(() => {
    if (!this.handles.size && !this.starting.size) return;
    let revision = -1;
    try {
      revision = centralTrust.assertRunning().revision;
    } catch {}
    // Close retired transports even when no request is currently executing.
    for (const [key, handle] of this.handles) {
      if (handle.trust_revision === revision) continue;
      this.handles.delete(key);
      void handle.client.close().catch(() => {});
      void handle.transport.close().catch(() => {});
    }
    for (const [key, handle] of this.starting) {
      if (handle.trust_revision === revision) continue;
      this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
      this.starting.delete(key);
      void handle.client.close().catch(() => {});
      void handle.transport.close().catch(() => {});
    }
  }, 150).unref();
  async audit(project: string, event: string, data: Record<string, unknown>) {
    await recordProjectEvent(project, event, data).catch(() => {});
  }
  async registry() {
    return loadRegistry();
  }
  async resolveAdapterId(id: string) {
    if (id !== "desktop") return id;
    const registry = await loadRegistry();
    if (registry.adapters.some(c => c.id === id)) return id;
    const candidates = registry.adapters.filter(c => c.enabled && c.kind === "desktop");
    if (candidates.length !== 1) throw new Error("MCP_DESKTOP_ADAPTER_UNAVAILABLE_OR_AMBIGUOUS");
    return candidates[0]!.id;
  }
  async reload(project: string, id: string) {
    await requireProjectTrustedMode(project);
    const config = (await loadRegistry()).adapters.find((c) => c.id === id);
    if (!config) throw new Error("MCP_ADAPTER_NOT_REGISTERED");
    await this.stop(project, id);
    if (!config.enabled || this.disabled.has(id))
      return { adapter: id, state: "disabled" };
    const h = await this.connection(project, id);
    return {
      adapter: id,
      state: "ready",
      tools: h.tools.length,
      config_digest: h.digest,
    };
  }
  async connection(project: string, id: string): Promise<Handle> {
    if (this.stopped || this.disabled.has(id))
      throw new Error("MCP_ADAPTER_DISABLED");
    const config = (await loadRegistry()).adapters.find((c) => c.id === id);
    if (!config || !config.enabled)
      throw new Error("MCP_ADAPTER_NOT_REGISTERED");
    const owner = await getApprovedProject(project);
    const permission = centralTrust.decision({
      project: await getProjectMetadata(project),
      domain: "adapter",
      operation: "adapter_connect",
      effect: "observe",
      adapter: { id, digest: adapterTrustDigest(config) },
    });
    const key = project + ":" + id,
      digest = configDigest([
        config,
        owner.canonical_root,
        owner.approval_id,
        permission.revision,
      ]);
    const old = this.handles.get(key);
    if (old && old.digest === digest) {
      old.touched = Date.now();
      return old;
    }
    if (old) await this.stop(project, id);
    const current = this.pending.get(key);
    if (current) return current;
    if (this.handles.size + this.pending.size >= 32)
      throw new Error("MCP_ADAPTER_LIMIT");
    const epoch = this.epochs.get(key) ?? 0;
    const promise = (async () => {
      const env = { ...getDefaultEnvironment() };
      for (const ref of config.env_refs)
        if (process.env[ref] !== undefined) env[ref] = process.env[ref]!;
      const transport = new StdioClientTransport({
          command: config.command,
          args: config.args,
          cwd: owner.canonical_root,
          env,
          stderr: "pipe",
        }),
        client = new Client({
          name: "codepilot-pluggable-adapter",
          version: "1.0.0",
        });
      transport.stderr?.on("data", () => {});
      this.starting.set(key, {
        client,
        transport,
        trust_revision: permission.revision,
      });
      try {
        const deadline = Date.now() + config.timeout_ms;
        await client.connect(transport, {
          timeout: config.timeout_ms,
          ...(currentTrustSignal() ? { signal: currentTrustSignal()! } : {}),
        });
        let cursor: string | undefined;
        let pages = 0;
        const seen = new Set<string>();
        const tools: Tool[] = [];
        do {
          if (Date.now() >= deadline || ++pages > 20)
            throw new Error("MCP_DISCOVERY_LIMIT");
          const page = await client.listTools(cursor ? { cursor } : undefined, {
            timeout: Math.max(1, deadline - Date.now()),
          });
          tools.push(...page.tools);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor))
            throw new Error("MCP_DISCOVERY_LIMIT");
          if (cursor) seen.add(cursor);
          if (tools.length > 500) throw new Error("MCP_DISCOVERY_LIMIT");
        } while (cursor);
        if (
          this.stopped ||
          (this.epochs.get(key) ?? 0) !== epoch ||
          this.disabled.has(id) ||
          centralTrust.assertRunning().revision !== permission.revision
        )
          throw new Error("MCP_ADAPTER_STOPPED");
        const handle = {
          config,
          digest,
          trust_revision: permission.revision,
          client,
          transport,
          tools,
          touched: Date.now(),
        };
        this.handles.set(key, handle);
        await this.audit(project, "mcp_adapter_started", {
          adapter: id,
          tool_count: tools.length,
        });
        return handle;
      } catch {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        throw new Error("MCP_ADAPTER_START_FAILED");
      }
    })();
    this.pending.set(key, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(key);
      this.starting.delete(key);
    }
  }
  async resolveScope(project: string, input: Scope): Promise<Scope> {
    await requireProjectTrustedMode(project);
    const scope = structuredClone(input);
    if (!scope.desktop.length) return scope;
    const desktop = (await loadRegistry()).adapters.find(
      (c) => c.kind === "desktop" && c.enabled,
    );
    if (!desktop) return scope;
    const h = await this.connection(project, desktop.id),
      schema = h.tools.find((t) => t.name === "list_windows")?.inputSchema;
    if (!schema) throw new Error("MCP_CAPABILITY_UNAVAILABLE");
    for (const target of scope.desktop) {
      target.app = await canonicalApp(
        target.app,
        centralTrust.isFull(await getProjectMetadata(project)),
      );
      const args = { app: target.app };
      validateArgs(schema, args);
      const result = await h.client.callTool(
        { name: "list_windows", arguments: args },
        { timeout: h.config.timeout_ms },
      );
      if (result.isError) throw new Error("MCP_APP_SCOPE_UNVERIFIED");
      const names = [
        ...new Set<string>(
          (resultJson(result).windows ?? []).map((w: any) => w.app),
        ),
      ];
      if (names.length === 1) target.app = names[0]!;
      else if (names.length > 1 && !names.includes(target.app))
        throw new Error("MCP_APP_SCOPE_AMBIGUOUS");
    }
    return scope;
  }
  async tools(project: string, id: string) {
    const h = await this.connection(project, id);
    return {
      adapter: id,
      tools: Object.entries(h.config.tools)
        .filter(([, r]) => r.effect !== "blocked")
        .flatMap(([name, r]) => {
          const t = h.tools.find((t) => t.name === (r.upstream ?? name));
          return t
            ? [
                {
                  name,
                  effect: r.effect,
                  inputSchema: h.config.id === "windows" ? r.arguments_schema ?? t.inputSchema : t.inputSchema,
                  forced_defaults: r.defaults ?? {},
                  description:
                    "Untrusted upstream capability: " +
                    (t.description ?? "").slice(0, 500),
                },
              ]
            : [];
        }),
    };
  }
  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.queued >= 100) throw new Error("MCP_QUEUE_LIMIT");
    this.queued++;
    const run = this.queue.then(fn, fn).finally(() => {
      this.queued--;
    });
    this.queue = run.catch(() => {});
    return run;
  }
  async call(
    project: string,
    id: string,
    tool: string,
    input: Record<string, unknown>,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    await this.sessions.require(project, sessionId);
    const h = await this.connection(project, id),
      rule = h.config.tools[tool];
    if (!rule || rule.effect === "blocked")
      throw new Error("MCP_TOOL_NOT_ALLOWED");
    centralTrust.decision({
      project: await getProjectMetadata(project),
      domain: "adapter",
      operation: tool,
      effect: rule.effect === "observe" ? "observe" : "write",
      adapter: { id, digest: adapterTrustDigest(h.config) },
    });
    const effect = rule.effect;
    const session = await this.sessions.require(project, sessionId, effect),
      args = { ...structuredClone(input), ...rule.defaults };
    if (Buffer.byteLength(JSON.stringify(args)) > 100000)
      throw new Error("MCP_ARGUMENT_LIMIT");
    if (rule.arguments_schema) validateArgs(rule.arguments_schema, args);
    const run = async () => {
      await this.sessions.require(project, sessionId, effect);
      if (signal?.aborted) throw new Error("MCP_CALL_CANCELLED");
      const deadline = AbortSignal.timeout(h.config.timeout_ms);
      const combined = AbortSignal.any([
        session.abort.signal,
        deadline,
        ...(signal ? [signal] : []),
        ...(currentTrustSignal() ? [currentTrustSignal()!] : []),
      ]);
      const raw: RawCall = async (name, parameters) => {
        if (session.revoked || combined.aborted)
          throw new Error("MCP_CALL_CANCELLED");
        if (
          !h.config.internal_tools.includes(name) &&
          name !== (rule.upstream ?? tool)
        )
          throw new Error("MCP_TOOL_NOT_ALLOWED");
        const capability = h.tools.find((t) => t.name === name);
        if (!capability) throw new Error("MCP_CAPABILITY_UNAVAILABLE");
        const params = structuredClone(parameters);
        validateArgs(capability.inputSchema, params);
        try {
          return await h.client.callTool(
            { name, arguments: params },
            { timeout: h.config.timeout_ms, signal: combined },
          );
        } catch {
          if (this.handles.get(project + ":" + id) === h)
            await this.stop(project, id);
          throw new Error(
            session.abort.signal.aborted || signal?.aborted
              ? "MCP_CALL_CANCELLED"
              : "MCP_CALL_TIMEOUT_OR_UPSTREAM_FAILURE",
          );
        }
      };
      const upstream = rule.upstream ?? tool;
      const guarded = await guardCall(h.config, session, upstream, args, raw);
      await this.sessions.require(project, sessionId, effect);
      const screenshotTarget =
        (id === "mac" || id === "windows") &&
        h.config.kind === "desktop" &&
        upstream === "screenshot" &&
        guarded.mode === "window"
          ? desktopScreenshotTarget(session)
          : undefined;
      if (
        (id === "mac" || id === "windows") &&
        h.config.kind === "desktop" &&
        upstream === "screenshot" &&
        guarded.mode === "window" &&
        !screenshotTarget
      )
        throw new Error("MCP_SCREENSHOT_WINDOW_UNVERIFIED");
      // Keep scoped window capture on the same macOS screencapture backend
      // used by check_permissions; the upstream helper uses a separate Swift binary.
      if (id === "windows" && screenshotTarget) {
        const { windowId, bounds } = screenshotTarget;
        Object.assign(guarded, { window_id: windowId, expected_x: bounds.x, expected_y: bounds.y, expected_width: bounds.width, expected_height: bounds.height });
      }
      const result = id === "mac" && screenshotTarget
        ? await captureScopedWindow(
            screenshotTarget.windowId,
            screenshotTarget.bounds,
            Number(guarded.max_dimension ?? 1280),
            combined,
          )
        : await raw(upstream, guarded);
      const filtered = await filterResult(
        h.config,
        session,
        upstream,
        guarded,
        result,
        raw,
      );
      await this.sessions.require(project, sessionId, effect);
      const forwarded = await forwardResult(filtered);
      const observation: AdapterObservation = {
        project_id: project,
        session_id: sessionId,
        adapter_id: id,
        tool,
        arguments: args,
        is_error: forwarded.isError ?? false,
        at: Date.now(),
      };
      for (const observer of this.observers) {
        try {
          observer(observation);
        } catch {
          /* Observers cannot fail a completed adapter call. */
        }
      }
      await this.audit(project, "mcp_adapter_call", {
        adapter: id,
        tool,
        effect: rule.effect,
        is_error: forwarded.isError ?? false,
        content_blocks: forwarded.content.map((c) => c.type),
      });
      return forwarded;
    };
    try {
      return h.config.kind === "project" ? await run() : await this.locked(run);
    } catch (e) {
      await this.audit(project, "mcp_adapter_rejected", {
        adapter: id,
        tool,
        code:
          e instanceof Error && /^MCP_[A-Z_]+$/.test(e.message)
            ? e.message
            : "MCP_CALL_FAILED",
      });
      throw e;
    }
  }
  async stop(project: string, id?: string) {
    const keys = new Set([...this.handles.keys(), ...this.pending.keys()]);
    for (const key of keys)
      if (
        key.startsWith(project + ":") &&
        (!id || key === project + ":" + id)
      ) {
        this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
        const pending = this.starting.get(key);
        if (pending) {
          void pending.client.close().catch(() => {});
          void pending.transport.close().catch(() => {});
        }
      }
    const removed: Handle[] = [];
    for (const [key, h] of this.handles)
      if (key.startsWith(project + ":") && (!id || h.config.id === id)) {
        this.handles.delete(key);
        removed.push(h);
      }
    await Promise.allSettled(
      removed.map(async (h) => {
        await h.client.close();
        await h.transport.close();
      }),
    );
    return { stopped: removed.length };
  }
  async control(project: string, id: string, enable: boolean) {
    await requireProjectTrustedMode(project);
    if (!(await loadRegistry()).adapters.some((c) => c.id === id))
      throw new Error("MCP_ADAPTER_NOT_REGISTERED");
    if (enable) this.disabled.delete(id);
    else {
      this.disabled.add(id);
      await this.stop(project, id);
    }
    return { adapter: id, enabled: enable };
  }
  async emergency(project: string, sessionId?: string) {
    const revoked = this.sessions.revoke(project, sessionId);
    await this.stop(project);
    await this.audit(project, "computer_use_stopped", revoked);
    return revoked;
  }
  async health(project: string, id: string) {
    try {
      const h = await this.connection(project, id);
      const tools = await h.client.listTools(undefined, {
        timeout: Math.min(3000, h.config.timeout_ms),
      });
      return {
        adapter: id,
        state: "ready",
        tools: tools.tools.length,
        last_used: new Date(h.touched).toISOString(),
      };
    } catch {
      await this.stop(project, id);
      return { adapter: id, state: "unavailable" };
    }
  }
  async close() {
    this.stopped = true;
    clearInterval(this.idle);
    clearInterval(this.trustWatch);
    this.sessions.close();
    await Promise.allSettled([...this.shutdownHooks].map((hook) => hook()));
    this.shutdownHooks.clear();
    const projects = new Set(
      [...this.handles.keys(), ...this.pending.keys()].map(
        (k) => k.split(":")[0]!,
      ),
    );
    await Promise.allSettled([...projects].map((p) => this.emergency(p)));
  }
}
