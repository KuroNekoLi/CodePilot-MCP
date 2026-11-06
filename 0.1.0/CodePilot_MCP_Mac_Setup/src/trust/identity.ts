import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { userInfo, homedir } from "node:os";
export type TrustIdentity = { device: string; user: string; platform: string };
let cached: TrustIdentity | undefined;
export function currentTrustIdentity(): TrustIdentity {
  if (cached) return cached;
  let machine: string;
  try {
    if (process.platform === "darwin") {
      const out = execFileSync(
        "/usr/sbin/ioreg",
        ["-rd1", "-c", "IOPlatformExpertDevice"],
        { encoding: "utf8", timeout: 3000, maxBuffer: 100000 },
      );
      machine = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] ?? "";
    } else if (process.platform === "win32") {
      const out = execFileSync(
        "reg.exe",
        [
          "query",
          "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
          "/v",
          "MachineGuid",
        ],
        { encoding: "utf8", timeout: 3000, maxBuffer: 10000 },
      );
      machine = out.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1] ?? "";
    } else machine = readFileSync("/etc/machine-id", "utf8").trim();
  } catch {
    throw Error("TRUST_DEVICE_ID_UNAVAILABLE");
  }
  if (!machine) throw Error("TRUST_DEVICE_ID_UNAVAILABLE");
  const user = userInfo();
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  cached = {
    device: hash(process.platform + "\0" + machine),
    user: hash(
      String(user.uid) + "\0" + user.username + "\0" + realpathSync(homedir()),
    ),
    platform: process.platform,
  };
  return cached;
}
export function sameIdentity(a: TrustIdentity, b: TrustIdentity) {
  return (
    a.device === b.device && a.user === b.user && a.platform === b.platform
  );
}
