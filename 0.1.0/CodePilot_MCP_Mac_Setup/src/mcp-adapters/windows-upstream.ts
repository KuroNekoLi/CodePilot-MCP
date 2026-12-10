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
const register = (name: string, inputSchema: Record<string, any>, handler: (args: any) => Promise<any> = args => invoke(name, args)) =>
  server.registerTool(name, { inputSchema }, async args => {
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
register("list_windows", { app: app.optional() });
register("get_ui_elements", { app, max_depth: z.number().int().min(1).max(8).default(5) });
register("check_permissions", {});
register("get_screen_info", {});
register("get_cursor_position", {});
register("focus_window", { app, title: z.string().max(1000).optional() }, async args => {
  focused = undefined;
  const result = await invoke("focus_window", args);
  focused = result.target;
  return result;
});
function input(tool: string, args: Record<string, unknown>) {
  if (!focused) throw new Error("WINDOWS_FOCUS_REQUIRED");
  return invoke(tool, { ...args, target: focused });
}
register("click", { ...pos, button: z.enum(["left", "right", "middle"]).default("left"), click_count: z.number().int().min(1).max(2).default(1) }, args => input("click", args));
register("move_mouse", pos, args => input("move_mouse", args));
register("scroll", { ...pos, direction: z.enum(["up", "down", "left", "right"]), amount: z.number().int().min(1).max(30).default(3) }, args => input("scroll", args));
register("press_key", { key: z.string().min(1).max(100) }, args => input("press_key", args));
register("type_text", { text: z.string().min(1).max(5000), expected_x: coord, expected_y: coord }, args => input("type_text", args));
register("drag", { start_x: coord, start_y: coord, end_x: coord, end_y: coord, duration_ms: z.number().int().min(100).max(3000).default(600) }, args => input("drag", args));
register("open_application", { name: z.enum(["Notepad", "notepad", "Calculator", "calc", "Paint", "mspaint"]) });
register("screenshot", { mode: z.literal("window").default("window"), window_title: z.string().min(1).max(1000), max_dimension: z.number().int().min(256).max(1280).default(1280), format: z.literal("jpeg").default("jpeg"), ruler: z.literal(false).default(false), window_id: z.number().int().positive(), expected_x: coord, expected_y: coord, expected_width: z.number().int().positive(), expected_height: z.number().int().positive() });
await server.connect(new StdioServerTransport());
