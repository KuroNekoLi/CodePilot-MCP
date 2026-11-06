import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
// Read-only native identity lookup. App names are argv data, never interpolated code.
const processes = new Map<string, string>();
const SCRIPT =
  'ObjC.import("AppKit"); function run(argv) { const path=$.NSWorkspace.sharedWorkspace.fullPathForApplication(argv[0]); if (!path) return JSON.stringify({name:argv[0]}); const bundle=$.NSBundle.bundleWithPath(path).bundleIdentifier; const apps=$.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle); const app=apps.count?apps.objectAtIndex(0):null; const name=app?app.localizedName.js:argv[0]; const se=Application("System Events"); const matches=app?se.processes.whose({unixId:Number(app.processIdentifier)}).name():[]; return JSON.stringify({name,process_name:matches.length?matches[0]:argv[0],bundle_id:bundle.js}); }';
export async function canonicalApp(name: string, fullTrust = false) {
  if (process.platform !== "darwin") return name;
  try {
    const output = await exec(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", SCRIPT, name],
      { timeout: 3000, maxBuffer: 4096 },
    );
    const app = JSON.parse(output.stdout) as {
      name: string;
      bundle_id?: string;
      process_name?: string;
    };
    if (
      !fullTrust &&
      /^(?:com\.apple\.(?:Terminal|systempreferences|keychainaccess|Passwords|mail|MobileSMS|securityagent)|com\.googlecode\.iterm2)$/i.test(
        app.bundle_id ?? "",
      )
    )
      throw new Error("MCP_HIGH_RISK_APP_DENIED");
    if (typeof app.name !== "string" || !app.name || app.name.length > 150)
      throw new Error("MCP_APP_SCOPE_UNVERIFIED");
    processes.set(app.name, app.process_name ?? name);
    processes.set(name, app.process_name ?? name);
    return app.name;
  } catch (e) {
    if (e instanceof Error && /^MCP_/.test(e.message)) throw e;
    throw new Error("MCP_APP_SCOPE_UNVERIFIED");
  }
}

export function nativeProcessApp(name: string) {
  return processes.get(name) ?? name;
}
