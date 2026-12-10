import { centralTrust } from "../trust/manager.js";
import { getProjectMetadata } from "../workspace/registry.js";
import { nativeProcessApp, canonicalApp } from "./native-scope.js";
import sharp from "sharp";
import { resolve, isAbsolute, relative, sep, dirname } from "node:path";
import { realpath } from "node:fs/promises";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type { AdapterConfig } from "./config.js";
import type { Session } from "./sessions.js";
import type { RawCall } from "./manager.js";
import { resultJson } from "./forward.js";
const risk =
  /password|passwd|secret|token|credential|one.?time|\botp\b|payment|transfer|wire money|place order|confirm|submit|purchase|send|commit|push|delete|erase|security setting|密碼|驗證碼|匯款|轉帳|付款|下單|刪除|清空|安全設定/i;
const safeKey =
  /^(?:tab|escape|esc|pageup|pagedown|(?:up|down|left|right)(?:arrow)?|home|end|(?:cmd|command|meta|control|ctrl)\+(?:a|f)|(?:shift\+)?tab)$/i;
const states = new WeakMap<
  Session,
  {
    window?: any;
    textPoint?: { x: number; y: number };
    viewport?: { width: number; height: number };
    masks?: Array<{ x: number; y: number; width: number; height: number }>;
    desktopMasks?: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
    capture?: { x: number; y: number; width: number; height: number };
  }
>();
export function desktopScreenshotTarget(session: Session) {
  const state = states.get(session),
    window = state?.window,
    bounds = state?.capture;
  if (
    !window ||
    !bounds ||
    !Number.isSafeInteger(window.id) ||
    window.id <= 0
  )
    return undefined;
  return {
    windowId: window.id as number,
    bounds: {
      x: Number(bounds.x),
      y: Number(bounds.y),
      width: Number(bounds.width),
      height: Number(bounds.height),
    },
  };
}
const text = (r: CallToolResult) =>
  r.content
    .filter((c) => c.type === "text")
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("\n");
const check = (r: CallToolResult) => {
  if (r.isError) throw new Error("MCP_SCOPE_OBSERVATION_FAILED");
  return r;
};
const originAllowed = (session: Session, url: string) => {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("MCP_ORIGIN_DENIED");
  }
  if (!session.scope.origins.includes(u.origin) || u.username || u.password)
    throw new Error("MCP_ORIGIN_DENIED");
};
const ownPath = async (root: string, value: string) => {
  const within = (p: string) => {
    const r = relative(root, p);
    if (r === ".." || r.startsWith(".." + sep) || isAbsolute(r))
      throw new Error("MCP_PROJECT_PATH_DENIED");
  };
  let p = resolve(root, value);
  within(p);
  // Resolve the nearest existing ancestor too, so a new file below an escaping
  // symlink cannot bypass the project boundary.
  for (;;) {
    try {
      within(await realpath(p));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const parent = dirname(p);
      if (parent === p) throw new Error("MCP_PROJECT_PATH_DENIED");
      p = parent;
    }
  }
};
const PAGE_INFO = `() => ({origin:location.origin,href:location.href,width:innerWidth,height:innerHeight,active:{tag:document.activeElement?.tagName,type:document.activeElement?.getAttribute('type'),label:document.activeElement?.getAttribute('aria-label')||document.activeElement?.getAttribute('name')||''},masks:[...document.querySelectorAll('input[type=password],input[autocomplete*=password],input[autocomplete=one-time-code],[data-codepilot-private]')].map(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})})`;
const ELEMENT_INFO = `el => ({tag:el.tagName,type:el.getAttribute('type'),label:[el.getAttribute('aria-label'),el.getAttribute('name'),el.textContent?.slice(0,300)].filter(Boolean).join(' '),href:el.href||null,action:el.form?.action||null})`;
async function pageInfo(session: Session, pageId: unknown, raw: RawCall) {
  if (typeof pageId !== "number" || !Number.isFinite(pageId))
    throw new Error("MCP_PAGE_REQUIRED");
  const data = resultJson(
    check(
      await raw("evaluate_script", {
        pageId,
        function: PAGE_INFO,
        waitForStableDom: false,
      }),
    ),
  );
  originAllowed(session, String(data.href));
  const state = states.get(session) ?? {};
  state.viewport = { width: data.width, height: data.height };
  state.masks = data.masks;
  states.set(session, state);
  return data;
}
function safeText(value: unknown) {
  if (
    typeof value === "string" &&
    (value.length > 10000 ||
      risk.test(value) ||
      /[\r\n]/.test(value) ||
      /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/.test(value))
  )
    throw new Error("MCP_SENSITIVE_INPUT_DENIED");
}
function rejectFields(args: Record<string, unknown>) {
  for (const key of Object.keys(args))
    if (
      /filePath|sourcePath|initScript|function|script|cookie|token|password|authorization/i.test(
        key,
      )
    )
      throw new Error("MCP_ARGUMENT_NOT_ALLOWED");
}

function elementsAt(tree: any, x: number, y: number) {
  const all: any[] = [];
  const visit = (v: any) => {
    if (!v || typeof v !== "object") return;
    if (v.role) all.push(v);
    for (const c of Object.values(v))
      if (Array.isArray(c)) c.forEach(visit);
      else if (c && typeof c === "object") visit(c);
  };
  visit(tree);
  return all.filter((e) => {
    const p = e.position ?? e,
      s = e.size ?? e;
    return (
      typeof p.x === "number" &&
      typeof p.y === "number" &&
      x >= p.x &&
      y >= p.y &&
      x <= p.x + Number(s.width ?? s.w ?? e.width ?? 0) &&
      y <= p.y + Number(s.height ?? s.h ?? e.height ?? 0)
    );
  });
}
function rect(element: any) {
  const p = element?.position,
    s = element?.size,
    width = Number(s?.width ?? s?.w ?? element?.width),
    height = Number(s?.height ?? s?.h ?? element?.height);
  return p &&
    [p.x, p.y, width, height].every(Number.isFinite) &&
    width > 0 &&
    height > 0
    ? { x: p.x, y: p.y, width, height }
    : null;
}
function overlaps(a: any, b: any) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}
function scopedAX(data: any, window: any) {
  const bounds = {
    ...window.position,
    width: window.size.w,
    height: window.size.h,
  };
  const elements = Array.isArray(data.elements) ? data.elements : [];
  const roots = elements.filter((e: any) => e.role === "AXWindow");
  const own = roots.filter((e: any) => {
    const r = rect(e);
    return (
      e.title === window.title &&
      r &&
      Math.abs(r.x - bounds.x) <= 2 &&
      Math.abs(r.y - bounds.y) <= 2 &&
      Math.abs(r.width - bounds.width) <= 2 &&
      Math.abs(r.height - bounds.height) <= 2
    );
  });
  if (own.length !== 1) throw new Error("MCP_AX_WINDOW_SCOPE_UNVERIFIED");
  const excluded = roots.filter((e: any) => e !== own[0]).map(rect);
  if (excluded.some((r: any) => !r))
    throw new Error("MCP_AX_WINDOW_SCOPE_UNVERIFIED");
  const privacy = elements
    .filter((e: any) => /AXTextField|AXTextArea|AXSearchField|AXSecureTextField/.test(e.role))
    .map(rect)
    .filter(Boolean);
  const scoped = elements.filter((element: any) => {
    const r = rect(element);
    return (
      r &&
      r.x >= bounds.x &&
      r.y >= bounds.y &&
      r.x + r.width <= bounds.x + bounds.width &&
      r.y + r.height <= bounds.y + bounds.height &&
      !excluded.some((other: any) => overlaps(r, other))
    );
  });
  return {
    ...data,
    elements: scoped,
    count: scoped.length,
    privacy_masks: [...privacy, ...excluded].filter((r: any) => overlaps(r, bounds)),
    excluded_regions: excluded,
  };
}
function pointExcluded(x: unknown, y: unknown, regions: any[] = []) {
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    regions.some(
      (r) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height,
    )
  );
}
export async function guardCall(
  config: AdapterConfig,
  session: Session,
  tool: string,
  input: Record<string, unknown>,
  raw: RawCall,
) {
  const args = { ...input };
  const full =
    centralTrust.state().mode === "full" &&
    centralTrust.isFull(await getProjectMetadata(session.project));
  if (config.kind === "project") {
    const visit = async (v: unknown, key = ""): Promise<void> => {
      if (typeof v === "string" && /path|root|file/i.test(key))
        await ownPath(session.root, v);
      else if (Array.isArray(v)) await Promise.all(v.map((x) => visit(x, key)));
      else if (v && typeof v === "object")
        await Promise.all(Object.entries(v).map(([k, x]) => visit(x, k)));
    };
    await visit(args);
    if (config.root_argument) args[config.root_argument] = session.root;
    return args;
  }
  rejectFields(args);
  if (config.kind === "browser") {
    if (
      !full &&
      config.existing_browser &&
      !session.scope.allow_existing_browser
    )
      throw new Error("MCP_EXISTING_BROWSER_NOT_AUTHORIZED");
    if (tool === "list_pages") return args;
    if (tool === "new_page") {
      originAllowed(session, String(args.url));
      args.isolatedContext = "codepilot-" + session.id;
      return args;
    }
    if (tool === "navigate_page") {
      if (args.type && args.type !== "url" && args.type !== "reload")
        throw new Error("MCP_NAVIGATION_TYPE_DENIED");
      if (args.url) originAllowed(session, String(args.url));
    }
    const page = await pageInfo(session, args.pageId, raw);
    if (["click", "fill", "hover"].includes(tool)) {
      if (typeof args.uid !== "string") throw new Error("MCP_ELEMENT_REQUIRED");
      const element = resultJson(
        check(
          await raw("evaluate_script", {
            pageId: args.pageId,
            function: ELEMENT_INFO,
            args: [args.uid],
            waitForStableDom: false,
          }),
        ),
      );
      if (
        !full &&
        risk.test(String(element.label) + " " + String(element.type))
      )
        throw new Error("MCP_HIGH_RISK_ACTION_DENIED");
      if (element.href) originAllowed(session, element.href);
      if (element.action) originAllowed(session, element.action);
      if (tool === "fill" && !full) safeText(args.value);
    }
    if (tool === "fill_form" || tool === "drag")
      throw new Error("MCP_USE_VERIFIED_SINGLE_ELEMENT");
    if (tool === "type_text") {
      if (
        !["INPUT", "TEXTAREA"].includes(page.active?.tag) ||
        (!full && risk.test(JSON.stringify(page.active)))
      )
        throw new Error("MCP_FOCUSED_INPUT_NOT_VERIFIED");
      if (!full) safeText(args.text);
      if (args.submitKey && !full)
        throw new Error("MCP_HIGH_RISK_ACTION_DENIED");
    }
    if (tool === "press_key" && !full && !safeKey.test(String(args.key)))
      throw new Error("MCP_KEY_NOT_ALLOWED");
    if (tool === "take_screenshot") {
      if (args.uid || args.fullPage)
        throw new Error("MCP_SCREENSHOT_SCOPE_DENIED");
      args.format = "jpeg";
      args.quality = 75;
      args.fullPage = false;
    }
    return args;
  }
  // Desktop: all window observations and input are restricted to the granted App/window set.
  if (config.id === "windows" && tool === "screenshot" && args.mode !== undefined && args.mode !== "window")
    throw new Error("MCP_SCREENSHOT_SCOPE_DENIED");
  if (tool === "check_permissions" || tool === "get_screen_info") return args;
  if (tool === "get_cursor_position") return args;
  let targetApp = String(
    args.target_app ?? args.app ?? session.scope.desktop[0]?.app ?? "",
  );
  delete args.target_app;
  if (!session.scope.desktop.some((t) => t.app === targetApp))
    targetApp = await canonicalApp(targetApp, full);
  const target = session.scope.desktop.find((t) => t.app === targetApp);
  if (tool === "screenshot" && args.mode === "full") {
    if (!session.scope.full_screen)
      throw new Error("MCP_SCREENSHOT_SCOPE_DENIED");
    const windows = check(await raw("list_windows", {})),
      ui = check(await raw("get_ui_elements", { max_depth: 8 }));
    if (
      /keychain|password|AXSecureTextField|one.?time.?code|security|密碼|鑰匙圈/i.test(
        text(windows) + " " + text(ui),
      )
    )
      throw new Error("MCP_SENSITIVE_WINDOW_DENIED");
    args.max_dimension = 1280;
    args.format = "jpeg";
    return args;
  }
  if (!target) throw new Error("MCP_DESKTOP_APP_DENIED");
  if (tool === "open_application") {
    if (args.name !== target.app && args.name !== nativeProcessApp(target.app))
      throw new Error("MCP_DESKTOP_APP_DENIED");
    args.name = nativeProcessApp(target.app);
    return args;
  }
  if (tool === "list_windows") {
    args.app = target.app;
    return args;
  }
  if (tool === "focus_window" && target.window_title && !target.window_id) {
    if (args.title && args.title !== target.window_title)
      throw new Error("MCP_DESKTOP_WINDOW_DENIED");
    args.app = nativeProcessApp(target.app);
    args.title = target.window_title;
    return args;
  }
  const windows = resultJson(
    check(await raw("list_windows", { app: target.app })),
  ).windows as any[];
  if (target.window_id !== undefined && args.target_window_id !== undefined && args.target_window_id !== target.window_id)
    throw new Error("MCP_DESKTOP_WINDOW_DENIED");
  const desired = target.window_id ?? args.target_window_id;
  delete args.target_window_id;
  const matches = windows.filter(
    (w) =>
      w.app === target.app &&
      (!target.window_title || w.title === target.window_title) &&
      (!desired || w.id === desired) &&
      !w.minimized,
  );
  if (matches.length !== 1) throw new Error("MCP_WINDOW_AMBIGUOUS_OR_MISSING");
  const window = matches[0];
  target.window_id = window.id;
  if (!full && risk.test(window.title))
    throw new Error("MCP_SENSITIVE_WINDOW_DENIED");
  const state = states.get(session) ?? {};
  if (state.window?.id !== window.id) delete state.textPoint;
  state.window = window;
  states.set(session, state);
  if (tool === "focus_window") {
    args.app = nativeProcessApp(target.app);
    args.title = window.title;
    return args;
  }
  if (tool === "get_ui_elements") {
    args.app = target.app;
    args.max_depth = Math.min(Number(args.max_depth ?? 5), 8);
    return args;
  }
  const ui = check(
    await raw("get_ui_elements", { app: target.app, max_depth: 8 }),
  );
  const uiData = resultJson(ui);
  if (
    /AXSecureTextField|secure.?text|password|one.?time.?code|密碼/i.test(
      text(ui),
    )
  )
    throw new Error("MCP_SENSITIVE_WINDOW_DENIED");
  const scoped = scopedAX(uiData, window);
  if (tool === "screenshot") {
    const all = resultJson(check(await raw("list_windows", {})))
      .windows as any[];
    if (all.filter((w) => w.title === window.title).length !== 1)
      throw new Error("MCP_SCREENSHOT_WINDOW_AMBIGUOUS");
    state.desktopMasks = scoped.privacy_masks;
    const mode = String(args.mode ?? "window");
    if (mode === "region") {
      if (all[0]?.id !== window.id)
        throw new Error("MCP_REGION_WINDOW_NOT_FRONTMOST");
      const x = Number(args.x),
        y = Number(args.y),
        w = Number(args.width),
        h = Number(args.height);
      if (
        !(
          x >= window.position.x &&
          y >= window.position.y &&
          w > 0 &&
          h > 0 &&
          x + w <= window.position.x + window.size.w &&
          y + h <= window.position.y + window.size.h
        )
      )
        throw new Error("MCP_COORDINATE_SCOPE_DENIED");
      state.capture = { x, y, width: w, height: h };
    } else {
      state.capture = {
        x: window.position.x,
        y: window.position.y,
        width: window.size.w,
        height: window.size.h,
      };
    }
    if (mode !== "region") {
      args.mode = "window";
      args.window_title = window.title;
    }
    args.max_dimension = 1280;
    args.format = "jpeg";
    args.ruler = false;
    return args;
  }
  await check(
    await raw("focus_window", {
      app: nativeProcessApp(target.app),
      title: window.title,
    }),
  );
  const inside = (x: unknown, y: unknown) =>
    typeof x === "number" &&
    typeof y === "number" &&
    x >= window.position.x &&
    y >= window.position.y &&
    x < window.position.x + window.size.w &&
    y < window.position.y + window.size.h &&
    !pointExcluded(x, y, scoped.excluded_regions);
  if (
    ["click", "move_mouse", "scroll"].includes(tool) &&
    !inside(args.x, args.y)
  )
    throw new Error("MCP_COORDINATE_SCOPE_DENIED");
  if (
    tool === "drag" &&
    (!inside(args.start_x, args.start_y) ||
      !inside(args.end_x, args.end_y) ||
      scoped.excluded_regions.some((region: any) =>
        overlaps(
          {
            x: Math.min(Number(args.start_x), Number(args.end_x)),
            y: Math.min(Number(args.start_y), Number(args.end_y)),
            width: Math.abs(Number(args.end_x) - Number(args.start_x)) || 1,
            height: Math.abs(Number(args.end_y) - Number(args.start_y)) || 1,
          },
          region,
        ),
      ))
  )
    throw new Error("MCP_COORDINATE_SCOPE_DENIED");
  if (tool === "press_key" && !full && !safeKey.test(String(args.key)))
    throw new Error("MCP_KEY_NOT_ALLOWED");
  if (tool === "type_text") {
    if (!full) safeText(args.text);
    if (!state.textPoint) throw new Error("MCP_FOCUSED_INPUT_NOT_VERIFIED");
    const candidates = elementsAt(
      scoped,
      state.textPoint.x,
      state.textPoint.y,
    );
    if (
      !candidates.some((e) =>
        /AXTextField|AXTextArea|AXSearchField/.test(e.role),
      ) ||
      candidates.some((e) => risk.test(String(e.title ?? e.description ?? "")))
    )
      throw new Error("MCP_FOCUSED_INPUT_NOT_VERIFIED");
    if (config.id === "windows") {
      args.expected_x = state.textPoint.x;
      args.expected_y = state.textPoint.y;
    } else {
      check(await raw("click", { ...state.textPoint }));
    }
  }
  if (tool === "click") {
    const tree = scoped,
      elements: any[] = [];
    const visit = (v: any) => {
      if (!v || typeof v !== "object") return;
      if (v.role) elements.push(v);
      for (const child of Object.values(v)) {
        if (Array.isArray(child)) child.forEach(visit);
        else if (child && typeof child === "object") visit(child);
      }
    };
    visit(tree);
    const candidates = elements.filter((e) => {
      const p = e.position ?? e,
        s = e.size ?? e;
      return (
        typeof p.x === "number" &&
        typeof p.y === "number" &&
        Number(args.x) >= p.x &&
        Number(args.y) >= p.y &&
        Number(args.x) <= p.x + Number(s.width ?? s.w ?? e.width ?? 0) &&
        Number(args.y) <= p.y + Number(s.height ?? s.h ?? e.height ?? 0)
      );
    });
    if (
      !full &&
      candidates.some((e) => risk.test(String(e.title ?? e.description ?? "")))
    )
      throw new Error("MCP_HIGH_RISK_ACTION_DENIED");
    if (!candidates.length) throw new Error("MCP_TARGET_NOT_VERIFIED");
    if (
      candidates.some((e) =>
        /AXTextField|AXTextArea|AXSearchField/.test(e.role),
      )
    )
      state.textPoint = { x: Number(args.x), y: Number(args.y) };
    else delete state.textPoint;
  }
  return args;
}
export async function filterResult(
  config: AdapterConfig,
  session: Session,
  tool: string,
  args: Record<string, unknown>,
  result: CallToolResult,
  raw: RawCall,
): Promise<CallToolResult> {
  if (result.isError) {
    const state = states.get(session);
    if (state) delete state.textPoint;
    return result;
  }
  if (config.kind === "desktop" && tool === "list_windows") {
    const data = resultJson(result);
    data.windows = data.windows.filter((w: any) =>
      session.scope.desktop.some(
        (t) =>
          w.app === t.app &&
          (t.window_id
            ? w.id === t.window_id
            : !t.window_title || w.title === t.window_title),
      ),
    );
    return {
      ...result,
      content: [{ type: "text", text: JSON.stringify(data) }],
    };
  }
  if (config.kind === "desktop" && tool === "get_ui_elements") {
    const rawData = resultJson(result),
      window = states.get(session)?.window;
    if (!window || !Array.isArray(rawData.elements))
      throw new Error("MCP_AX_WINDOW_SCOPE_UNVERIFIED");
    const data = scopedAX(rawData, window);
    return {
      ...result,
      content: [{ type: "text", text: JSON.stringify(data) }],
    };
  }
  if (config.kind === "desktop" && tool === "screenshot") {
    const state = states.get(session);
    if (state?.capture && state.desktopMasks?.length) {
      const box = state.capture,
        content = [];
      for (const c of result.content) {
        if (c.type !== "image") {
          content.push(c);
          continue;
        }
        const image = sharp(Buffer.from(c.data, "base64")),
          meta = await image.metadata(),
          sx = meta.width! / box.width,
          sy = meta.height! / box.height;
        const overlays = state.desktopMasks
          .filter((r) => overlaps(r, box))
          .map((r) => {
            const x = Math.max(r.x, box.x),
              y = Math.max(r.y, box.y),
              right = Math.min(r.x + r.width, box.x + box.width),
              bottom = Math.min(r.y + r.height, box.y + box.height);
            return {
              input: {
                create: {
                  width: Math.max(1, Math.floor((right - x) * sx)),
                  height: Math.max(1, Math.floor((bottom - y) * sy)),
                  channels: 3 as const,
                  background: "#000000",
                },
              },
              left: Math.floor((x - box.x) * sx),
              top: Math.floor((y - box.y) * sy),
            };
          });
        const bytes = await image.composite(overlays).jpeg().toBuffer();
        content.push({
          type: "image" as const,
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
        });
      }
      return { ...result, content };
    }
  }
  if (config.kind === "browser") {
    if (
      [
        "list_pages",
        "new_page",
        "close_page",
        "select_page",
        "navigate_page",
      ].includes(tool)
    ) {
      if (
        !["list_pages", "new_page", "close_page"].includes(tool) &&
        args.pageId !== undefined
      )
        await pageInfo(session, args.pageId, raw);
      const lines = text(result)
        .split("\n")
        .filter((line) => {
          const m =
            line.match(/\((https?:\/\/[^\s)]+)\)/) ??
            line.match(/^\d+:\s+(https?:\/\/\S+)/);
          if (!m) return !/^\d+:/.test(line) && !/https?:/.test(line);
          try {
            return session.scope.origins.includes(new URL(m[1]!).origin);
          } catch {
            return false;
          }
        });
      return { ...result, content: [{ type: "text", text: lines.join("\n") }] };
    }
    if (tool !== "new_page" && args.pageId !== undefined)
      await pageInfo(session, args.pageId, raw);
    if (tool === "get_network_request") {
      const safe = text(result)
        .split("\n")
        .filter(
          (line) =>
            /^(?:#|Request(?: ID| URL| Method)?[: ]|Status[: ]|Method[: ]|URL[: ]|\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|HTTP)\b)/i.test(
              line,
            ) && !/(?:authorization|cookie|token|secret|password)/i.test(line),
        )
        .slice(0, 50);
      return {
        ...result,
        content: [
          {
            type: "text",
            text:
              safe.join("\n") +
              "\n[Raw request/response headers and bodies are withheld by the Gateway privacy policy.]",
          },
        ],
      };
    }
    if (tool === "take_snapshot")
      return {
        ...result,
        content: result.content.map((c) =>
          c.type === "text"
            ? {
                ...c,
                text: c.text
                  .replace(/(?:value|valuetext)="[^"]*"/g, 'value="[REDACTED]"')
                  .split("\n")
                  .map((line) =>
                    risk.test(line)
                      ? line.replace(/"[^"]*"/g, '"[REDACTED]"')
                      : line,
                  )
                  .join("\n"),
              }
            : c,
        ),
      };
    if (tool === "take_screenshot") {
      const state = states.get(session);
      if (state?.masks?.length && state.viewport) {
        const content = [];
        for (const c of result.content) {
          if (c.type !== "image") {
            content.push(c);
            continue;
          }
          const image = sharp(Buffer.from(c.data, "base64")),
            meta = await image.metadata(),
            sx = meta.width! / state.viewport.width,
            sy = meta.height! / state.viewport.height;
          const overlays = state.masks
            .filter(
              (r) =>
                r.width > 0 &&
                r.height > 0 &&
                r.x >= 0 &&
                r.y >= 0 &&
                r.x + r.width <= state.viewport!.width &&
                r.y + r.height <= state.viewport!.height,
            )
            .map((r) => ({
              input: {
                create: {
                  width: Math.max(1, Math.ceil(r.width * sx)),
                  height: Math.max(1, Math.ceil(r.height * sy)),
                  channels: 3 as const,
                  background: "#000000",
                },
              },
              left: Math.floor(r.x * sx),
              top: Math.floor(r.y * sy),
            }));
          const buffer = await image.composite(overlays).jpeg().toBuffer();
          content.push({
            type: "image" as const,
            data: buffer.toString("base64"),
            mimeType: "image/jpeg",
          });
        }
        return { ...result, content };
      }
    }
  }
  return result;
}
