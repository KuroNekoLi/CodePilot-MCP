import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

if (process.platform !== "win32") throw new Error("WINDOWS_DESKTOP_PLATFORM_REQUIRED");
const helper = fileURLToPath(new URL("./windows-desktop.exe", import.meta.url));
const server = new McpServer({ name: "codepilot-windows-desktop", version: "1.0.0" });
type Target = { id: number; pid: number; app: string; title: string };
let focused: Target | undefined;

function invoke(tool: string, args: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = Buffer.alloc(0), settled = false;
    const finish = (error?: Error, data?: any) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(data);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error("WINDOWS_DESKTOP_TIMEOUT")); }, 20000);
    child.stdout.on("data", (part: Buffer) => {
      if (out.length + part.length > 8 * 1024 * 1024) { child.kill(); finish(new Error("WINDOWS_DESKTOP_RESULT_LIMIT")); }
      else out = Buffer.concat([out, part]);
    });
    child.stderr.resume();
    child.on("error", () => finish(new Error("WINDOWS_DESKTOP_START_FAILED")));
    child.stdin.on("error", () => finish(new Error("WINDOWS_DESKTOP_INPUT_FAILED")));
    child.on("close", code => {
      if (code !== 0) { finish(new Error("WINDOWS_DESKTOP_NATIVE_FAILED")); return; }
      try {
        const data = JSON.parse(out.toString("utf8"));
        if (data?.error) { finish(new Error(/^WINDOWS_[A-Z_]+$/.test(data.error) ? data.error : "WINDOWS_DESKTOP_NATIVE_FAILED")); return; }
        finish(undefined, data);
      } catch { finish(new Error("WINDOWS_DESKTOP_RESULT_INVALID")); }
    });
    child.stdin.end(JSON.stringify({ tool, args, parent_pid: process.pid }));
  });
}

const app = z.string().min(1).max(150);
const coord = z.number().int().min(-100000).max(100000);
const pos = { x: coord, y: coord };
type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};
const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const safeWrite: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const destructiveInput: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const register = (
  name: string,
  meta: { title: string; description: string; annotations: ToolAnnotations },
  inputSchema: Record<string, any>,
  handler: (args: any) => Promise<any> = args => invoke(name, args),
) =>
  server.registerTool(name, { ...meta, inputSchema }, async args => {
    try {
      const data = await handler(args);
      if (name === "screenshot") {
        if (typeof data.jpeg !== "string") throw new Error("WINDOWS_SCREENSHOT_INVALID");
        return { content: [{ type: "image" as const, data: data.jpeg, mimeType: "image/jpeg" }] };
      }
      // Text only: Gateway filters scoped data before forwarding. Do not duplicate unfiltered structuredContent.
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
    } catch (e) {
      focused = undefined;
      const message = e instanceof Error && /^WINDOWS_[A-Z_]+$/.test(e.message) ? e.message : "WINDOWS_DESKTOP_NATIVE_FAILED";
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  });
register("list_windows", { title: "List open Windows application windows", description: "Read-only enumeration of open windows on Windows, optionally filtered by application name.", annotations: readOnly }, { app: app.optional() });
register("get_ui_elements", { title: "Inspect Windows UI Automation tree", description: "Read-only inspection of UI Automation elements for an allowed Windows application.", annotations: readOnly }, { app, max_depth: z.number().int().min(1).max(8).default(5) });
register("check_permissions", { title: "Check Windows desktop automation permissions", description: "Read-only check of Windows UI automation permissions and helper readiness.", annotations: readOnly }, {});
register("get_screen_info", { title: "Read Windows screen dimensions and scaling", description: "Read-only query of display bounds and DPI scaling on Windows.", annotations: readOnly }, {});
register("get_cursor_position", { title: "Read current Windows cursor coordinates", description: "Read-only query of the current mouse pointer position.", annotations: readOnly }, {});
register("focus_window", { title: "Focus a Windows application window", description: "Bring a granted Windows application window to the foreground for subsequent desktop actions.", annotations: safeWrite }, { app, title: z.string().max(1000).optional() }, async args => {
  focused = undefined;
  const result = await invoke("focus_window", args);
  focused = result.target;
  return result;
});
function input(tool: string, args: Record<string, unknown>) {
  if (!focused) throw new Error("WINDOWS_FOCUS_REQUIRED");
  return invoke(tool, { ...args, target: focused });
}
register("click", { title: "Click inside focused Windows window", description: "Send a mouse click at the specified coordinates in the focused window.", annotations: destructiveInput }, { ...pos, button: z.enum(["left", "right", "middle"]).default("left"), click_count: z.number().int().min(1).max(2).default(1) }, args => input("click", args));
register("move_mouse", { title: "Move mouse cursor inside focused window", description: "Move the mouse pointer to target coordinates within the focused window.", annotations: safeWrite }, pos, args => input("move_mouse", args));
register("scroll", { title: "Scroll inside focused Windows window", description: "Send scroll input at coordinates inside the focused window.", annotations: destructiveInput }, { ...pos, direction: z.enum(["up", "down", "left", "right"]), amount: z.number().int().min(1).max(30).default(3) }, args => input("scroll", args));
register("press_key", { title: "Press a key in focused Windows window", description: "Send a keyboard key press to the focused window.", annotations: destructiveInput }, { key: z.string().min(1).max(100) }, args => input("press_key", args));
register("type_text", { title: "Type text into focused Windows window", description: "Type non-sensitive text at expected coordinates in the focused window.", annotations: destructiveInput }, { text: z.string().min(1).max(5000), expected_x: coord, expected_y: coord }, args => input("type_text", args));
register("drag", { title: "Drag mouse inside focused Windows window", description: "Perform a mouse drag operation between two points inside the focused window.", annotations: destructiveInput }, { start_x: coord, start_y: coord, end_x: coord, end_y: coord, duration_ms: z.number().int().min(100).max(3000).default(600) }, args => input("drag", args));
register("open_application", { title: "Launch an allowlisted Windows utility", description: "Open one of the allowlisted built-in Windows applications (Notepad, Calculator, Paint).", annotations: destructiveInput }, { name: z.enum(["Notepad", "notepad", "Calculator", "calc", "Paint", "mspaint"]) });
register("screenshot", { title: "Capture focused Windows window screenshot", description: "Capture a bounded JPEG screenshot of a verified Windows window.", annotations: readOnly }, { mode: z.literal("window").default("window"), window_title: z.string().min(1).max(1000), max_dimension: z.number().int().min(256).max(1280).default(1280), format: z.literal("jpeg").default("jpeg"), ruler: z.literal(false).default(false), window_id: z.number().int().positive(), expected_x: coord, expected_y: coord, expected_width: z.number().int().positive(), expected_height: z.number().int().positive() });
await server.connect(new StdioServerTransport());
