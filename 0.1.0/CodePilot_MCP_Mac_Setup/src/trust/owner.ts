import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
const exec = promisify(execFile),
  proofs = new WeakSet<object>();
export type OwnerProof = { readonly kind: "native_local_owner" };
/** Only local controller code constructs this verifier; no MCP tool exposes it. */
export class LocalOwnerVerifier {
  constructor(
    private readonly authenticate: () => Promise<boolean> = async () => {
      if (process.platform !== "darwin" && process.platform !== "win32")
        throw Error("TRUST_NATIVE_AUTH_PLATFORM_UNSUPPORTED");
      try {
        const executable = process.platform === "win32"
          ? "powershell.exe"
          : fileURLToPath(new URL("../local-owner-auth", import.meta.url));
        const args = process.platform === "win32"
          ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fileURLToPath(new URL("../../native/local-owner-auth-windows.ps1", import.meta.url)), "-Authenticate"]
          : ["--authenticate"];
        const out = await exec(
          executable,
          args,
          { env: getDefaultEnvironment(), timeout: 120000, maxBuffer: 2000 },
        );
        return JSON.parse(out.stdout).ok === true;
      } catch {
        throw Error("TRUST_OWNER_AUTH_DENIED");
      }
    },
  ) {}
  async verify(): Promise<OwnerProof> {
    if (!(await this.authenticate())) throw Error("TRUST_OWNER_AUTH_DENIED");
    const proof: OwnerProof = Object.freeze({ kind: "native_local_owner" });
    proofs.add(proof);
    return proof;
  }
}
export function consumeOwnerProof(proof: OwnerProof) {
  if (!proofs.delete(proof)) throw Error("TRUST_LOCAL_OWNER_REQUIRED");
}
