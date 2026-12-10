import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, basename } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getDataDirectory } from "../storage.js";
const name = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
export const ruleSchema = z.strictObject({
  effect: z.enum(["observe", "interactive", "blocked"]),
  upstream: name.optional(),
  defaults: z.record(z.string(), z.unknown()).optional(),
  arguments_schema: z.record(z.string(), z.unknown()).optional(),
});
export const adapterSchema = z.strictObject({
  id: name,
  label: z.string().max(150),
  kind: z.enum(["browser", "desktop", "project"]),
  enabled: z.boolean(),
  command: z.string().min(1).max(1000),
  args: z.array(z.string().max(2000)).max(60),
  env_refs: z
    .array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/))
    .max(30)
    .default([]),
  tools: z.record(name, ruleSchema),
  internal_tools: z.array(name).max(30).default([]),
  timeout_ms: z.number().int().min(100).max(120000).default(30000),
  existing_browser: z.boolean().default(false),
  root_argument: name.optional(),
});
export const shellCommandSchema = z.strictObject({
  command: z.string().min(1).max(1000),
  fixed_args: z.array(z.string().max(1000)).max(30).default([]),
  arguments_schema: z.record(z.string(), z.unknown()),
  timeout_ms: z.number().int().min(100).max(120000).default(30000),
});
const registrySchema = z.strictObject({
  version: z.literal(1),
  adapters: z.array(adapterSchema).max(32),
  shell_commands: z.record(name, shellCommandSchema).default({}),
});
export type AdapterConfig = z.infer<typeof adapterSchema>;
export type Rule = z.infer<typeof ruleSchema>;
export const configDigest = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const rules = (reads: string[], writes: string[]): AdapterConfig["tools"] =>
  Object.fromEntries([
    ...reads.map((n) => [n, { effect: "observe" }]),
    ...writes.map((n) => [n, { effect: "interactive" }]),
  ]);
export function builtinRegistry() {
  const modules = fileURLToPath(
    new URL("../../../../tools/computer-use/node_modules/", import.meta.url),
  );
  const noArgs = {
    type: "object",
    properties: { args: { type: "array", maxItems: 0 } },
    required: ["args"],
    additionalProperties: false,
  };
  return registrySchema.parse({
    version: 1,
    shell_commands: {
      pwd: { command: "/bin/pwd", fixed_args: [], arguments_schema: noArgs },
      "git-status": {
        command: "/usr/bin/git",
        fixed_args: ["-c", "core.fsmonitor=false", "status", "--short"],
        arguments_schema: noArgs,
      },
      "node-version": {
        command: process.execPath,
        fixed_args: ["--version"],
        arguments_schema: noArgs,
      },
    },
    adapters: [
      {
        id: "chrome",
        label: "Isolated Chrome DevTools",
        kind: "browser",
        enabled: true,
        command: process.execPath,
        args: [
          modules + "chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js",
          "--isolated",
          "--no-usage-statistics",
          "--no-performance-crux",
          "--no-source-maps",
        ],
        tools: {
          ...rules(
            [
              "list_pages",
              "take_snapshot",
              "take_screenshot",
              "list_console_messages",
              "get_console_message",
              "list_network_requests",
              "get_network_request",
              "performance_analyze_insight",
            ],
            [
              "new_page",
              "select_page",
              "navigate_page",
              "close_page",
              "click",
              "fill",
              "fill_form",
              "type_text",
              "press_key",
              "drag",
              "hover",
              "performance_start_trace",
              "performance_stop_trace",
            ],
          ),
          double_click: {
            effect: "interactive",
            upstream: "click",
            defaults: { dblClick: true },
          },
          scroll: {
            effect: "interactive",
            upstream: "press_key",
            defaults: { key: "PageDown" },
          },
        },
        internal_tools: ["evaluate_script", "list_pages", "take_snapshot"],
      },
      {
        id: "mac",
        label: "Scoped macOS desktop",
        kind: "desktop",
        enabled: process.platform === "darwin",
        command: process.execPath,
        args: [modules + "mac-use-mcp/dist/index.js"],
        tools: {
          ...rules(
            [
              "screenshot",
              "list_windows",
              "get_ui_elements",
              "check_permissions",
              "get_screen_info",
              "get_cursor_position",
            ],
            [
              "click",
              "type_text",
              "scroll",
              "press_key",
              "drag",
              "move_mouse",
              "focus_window",
              "open_application",
            ],
          ),
          double_click: {
            effect: "interactive",
            upstream: "click",
            defaults: { click_count: 2 },
          },
        },
        internal_tools: [
          "list_windows",
          "get_ui_elements",
          "focus_window",
          "click",
        ],
      },
      {
        id: "windows",
        label: "Scoped Windows desktop",
        kind: "desktop",
        enabled: process.platform === "win32",
        command: process.execPath,
        args: [fileURLToPath(new URL("./windows-upstream.js", import.meta.url))],
        tools: {
          ...rules(
            ["screenshot", "list_windows", "get_ui_elements", "check_permissions", "get_screen_info", "get_cursor_position"],
            ["click", "type_text", "scroll", "press_key", "drag", "move_mouse", "focus_window", "open_application"],
          ),
          type_text: { effect: "interactive", arguments_schema: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 5000 }, target_app: { type: "string", maxLength: 150 }, target_window_id: { type: "integer", minimum: 1 } }, required: ["text"], additionalProperties: false } },
          screenshot: { effect: "observe", arguments_schema: { type: "object", properties: { mode: { const: "window", default: "window" }, target_app: { type: "string", maxLength: 150 }, target_window_id: { type: "integer", minimum: 1 }, max_dimension: { type: "integer", minimum: 256, maximum: 1280 }, format: { const: "jpeg" }, ruler: { const: false } }, additionalProperties: false } },
          double_click: { effect: "interactive", upstream: "click", defaults: { click_count: 2 } },
        },
        internal_tools: ["list_windows", "get_ui_elements", "focus_window", "click"],
      },
    ],
  });
}
export async function loadRegistry() {
  const path =
    process.env.CODEPILOT_MCP_ADAPTERS_FILE ??
    getDataDirectory() + "/mcp-adapters.json";
  let value: unknown;
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 256000)
      throw new Error("MCP_ADAPTER_CONFIG_INVALID");
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return builtinRegistry();
    throw new Error("MCP_ADAPTER_CONFIG_INVALID");
  }
  const parsed = registrySchema.safeParse(value);
  if (!parsed.success) throw new Error("MCP_ADAPTER_CONFIG_INVALID");
  const ids = new Set<string>();
  for (const c of parsed.data.adapters) {
    if (ids.has(c.id)) throw new Error("MCP_ADAPTER_CONFIG_INVALID");
    ids.add(c.id);
    if (
      !isAbsolute(c.command) ||
      /^(?:ba|z|fi|k)?sh$|cmd(?:\.exe)?$|powershell|pwsh|env$/i.test(
        basename(c.command),
      )
    )
      throw new Error("MCP_ADAPTER_COMMAND_DENIED");
  }
  for (const command of Object.values(parsed.data.shell_commands))
    if (
      !isAbsolute(command.command) ||
      /^(?:sudo|rm|security|osascript|(?:ba|z|fi|k)?sh|cmd(?:\.exe)?|powershell|pwsh)$/i.test(
        basename(command.command),
      )
    )
      throw new Error("MCP_SHELL_COMMAND_DENIED");
  return parsed.data;
}
/** Bind Full Trust to the local connection plus referenced credential values.
 * Only a composite digest is persisted; raw environment values never leave. */
export function adapterTrustDigest(config: AdapterConfig) {
  return configDigest({
    definition: config,
    environment: config.env_refs.map((ref) => [
      ref,
      configDigest(process.env[ref] ?? null),
    ]),
  });
}
