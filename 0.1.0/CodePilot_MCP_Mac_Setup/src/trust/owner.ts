import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
const exec = promisify(execFile),
  proofs = new WeakSet<object>();
export type OwnerProof = { readonly kind: "native_local_owner" };
export type OwnerAuthMethod = "native" | "windows_uac";
/** Only local controller code constructs this verifier; no MCP tool exposes it. */
export class LocalOwnerVerifier {
  constructor(
    private readonly authenticate: (method: OwnerAuthMethod) => Promise<boolean> = async (method) => {
      if (process.platform !== "darwin" && process.platform !== "win32")
        throw Error("TRUST_NATIVE_AUTH_PLATFORM_UNSUPPORTED");
      if (method === "windows_uac" && process.platform !== "win32")
        throw Error("TRUST_NATIVE_AUTH_PLATFORM_UNSUPPORTED");
      try {
        const executable = process.platform === "win32"
          ? "powershell.exe"
          : fileURLToPath(new URL("../local-owner-auth", import.meta.url));
        const helper = method === "windows_uac"
          ? "../../native/local-owner-uac-windows.ps1"
          : "../../native/local-owner-auth-windows.ps1";
        const args = process.platform === "win32"
          ? [
              "-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
              "-File", fileURLToPath(new URL(helper, import.meta.url)),
              "-Authenticate",
            ]
          : ["--authenticate"];
        const out = await exec(
          executable,
          args,
          { env: getDefaultEnvironment(), timeout: 120000, maxBuffer: 2000 },
        );
        return JSON.parse(out.stdout).ok === true;
      } catch (error) {
        if (error && typeof error === "object") {
          const failure = error as { stderr?: unknown; killed?: boolean };
          const stderr = String(failure.stderr ?? "").trim();
          if (/^TRUST_OWNER_AUTH_DENIED_[A-Z0-9_]+$/.test(stderr))
            throw Error(stderr);
          if (process.platform === "win32")
            throw Error(failure.killed
              ? method === "windows_uac"
                ? "TRUST_OWNER_AUTH_DENIED_UAC_TIMEOUT"
                : "TRUST_OWNER_AUTH_DENIED_WINRT_TIMEOUT"
              : "TRUST_OWNER_AUTH_DENIED_WINDOWS_HELPER");
        }
        throw Error("TRUST_OWNER_AUTH_DENIED");
      }
    },
  ) {}
  async verify(method: OwnerAuthMethod = "native"): Promise<OwnerProof> {
    if (!(await this.authenticate(method))) throw Error("TRUST_OWNER_AUTH_DENIED");
    const proof: OwnerProof = Object.freeze({ kind: "native_local_owner" });
    proofs.add(proof);
    return proof;
  }
}
export function consumeOwnerProof(proof: OwnerProof) {
  if (!proofs.delete(proof)) throw Error("TRUST_LOCAL_OWNER_REQUIRED");
}
