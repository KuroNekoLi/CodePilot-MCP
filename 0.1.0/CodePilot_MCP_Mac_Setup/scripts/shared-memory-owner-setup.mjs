#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPOS = [
  "KuroNekoLi/CodePilot-MCP",
  "KuroNekoLi/english_learning_player",
];
const DEFAULT_TENANT = "kuronekoli-memory";
const DEFAULT_PORT = 18443;
const DEFAULT_VPS_HOME = "/var/lib/codepilot-shared-memory";
const GRANT_DURATION_MS = 360 * 24 * 60 * 60 * 1000;

function configDir() {
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "CodePilotMCP");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "CodePilotMCP");
  }
  throw new Error("Unsupported OS for CodePilot owner setup.");
}

function findOpenssl() {
  const candidates = process.platform === "win32"
    ? ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe"]
    : ["openssl", "/usr/bin/openssl"];
  for (const bin of candidates) {
    const res = spawnSync(bin, ["version"], { stdio: "ignore", windowsHide: true });
    if (!res.error && res.status === 0) return bin;
  }
  throw new Error("OpenSSL binary not found.");
}

function resolveSshProfile(explicitTarget, explicitKey) {
  if (explicitTarget && explicitKey) return { ssh_target: explicitTarget, ssh_identity: explicitKey };
  const dir = configDir();
  for (const file of ["owner-authorization.json", "automatic-runtime-update.json"]) {
    const p = join(dir, file);
    if (!existsSync(p)) continue;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (raw?.ssh_target && raw?.ssh_identity) {
      return { ssh_target: raw.ssh_target, ssh_identity: raw.ssh_identity };
    }
  }
  throw new Error("Persisted Owner SSH profile not found.");
}

function ghApi(apiPath) {
  const out = execFileSync("gh", ["api", "--hostname", "github.com", apiPath], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function writePrivate(filePath, content, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, content, { encoding: "utf8", mode });
  if (process.platform !== "win32") chmodSync(filePath, mode);
}

function certFingerprintSha256(pemPath) {
  const cert = new X509Certificate(readFileSync(pemPath));
  return cert.fingerprint256.replace(/:/g, "").toLowerCase();
}

function certValidForDays(pemPath, minDays = 60) {
  if (!existsSync(pemPath)) return false;
  try {
    const cert = new X509Certificate(readFileSync(pemPath));
    const end = Date.parse(cert.validTo);
    return Number.isFinite(end) && end - Date.now() > minDays * 86400_000;
  } catch {
    return false;
  }
}

function ensureOwnerPki(tlsDir, openssl) {
  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const ssl = (...args) =>
    execFileSync(openssl, args, { cwd: tlsDir, stdio: "ignore", timeout: 20000, windowsHide: true });

  const caPem = join(tlsDir, "ca.pem");
  const caKey = join(tlsDir, "ca.key");
  const serverPem = join(tlsDir, "server.pem");
  const serverKey = join(tlsDir, "server.key");
  const winPem = join(tlsDir, "device.pem");
  const winKey = join(tlsDir, "device.key");
  const macDir = join(tlsDir, "mac-handoff");
  mkdirSync(macDir, { recursive: true, mode: 0o700 });
  const macPem = join(macDir, "device.pem");
  const macKey = join(macDir, "device.key");

  const allValid =
    existsSync(caKey) &&
    certValidForDays(caPem, 60) &&
    existsSync(serverKey) &&
    certValidForDays(serverPem, 60) &&
    existsSync(winKey) &&
    certValidForDays(winPem, 60) &&
    existsSync(macKey) &&
    certValidForDays(macPem, 60);

  if (!allValid) {
    if (!existsSync(caKey) || !certValidForDays(caPem, 60)) {
      ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "730", "-subj", "/CN=CodePilot Shared Memory Owner CA");
      if (process.platform !== "win32") {
        chmodSync(caPem, 0o600);
        chmodSync(caKey, 0o600);
      }
    }
    const signLeaf = (keyPath, csrPath, pemPath, cn, extContent) => {
      const extPath = `${csrPath}.ext`;
      writePrivate(extPath, extContent);
      ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", csrPath, "-subj", `/CN=${cn}`);
      ssl("x509", "-req", "-in", csrPath, "-CA", caPem, "-CAkey", caKey, "-CAcreateserial", "-out", pemPath, "-days", "365", "-extfile", extPath);
      if (process.platform !== "win32") {
        chmodSync(keyPath, 0o600);
        chmodSync(pemPath, 0o600);
      }
    };
    signLeaf(serverKey, join(tlsDir, "server.csr"), serverPem, "127.0.0.1", "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
    signLeaf(winKey, join(tlsDir, "device.csr"), winPem, "windows-memory-v1", "extendedKeyUsage=clientAuth\n");
    signLeaf(macKey, join(macDir, "device.csr"), macPem, "mac-memory-v1", "extendedKeyUsage=clientAuth\n");
  }

  return { caPem, serverPem, serverKey, winPem, winKey, macPem, macKey, macDir };
}

function runSsh(ssh, script, stdinText) {
  const args = [
    "-F", process.platform === "win32" ? "NUL" : "/dev/null",
    "-T",
    "-i", ssh.ssh_identity,
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=15",
    ssh.ssh_target,
    script,
  ];
  return execFileSync(process.platform === "win32" ? "ssh" : "/usr/bin/ssh", args, {
    input: stdinText,
    encoding: "utf8",
    timeout: 120000,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function scpUpload(ssh, localPath, remotePath) {
  const args = [
    "-F", process.platform === "win32" ? "NUL" : "/dev/null",
    "-i", ssh.ssh_identity,
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=15",
    localPath,
    `${ssh.ssh_target}:${remotePath}`,
  ];
  execFileSync(process.platform === "win32" ? "scp" : "/usr/bin/scp", args, {
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function repoKey(tenantId, repositoryId) {
  const key = createHash("sha256")
    .update(JSON.stringify(["memory-v3", "github", "github.com", tenantId, String(repositoryId)]))
    .digest("hex");
  return `repo_${key}`;
}

function parseFlags(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length) {
      flags[a.slice(2)] = argv[++i];
    } else {
      pos.push(a);
    }
  }
  return { cmd: pos[0] || "verify", flags };
}

async function provision(flags) {
  const image = flags.image;
  if (!image || !/^ghcr\.io\/kuronekoli\/codepilot-shared-memory@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("Pass --image ghcr.io/kuronekoli/codepilot-shared-memory@sha256:<64-hex>.");
  }
  const port = Number(flags.port || DEFAULT_PORT);
  const tenantId = flags.tenant || DEFAULT_TENANT;
  const vpsHome = flags["vps-home"] || DEFAULT_VPS_HOME;
  const ssh = resolveSshProfile(flags["ssh-target"], flags["ssh-key"]);
  const openssl = findOpenssl();

  const user = ghApi("/user");
  const accountId = String(user.id);
  const repos = [];
  for (const fullName of DEFAULT_REPOS) {
    const r = ghApi(`/repos/${fullName}`);
    if (r.permissions?.admin !== true) {
      throw new Error(`GitHub admin permission required for ${fullName}.`);
    }
    repos.push({
      full_name: String(r.full_name).toLowerCase(),
      repository_id: String(r.id),
      repository_key: repoKey(tenantId, r.id),
      short: fullName.toLowerCase().includes("english_learning_player") ? "elp" : "cp",
    });
  }

  const localBase = join(configDir(), "shared-memory-v3");
  const pki = ensureOwnerPki(localBase, openssl);
  const winFp = certFingerprintSha256(pki.winPem);
  const macFp = certFingerprintSha256(pki.macPem);

  // Upload ONLY CA public cert, VPS server cert/key, and device PUBLIC certs (no ca.key or device private keys).
  runSsh(
    ssh,
    `bash -lc 'set -euo pipefail; mkdir -p "${vpsHome}/tls" "${vpsHome}/state"; chmod 700 "${vpsHome}" "${vpsHome}/tls" "${vpsHome}/state"'`,
  );
  scpUpload(ssh, pki.caPem, `${vpsHome}/tls/ca.pem`);
  scpUpload(ssh, pki.serverPem, `${vpsHome}/tls/server.pem`);
  scpUpload(ssh, pki.serverKey, `${vpsHome}/tls/server.key`);
  scpUpload(ssh, pki.winPem, `${vpsHome}/tls/device-windows.pem`);
  scpUpload(ssh, pki.macPem, `${vpsHome}/tls/device-mac.pem`);

  const composeText = [
    "# Owner-managed, separately authorized production shared-memory service.",
    "services:",
    "  shared-memory:",
    "    profiles: [owner-enabled]",
    "    image: ${SHARED_MEMORY_IMAGE:?reviewed immutable image digest required}",
    '    user: "${SHARED_MEMORY_UID:?owner uid required}:${SHARED_MEMORY_GID:?owner gid required}"',
    "    network_mode: host",
    "    read_only: true",
    "    cap_drop: [ALL]",
    "    security_opt: [no-new-privileges:true]",
    "    mem_limit: 192m",
    "    pids_limit: 64",
    '    restart: "unless-stopped"',
    "    environment:",
    '      CODEPILOT_SHARED_MEMORY_SERVER_ENABLED: "1"',
    "      CODEPILOT_SHARED_MEMORY_SERVER_CONFIG: ${SHARED_MEMORY_HOME:?absolute owner home required}/state/server.json",
    "    volumes:",
    "      - type: bind",
    "        source: ${SHARED_MEMORY_HOME}/tls",
    "        target: ${SHARED_MEMORY_HOME}/tls",
    "        read_only: true",
    "      - type: bind",
    "        source: ${SHARED_MEMORY_HOME}/state",
    "        target: ${SHARED_MEMORY_HOME}/state",
    "",
  ].join("\n");

  const releaseEnvText = [
    `SHARED_MEMORY_IMAGE=${image}`,
    `SHARED_MEMORY_HOME=${vpsHome}`,
    "SHARED_MEMORY_UID=1000",
    "SHARED_MEMORY_GID=1000",
    "",
  ].join("\n");

  const expiresAt = Date.now() + GRANT_DURATION_MS;
  const grantSpec = {
    tenant_id: tenantId,
    account_id: accountId,
    port,
    expires_at: expiresAt,
    devices: [
      { device_id: "windows-memory-v1", fingerprint_sha256: winFp },
      { device_id: "mac-memory-v1", fingerprint_sha256: macFp },
    ],
    repositories: repos,
  };

  // Remote node script executed inside the immutable GHCR container to idempotently install/renew grants without losing data.
  const remoteBootstrapJs = `
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { CentralMemoryStore } from "./dist/memory/shared/central-store.js";
import { resolveRepositoryIdentity } from "./dist/memory/shared/repository-identity.js";
import Database from "better-sqlite3";

const spec = JSON.parse(readFileSync("${vpsHome}/state/.grant-spec.json", "utf8"));
const dbPath = "${vpsHome}/state/memory.sqlite3";
const store = new CentralMemoryStore(dbPath);
store.close();

const rawDb = new Database(dbPath, { timeout: 5000 });
const bindings = [];
try {
  const realStore = new CentralMemoryStore(dbPath);
  try {
    for (const repo of spec.repositories) {
      const identity = resolveRepositoryIdentity(
        spec.tenant_id,
        { host: "github.com", full_name: repo.full_name },
        { id: repo.repository_id, full_name: repo.full_name, can_read: true }
      );
      for (const dev of spec.devices) {
        const prev = rawDb.prepare("SELECT MAX(generation) AS gen FROM grants WHERE repository_key=? AND device_id=?").get(identity.repository_key, dev.device_id);
        const generation = prev && prev.gen ? prev.gen + 1 : 1;
        const enrollment_id = dev.device_id + "-" + repo.short + "-g" + generation;
        realStore.installGrant({
          tenant_id: spec.tenant_id,
          device_id: dev.device_id,
          account_id: spec.account_id,
          enrollment_id,
          generation,
          repository: identity,
          access: "write",
          reviewer: true,
          expires_at: spec.expires_at,
        });
        bindings.push({
          fingerprint_sha256: dev.fingerprint_sha256,
          repository_key: identity.repository_key,
          principal: {
            tenant_id: spec.tenant_id,
            device_id: dev.device_id,
            account_id: spec.account_id,
            enrollment_id,
            generation,
          },
        });
      }
    }
  } finally {
    realStore.close();
  }
} finally {
  rawDb.close();
}

const serverJson = {
  database: "${vpsHome}/state/memory.sqlite3",
  host: "127.0.0.1",
  port: spec.port,
  ca_file: "${vpsHome}/tls/ca.pem",
  cert_file: "${vpsHome}/tls/server.pem",
  key_file: "${vpsHome}/tls/server.key",
  bindings,
};
writeFileSync("${vpsHome}/state/server.json.tmp", JSON.stringify(serverJson, null, 2) + "\\n", { mode: 0o600 });
renameSync("${vpsHome}/state/server.json.tmp", "${vpsHome}/state/server.json");
console.log(JSON.stringify({ ok: true, bindings: bindings.map(b => ({ repo: b.repository_key, device: b.principal.device_id, enrollment_id: b.principal.enrollment_id, generation: b.principal.generation })) }));
`;

  const remoteScript = [
    "set -euo pipefail",
    `umask 077`,
    `cd "${vpsHome}"`,
    `chmod 600 tls/ca.pem tls/server.pem tls/server.key tls/device-windows.pem tls/device-mac.pem`,
    `cat > compose.yml <<'EOF_COMPOSE'\n${composeText}EOF_COMPOSE`,
    `cat > release.env <<'EOF_ENV'\n${releaseEnvText}EOF_ENV`,
    `cat > state/.grant-spec.json <<'EOF_SPEC'\n${JSON.stringify(grantSpec, null, 2)}\nEOF_SPEC`,
    `chmod 600 compose.yml release.env state/.grant-spec.json`,
    `sudo -n docker pull "${image}"`,
    `result=$(sudo -n docker run --rm -i --user 1000:1000 --mount "type=bind,source=${vpsHome},target=${vpsHome}" -w /app "${image}" node --input-type=module - <<'EOF_JS'\n${remoteBootstrapJs}\nEOF_JS)`,
    `rm -f state/.grant-spec.json`,
    `sudo -n docker compose -p codepilot-shared-memory --env-file release.env -f compose.yml --profile owner-enabled up -d --force-recreate`,
    `sleep 2`,
    `sudo -n docker ps --filter "name=codepilot-shared-memory" --format "{{.Names}}|{{.Status}}|{{.Image}}"`,
    `ss -H -ltn "sport = :${port}"`,
    `echo "PROVISION_RESULT=$result"`,
  ].join("\n");

  const sshOut = runSsh(ssh, "bash -s", remoteScript);
  const match = /PROVISION_RESULT=(\{.*\})/.exec(sshOut);
  if (!match?.[1]) {
    throw new Error(`Unexpected VPS provision output: ${sshOut}`);
  }
  const prov = JSON.parse(match[1]);

  const makeClientConfig = (deviceId, tlsDirPath, sshCfg) => ({
    schema: 2,
    tenant_id: tenantId,
    account_id: accountId,
    device_id: deviceId,
    tls: {
      origin: `https://127.0.0.1:${port}`,
      ca_file: join(tlsDirPath, "ca.pem"),
      cert_file: join(tlsDirPath, "device.pem"),
      key_file: join(tlsDirPath, "device.key"),
    },
    ssh_tunnel: sshCfg,
    repositories: repos.map((r) => {
      const b = prov.bindings.find((x) => x.repo === r.repository_key && x.device === deviceId);
      if (!b) throw new Error(`Missing binding for ${deviceId} ${r.full_name}`);
      return {
        full_name: r.full_name,
        repository_id: r.repository_id,
        enrollment_id: b.enrollment_id,
        generation: b.generation,
        access: "write",
        reviewer: true,
      };
    }),
  });

  const winClientCfg = makeClientConfig("windows-memory-v1", localBase, {
    ssh_target: ssh.ssh_target,
    ssh_identity: ssh.ssh_identity,
    local_port: port,
    remote_port: port,
  });
  writePrivate(join(localBase, "client.json"), JSON.stringify(winClientCfg, null, 2) + "\n");

  // Prepare Mac handoff bundle (device-mac cert/key + ca.pem + install script)
  writePrivate(join(pki.macDir, "ca.pem"), readFileSync(pki.caPem, "utf8"));
  const macAppDir = "$HOME/Library/Application Support/CodePilotMCP/shared-memory-v3";
  const macInstallSh = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'DIR="$(cd "$(dirname "$0")" && pwd)"',
    'DEST="$HOME/Library/Application Support/CodePilotMCP/shared-memory-v3"',
    'mkdir -p "$DEST/shared-cache"',
    'chmod 700 "$HOME/Library/Application Support/CodePilotMCP" "$DEST" "$DEST/shared-cache"',
    'cp "$DIR/ca.pem" "$DIR/device.pem" "$DIR/device.key" "$DEST/"',
    'chmod 600 "$DEST/ca.pem" "$DEST/device.pem" "$DEST/device.key"',
    `cat > "$DEST/client.json" <<EOF_JSON`,
    JSON.stringify({
      schema: 2,
      tenant_id: tenantId,
      account_id: accountId,
      device_id: "mac-memory-v1",
      tls: {
        origin: `https://127.0.0.1:${port}`,
        ca_file: "__DEST__/ca.pem",
        cert_file: "__DEST__/device.pem",
        key_file: "__DEST__/device.key",
      },
      ssh_tunnel: {
        ssh_target: ssh.ssh_target,
        ssh_identity: "__SSH_KEY__",
        local_port: port,
        remote_port: port,
      },
      repositories: repos.map((r) => {
        const b = prov.bindings.find((x) => x.repo === r.repository_key && x.device === "mac-memory-v1");
        return {
          full_name: r.full_name,
          repository_id: r.repository_id,
          enrollment_id: b.enrollment_id,
          generation: b.generation,
          access: "write",
          reviewer: true,
        };
      }),
    }, null, 2)
      .replaceAll("__DEST__", "${DEST}")
      .replaceAll("__SSH_KEY__", "${HOME}/.ssh/ovh-vps-ed25519"),
    "EOF_JSON",
    'chmod 600 "$DEST/client.json"',
    'echo "Mac shared-memory-v3 configured at $DEST/client.json"',
    "",
  ].join("\n");
  writePrivate(join(pki.macDir, "install-mac-shared-memory.sh"), macInstallSh, 0o700);

  console.log(JSON.stringify({
    ok: true,
    action: "provision",
    image,
    vps_home: vpsHome,
    port,
    windows_config: join(localBase, "client.json"),
    mac_handoff_dir: pki.macDir,
    repositories: repos.map((r) => r.full_name),
    bindings: prov.bindings,
  }, null, 2));
}

async function migrate() {
  const { listApprovedProjects } = await import("../dist/workspace/registry.js");
  const {
    closeSharedMemoryRuntime,
    listApprovedLocalClaimsForProject,
    resolveSharedTarget,
    syncApprovedMemoryToShared,
    syncAndSearchShared,
  } = await import("../dist/memory/shared/client-runtime.js");

  try {
    const projects = await listApprovedProjects();
    const seenFingerprints = new Set();
    const summary = [];
    for (const proj of projects) {
      const target = await resolveSharedTarget(proj.project_id).catch(() => null);
      if (!target) continue;
      const claims = await listApprovedLocalClaimsForProject(proj.project_id);
      let pushed = 0;
      let skippedDup = 0;
      let errors = 0;
      for (const item of claims) {
        const fp = `${target.repository_key}:${createHash("sha256").update(JSON.stringify(item.claim)).digest("hex")}`;
        if (seenFingerprints.has(fp)) {
          skippedDup++;
          continue;
        }
        seenFingerprints.add(fp);
        const res = await syncApprovedMemoryToShared(proj.project_id, item.local_memory_id);
        if (res.status === "synced") pushed++;
        else errors++;
      }
      const check = await syncAndSearchShared(proj.project_id, "CodePilot", 5);
      summary.push({
        project_id: proj.project_id,
        full_name: target.full_name,
        local_eligible: claims.length,
        synced_or_deduped: pushed,
        worktree_deduped: skippedDup,
        errors,
        central_high_water: check?.high_water ?? null,
      });
    }
    console.log(JSON.stringify({ ok: true, action: "migrate", summary }, null, 2));
  } finally {
    closeSharedMemoryRuntime();
  }
}

async function verify() {
  const { listApprovedProjects } = await import("../dist/workspace/registry.js");
  const {
    closeSharedMemoryRuntime,
    resolveSharedTarget,
    getSyncedSharedCacheForProject,
  } = await import("../dist/memory/shared/client-runtime.js");
  try {
    const projects = await listApprovedProjects();
    const seenRepo = new Set();
    const results = [];
    for (const proj of projects) {
      const target = await resolveSharedTarget(proj.project_id).catch(() => null);
      if (!target || seenRepo.has(target.repository_key)) continue;
      seenRepo.add(target.repository_key);
      const ready = await getSyncedSharedCacheForProject(proj.project_id);
      const st = ready?.cache.status();
      results.push({
        project_id: proj.project_id,
        full_name: target.full_name,
        repository_key: target.repository_key,
        offline: ready?.offline ?? true,
        cursor: st?.cursor ?? 0,
        high_water: st?.high_water ?? 0,
        epoch: st?.epoch ?? null,
        sync: ready?.sync ?? null,
      });
    }
    console.log(JSON.stringify({ ok: true, action: "verify", results }, null, 2));
  } finally {
    closeSharedMemoryRuntime();
  }
}

const { cmd, flags } = parseFlags(process.argv.slice(2));
if (cmd === "provision") {
  await provision(flags);
} else if (cmd === "migrate") {
  await migrate();
} else if (cmd === "verify") {
  await verify();
} else {
  throw new Error(`Unknown subcommand: ${cmd}`);
}
