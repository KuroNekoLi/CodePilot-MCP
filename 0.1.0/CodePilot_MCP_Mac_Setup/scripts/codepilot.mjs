import {readSupervisorState,writeSupervisorState,setDesired} from './runtime-supervisor-state.mjs';
import { verifyAutoInvocation, saveAutoPin, acquireSupervisorLock, readAutoPin, assertNoRecovery, readAutoConfig, ensureRoot } from "./runtime-auto-update.mjs";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { readWorkerJournal, readWorkerRestartJournal, superviseWorkerRelease, runInstaller, updateWindowsPin, superviseCutoverWorker, ownerAdminRequest } from './worker-native-deployment.mjs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, win32, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { coordinatorReadiness } from './bbc-coordinator-tunnel.mjs';
import { applySerenaEnvironment, ensureSerenaRuntime } from './serena-runtime-lifecycle.mjs';
import { assertImmutableRelease, cleanupLegacyReleaseJobs, releaseTargetMatches, withReleaseLock, readReleaseReceipt, withReleaseReceipt, createOwnerHandoff } from './release-lifecycle.mjs';
import { main as runWindowsOwnerRecoveryCli } from './windows-owner-recovery.mjs';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tunnelPattern = /^tunnel_[a-z0-9_]{16,80}$/;
const safeName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const allowedEnv = new Set([
  'BBC_WORKFLOW_COORDINATOR_URL', 'BBC_WORKFLOW_WORKER_ID', 'BBC_WORKFLOW_ARTIFACT_DIRECTORY', 'BBC_WORKFLOW_REQUIRE_COORDINATOR', 'BBC_WORKFLOW_MODE', 'BBC_WHISPER_PATH', 'BBC_WHISPER_MODEL', 'BBC_ELP_NATIVE_VALIDATOR', 'BBC_ELP_PROJECT_ROOT', 'BBC_ELP_DART_PATH', 'BBC_WORKER_ENROLLMENT_PROVIDER', 'BBC_WORKER_ENROLLMENT_SSH_HOST', 'BBC_WORKER_ENROLLMENT_SSH_IDENTITY', 'YT_DLP_PATH', 'FFMPEG_PATH', 'FFPROBE_PATH', 'PYTHON_PATH',
  'CODEPILOT_MEMORY_LEXICAL_V2', 'CODEPILOT_MEMORY_FRESHNESS_V2', 'CODEPILOT_MEMORY_CONTEXT_V2', 'CODEPILOT_MEMORY_RELATIONS_V2',
  'CODEPILOT_MEMORY_SEMANTIC', 'CODEPILOT_MEMORY_EMBEDDING_MANIFEST',

  'CODEPILOT_SERENA_COMMAND', 'CODEPILOT_SERENA_ARGS_JSON', 'CODEPILOT_SERENA_HOME', 'CODEPILOT_PROVIDER_DATA_DIR',
  'CODEPILOT_GRAPH_COMMAND', 'CODEPILOT_GRAPH_ARGS_JSON',
  'CODEPILOT_GRAPH_WORKERS', 'CODEPILOT_GRAPH_MEMORY_MB',
  'CODEPILOT_JETBRAINS_URL', 'CODEPILOT_JETBRAINS_ALLOWED_RUN_CONFIGS', 'CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON', 'CODEPILOT_POSTMAN_COMMAND', 'CODEPILOT_POSTMAN_ARGS_JSON',
  'CODEPILOT_ORACLE_PYTHON', 'CODEPILOT_ORACLE_SQLCL_BIN', 'CODEPILOT_ORACLE_CONNECTION_NAME', 'CODEPILOT_ORACLE_CATALOG_FILE', 'CODEPILOT_ORACLE_JAVA_HOME', 'CODEPILOT_ORACLE_ALLOW_LOCAL_REVIEW',
  'CODEPILOT_CONTAINER_RUNTIME', 'CODEPILOT_SANDBOX_IMAGE', 'CODEPILOT_MCP_ADAPTERS_FILE', 'CODEPILOT_FFMPEG', 'CODEPILOT_FFPROBE',
]);

export function platformPaths(platform = process.platform, env = process.env, home = homedir()) {
  if (!['win32', 'darwin'].includes(platform)) throw new Error('This launcher supports Windows and macOS.');
  const p = platform === 'win32' ? win32 : posix;
  const configDir = platform === 'win32'
    ? p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'CodePilotMCP')
    : p.join(home, 'Library', 'Application Support', 'CodePilotMCP');
  return {
    configDir,
    configFile: p.join(configDir, 'config.json'),
    defaultDataDir: p.join(home, '.codepilot-mcp'),
    alias: platform === 'win32' ? 'codepilot-windows' : 'codepilot-macos',
  };
}

export function validateConfig(config, requireTunnel = true) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid config.json object.');
  const allowed = new Set(['version', 'tunnelId', 'alias', 'profile', 'dataDir', 'tunnelClient', 'legacyMacAdapters', 'env']);
  for (const key of Object.keys(config)) if (!allowed.has(key)) throw new Error(`Unsupported config field: ${key}. Store credentials in the OS secret store.`);
  if (config.version !== undefined && config.version !== 1) throw new Error('Unsupported config version.');
  if ((requireTunnel || config.tunnelId !== undefined) && !tunnelPattern.test(config.tunnelId || '')) throw new Error('Configure a valid Tunnel ID with the setup command.');
  for (const key of ['alias', 'profile']) if (config[key] !== undefined && !safeName.test(config[key])) throw new Error(`Invalid ${key}.`);
  for (const key of ['dataDir', 'tunnelClient']) if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key].trim() || /[\r\n\0]/.test(config[key]))) throw new Error(`Invalid ${key}.`);
  if (config.dataDir !== undefined && !isAbsolute(config.dataDir)) throw new Error('dataDir must be an absolute local path.');
  if (config.legacyMacAdapters !== undefined && typeof config.legacyMacAdapters !== 'boolean') throw new Error('legacyMacAdapters must be true or false.');
  if (config.env !== undefined) {
    if (!config.env || typeof config.env !== 'object' || Array.isArray(config.env)) throw new Error('env must be an object.');
    for (const [key, value] of Object.entries(config.env)) {
      if (!allowedEnv.has(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error(`Invalid adapter setting: ${key}. Secret values belong in the OS secret store or process environment.`);
      if (['CODEPILOT_MEMORY_LEXICAL_V2','CODEPILOT_MEMORY_FRESHNESS_V2','CODEPILOT_MEMORY_CONTEXT_V2','CODEPILOT_MEMORY_RELATIONS_V2'].includes(key) && !['0','1'].includes(value)) throw new Error('Invalid Memory feature flag.');
      if (key === 'CODEPILOT_MEMORY_SEMANTIC' && !['disabled','shadow','active'].includes(value)) throw new Error('Invalid semantic mode.');
      if (key === 'CODEPILOT_MEMORY_EMBEDDING_MANIFEST' && !isAbsolute(value)) throw new Error('Embedding manifest requires an absolute path.');
      if (['CODEPILOT_SERENA_HOME','CODEPILOT_PROVIDER_DATA_DIR'].includes(key) && !isAbsolute(value)) throw new Error('Provider storage requires an absolute local path.');
      if (key === 'CODEPILOT_ORACLE_CONNECTION_NAME' && !/^[\p{L}\p{N}_ .-]{1,100}$/u.test(value)) throw new Error('Invalid Oracle named connection; credentials belong in SQLcl native storage.');
      if (['CODEPILOT_ORACLE_PYTHON','CODEPILOT_ORACLE_SQLCL_BIN','CODEPILOT_ORACLE_CATALOG_FILE','CODEPILOT_ORACLE_JAVA_HOME'].includes(key) && !isAbsolute(value)) throw new Error('Oracle runtime settings require absolute local paths.');
      if (key.endsWith('_ARGS_JSON')) {
        let args;
        try { args = JSON.parse(value); } catch { throw new Error(`${key} must be a JSON string array.`); }
        if (!Array.isArray(args) || args.some(v => typeof v !== 'string')) throw new Error(`${key} must be a JSON string array.`);
        if (args.some(v => /(?:api[-_]?key|access[-_]?token|password|client[-_]?secret)/i.test(v))) throw new Error(`Do not put credential arguments in ${key}.`);
      }
      if (key === 'CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON') {
        let permissions;try{permissions=JSON.parse(value);}catch{throw new Error('Invalid scoped IDE run permissions.');}
        if(!permissions||typeof permissions!=='object'||Array.isArray(permissions))throw new Error('Invalid scoped IDE run permissions.');
        for(const [project,names] of Object.entries(permissions))if(!/^[\w-]{1,100}$/.test(project)||!Array.isArray(names)||names.length>30||names.some(n=>typeof n!=='string'||!n.trim()||n.length>300||/[\x00-\x1f\x7f*?]/.test(n)))throw new Error('Invalid scoped IDE run permissions.');
      }
      if (key === 'CODEPILOT_JETBRAINS_URL') {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password) throw new Error('JetBrains URL must use a loopback address without credentials.');
      }
      if (key === 'BBC_WORKFLOW_COORDINATOR_URL') {
        const url = new URL(value);
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('BBC Coordinator URL must use HTTPS or a loopback SSH tunnel.');
        if (url.username || url.password || url.search || url.hash) throw new Error('BBC Coordinator URL must not contain credentials or query data.');
      }
      if (key === 'BBC_WORKFLOW_WORKER_ID' && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value)) throw new Error('Invalid BBC Worker ID.');
      if (key === 'BBC_WORKFLOW_ARTIFACT_DIRECTORY' && !isAbsolute(value)) throw new Error('BBC artifact directory must be absolute.');
      if (['BBC_ELP_PROJECT_ROOT','BBC_ELP_DART_PATH','BBC_WORKER_ENROLLMENT_PROVIDER','BBC_WORKER_ENROLLMENT_SSH_IDENTITY'].includes(key) && !isAbsolute(value)) throw new Error('BBC setup paths must be absolute.');
      if (key === 'BBC_WORKFLOW_MODE' && !['coordinator', 'legacy'].includes(value)) throw new Error('Invalid BBC workflow mode.');
      if (key === 'BBC_WORKFLOW_REQUIRE_COORDINATOR' && !['0', '1'].includes(value)) throw new Error('BBC Coordinator requirement must be 0 or 1.');
    }
  }
  return config;
}

export function loadConfig(paths, required = true) {
  if (!existsSync(paths.configFile)) {
    if (required) throw new Error('Run node scripts/codepilot.mjs setup first.');
    return {};
  }
  return validateConfig(JSON.parse(readFileSync(paths.configFile, 'utf8')), required);
}

export function runtimeEnvironment(config, base = process.env) {
  const env = { ...base };
  for (const [key, value] of Object.entries(config.env || {})) if (!env[key]) env[key] = value;
  env.CODEPILOT_DATA_DIR = base.CODEPILOT_DATA_DIR || config.dataDir || platformPaths().defaultDataDir;
  return env;
}

export function findExecutable(name, env = process.env, platform = process.platform) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  const extensions = platform === 'win32' && !/\.[a-z0-9]+$/i.test(name) ? ['.exe', '.cmd', '.bat', ''] : [''];
  const candidates = /[\\/]/.test(name) ? [resolve(name)] : (env[pathKey] || '').split(platform === 'win32' ? ';' : ':').flatMap(p => extensions.map(ext => join(p.replace(/^"|"$/g, ''), name + ext)));
  return candidates.find(p => existsSync(p));
}

export function findTunnel(config = {}, env = process.env, root = projectRoot) {
  const explicit = env.CODEPILOT_TUNNEL_CLIENT || config.tunnelClient;
  if (explicit) {
    const path = findExecutable(explicit, env);
    if (!path) throw new Error('Configured tunnel-client executable was not found.');
    return path;
  }
  const name = process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client';
  const path = [join(root, 'tools', 'tunnel-client', name), join(root, '..', '..', 'work', 'tunnel-client', name)].find(existsSync) || findExecutable(name, env);
  if (!path) throw new Error('Install the official tunnel-client for this OS from https://github.com/openai/tunnel-client/releases and add it to PATH, or set CODEPILOT_TUNNEL_CLIENT.');
  return path;
}

export function findNpm(env = process.env) {
  const npm = findExecutable('npm', env);
  const candidates = [env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    npm && join(dirname(npm), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    npm && realpathSync(npm),
  ];
  const cli = candidates.find(p => p && basename(p) === 'npm-cli.js' && existsSync(p));
  if (!cli) throw new Error('npm was not found beside Node.js or on PATH. Install Node.js 22+ with npm.');
  return cli;
}

export function run(command, args, { capture = false, ...options } = {}) {
  const result = spawnSync(command, args, { cwd: projectRoot, env: process.env, encoding: 'utf8', windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', ...options });
  if (result.error || result.status !== 0) throw new Error(`${basename(command)} failed${result.status === null ? '' : ` (exit ${result.status})`}.`);
  return result.stdout || '';
}

export function secretCommand(action, secretId, platform = process.platform, root = projectRoot) {
  if (secretId !== 'postman' && secretId !== 'bbc-worker' && secretId !== 'muse-local-worker' && secretId !== 'muse-local-connector' && !tunnelPattern.test(secretId)) throw new Error('Invalid secret identifier.');
  if (!['save', 'load'].includes(action)) throw new Error('Invalid credential action.');
  return platform === 'win32'
    ? { command: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'tunnel-key-windows.ps1'), '-Action', action, '-SecretId', secretId] }
    : { command: '/bin/bash', args: [join(root, 'scripts', 'tunnel-key-macos.sh'), action, secretId] };
}

function keyAction(action, config, kind = 'runtime') {
  const secretId = kind === 'postman' || kind === 'bbc-worker' ? kind : config.tunnelId;
  const { command, args } = secretCommand(action, secretId);
  return run(command, args, { capture: action === 'load', timeout: action === 'load' ? 120000 : undefined }).trim();
}

function loadKey(config) {
  if (process.env.CONTROL_PLANE_API_KEY?.trim()) return process.env.CONTROL_PLANE_API_KEY.trim();
  try { const key = keyAction('load', config); if (key) return key; } catch { /* Generic message below keeps secret-store output private. */ }
  if (process.stdin.isTTY) {
    console.error('Save the runtime key locally in the OS secret store (input is hidden).');
    keyAction('save', config);
    return keyAction('load', config);
  }
  throw new Error('Runtime key unavailable. Run node scripts/codepilot.mjs key in a local terminal. The runtime was not stopped.');
}

export function mcpCommand(nodePath = process.execPath, scriptPath = fileURLToPath(import.meta.url)) {
  const quote = path => {
    if (/["\r\n\0$`]/.test(path)) throw new Error('The installation path contains unsupported command characters. Choose a path without quotes, backticks or dollar signs.');
    return '"' + path.replaceAll('\\', '/') + '"';
  };
  return `${quote(nodePath)} ${quote(scriptPath)} start`;
}

export function connectRuntime(config, { tunnel, npm, root = projectRoot, env = process.env, execute = run, prepareSerena = execute === run ? ensureSerenaRuntime : () => ({state:'skipped'}), getKey = loadKey, getWorkerKey = () => keyAction('load', config, 'bbc-worker'), bbcDrainGeneration, releaseLifecycle, v2Lifecycle, initialMacConnect = false } = {}) {
  validateConfig(config);
  if (releaseLifecycle && !bbcDrainGeneration) throw new Error('RELEASE_REQUIRES_BBC_DRAIN');
  let key = getKey(config);
  if (!key || /[\r\n\0]/.test(key)) throw new Error('Runtime key unavailable or invalid. The runtime was not stopped.');
  const childEnv = runtimeEnvironment(config, env);
  if (['darwin', 'win32'].includes(process.platform) && (childEnv.BBC_WORKFLOW_COORDINATOR_URL || childEnv.BBC_WORKFLOW_REQUIRE_COORDINATOR === '1') && !childEnv.BBC_WORKFLOW_WORKER_TOKEN) {
    try { childEnv.BBC_WORKFLOW_WORKER_TOKEN = getWorkerKey(); } catch { /* BBC Coordinator is optional until configured. */ }
  }
  // Some tunnel-client callers omit the MCP initialized notification after initialize.
  // Keep CodePilot's stdio channel usable by enabling its compatible notification shim.
  childEnv.MCP_STDIO_SEND_INITIALIZED_NOTIFICATION = 'true';
  delete childEnv.CONTROL_PLANE_API_KEY;
  if (process.platform === 'darwin') {
    const codex = findExecutable('codex', childEnv);
    const supportsAppServer = path => path && spawnSync(path, ['app-server', '--help'], { stdio: 'ignore', timeout: 5000 }).status === 0;
    if (!supportsAppServer(codex)) {
      const bundledDir = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS';
      if (supportsAppServer(join(bundledDir, 'codex'))) childEnv.PATH = `${bundledDir}:${childEnv.PATH || ''}`;
    }
  }
  const centralConfigured = Boolean(childEnv.BBC_WORKFLOW_COORDINATOR_URL || childEnv.BBC_WORKFLOW_REQUIRE_COORDINATOR === '1');
  if (centralConfigured && (releaseLifecycle || bbcDrainGeneration)) throw Error('UPDATE_REQUIRED_USE_NATIVE_V2');
  const guardedInitial = initialMacConnect || centralConfigured && !v2Lifecycle;
  const buildEnv = { ...childEnv };
  delete buildEnv.POSTMAN_API_KEY;
  delete buildEnv.BBC_WORKFLOW_WORKER_TOKEN;
  const alias = config.alias || platformPaths().alias;
  const profile = config.profile || alias;
  const target = mcpCommand(process.execPath, join(root, 'scripts', 'codepilot.mjs'));
  const readStatus = () => JSON.parse(execute(tunnel, ['runtimes','status',alias,'--json'], {capture:true,timeout:15000,env:childEnv}));
  const assertKnownStatus = status => {
    if (!status || typeof status.process_running !== 'boolean') throw new Error('BBC deployment requires known runtime status; runtime was not stopped.');
    if (status.process_running && status.tunnel_id !== config.tunnelId) throw new Error('The alias is connected to another or unknown Tunnel.');
  };
  try {
    let status;
    if (releaseLifecycle || v2Lifecycle || guardedInitial) { status = readStatus(); assertKnownStatus(status); }
    if (guardedInitial && status.process_running) {
      if (releaseTargetMatches(status, config.tunnelId, alias, target)) { console.log(JSON.stringify({release_cutover:'already_current'})); return; }
      throw new Error('CONNECT_REQUIRES_GUARDED_UPDATE: a runtime is already running.');
    }
    const sameRunningTarget = releaseLifecycle && status.process_running && status.process?.target_kind === 'command' && status.process.target_value === target;
    if (!sameRunningTarget) {
      const fingerprint = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).update(`${process.platform}-${process.arch}-${process.versions.modules}`).digest('hex');
      const stamp = join(root, 'node_modules', '.codepilot-platform-dependencies');
      if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== fingerprint) {
        execute(process.execPath, [npm, 'ci'], { cwd: root, env: buildEnv });
        mkdirSync(dirname(stamp), { recursive: true });
        writeFileSync(stamp, fingerprint + '\n');
      }
      execute(process.execPath, [npm, 'run', 'build'], { cwd: root, env: buildEnv });
      if (!existsSync(join(root, 'dist', 'index.js'))) throw new Error('Build completed without dist/index.js. The runtime was not stopped.');
    }
    if (!existsSync(join(root, 'dist', 'index.js'))) throw new Error('Release build missing; runtime was not stopped.');
    // Adapter dependencies are separate from the core runtime's npm lockfile.
    const adapterRoot = join(root, '..', '..', 'tools', 'computer-use');
    if (existsSync(join(adapterRoot, 'package-lock.json'))) {
      const adapterFingerprint = createHash('sha256').update(readFileSync(join(adapterRoot, 'package-lock.json'))).update(`${process.platform}-${process.arch}-${process.versions.modules}`).digest('hex');
      const adapterStamp = join(adapterRoot, 'node_modules', '.codepilot-platform-dependencies');
      const chromeEntry = join(adapterRoot, 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'bin', 'chrome-devtools-mcp.js');
      if (!existsSync(chromeEntry) || !existsSync(adapterStamp) || readFileSync(adapterStamp, 'utf8').trim() !== adapterFingerprint) {
        execute(process.execPath, [npm, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: adapterRoot, env: buildEnv });
        writeFileSync(adapterStamp, adapterFingerprint + '\n');
      }
      execute(process.execPath, [join(root, 'scripts', 'setup-computer-use.mjs')], { cwd: root, env: buildEnv });
    }
    // Optional semantic provider: prepare before cutover, never gate core runtime on it.
    const serena = prepareSerena(buildEnv);
    console.error(`Serena lifecycle: ${serena.state}${serena.reason ? ' ('+serena.reason+')' : ''}`);
    // Oracle is optional; configured hosts must pass dependency preflight before any stop/reservation.
    execute(process.execPath, [join(root, 'scripts', 'setup-oracle.mjs'), '--if-configured'], { cwd: root, env: buildEnv });
    try { status = readStatus(); } catch { status = null; }
    if (guardedInitial) {
      assertKnownStatus(status);
      if (status.process_running) throw new Error('CONNECT_REQUIRES_GUARDED_UPDATE: a runtime is already running.');
    }
    if (status?.process_running === true && status.tunnel_id && status.tunnel_id !== config.tunnelId) throw new Error('The alias is connected to another Tunnel. Choose a separate alias in config.json.');
    const coordinatorEnv = {...childEnv};
    delete coordinatorEnv.POSTMAN_API_KEY;
    if (v2Lifecycle) {
      assertKnownStatus(status);
      if (v2Lifecycle.cutoverStopped ? status.process_running!==false : v2Lifecycle.restartSameTarget ? !(status.process_running===true&&status.alias===alias&&status.tunnel_id===config.tunnelId&&status.process?.target_kind==='command'&&status.process.target_value===v2Lifecycle.previousTarget) : !releaseTargetMatches(status, config.tunnelId, alias, v2Lifecycle.previousTarget)) throw Error('NATIVE_DEPLOYMENT_PREVIOUS_TARGET_UNVERIFIED');
      v2Lifecycle.assertBeforeSwitch(coordinatorEnv);
      if(process.platform==='darwin'){
        cleanupLegacyReleaseJobs({home:homedir(),uid:process.getuid()});
        status=readStatus();
        if(v2Lifecycle.cutoverStopped ? status.process_running!==false : !releaseTargetMatches(status,config.tunnelId,alias,v2Lifecycle.previousTarget))throw Error('NATIVE_DEPLOYMENT_PREVIOUS_TARGET_UNVERIFIED');
        v2Lifecycle.assertBeforeSwitch(coordinatorEnv);
      }
    }
    if (releaseLifecycle) execute(process.execPath,[join(root,'scripts','bbc-release-drain-check.mjs')],{env:coordinatorEnv});
    let reservation;
    if (bbcDrainGeneration) {
      assertKnownStatus(status);
      reservation = JSON.parse(execute(process.execPath, [join(root,'scripts','bbc-drain-control.mjs'),'reserve',bbcDrainGeneration], {capture:true,env:buildEnv}));
      if (!reservation.drained || reservation.generation !== bbcDrainGeneration || !reservation.deployment_id) throw new Error('BBC deployment reservation invalid; runtime was not stopped.');
      console.log(JSON.stringify({bbc_deployment_reservation:reservation.deployment_id,generation:bbcDrainGeneration}));
    }
    if (releaseLifecycle) {
      const retired = releaseLifecycle.cleanup();
      execute(process.execPath,[join(root,'scripts','bbc-release-drain-check.mjs')],{env:coordinatorEnv});
      console.log(JSON.stringify({retired_release_jobs:retired}));
      status = readStatus();
      assertKnownStatus(status);
      if (releaseTargetMatches(status, config.tunnelId, alias, target)) {
        execute(process.execPath,[join(root,'scripts','bbc-drain-control.mjs'),'release',bbcDrainGeneration,reservation.deployment_id],{env:buildEnv});
        console.log(JSON.stringify({release_cutover:'already_current'}));
        return;
      }
    }
    if (status?.process_running === true) {
      if (status.tunnel_id && status.tunnel_id !== config.tunnelId) throw new Error('The alias is connected to another Tunnel. Choose a separate alias in config.json.');
      execute(tunnel, ['runtimes', 'stop', alias], { env: childEnv });
    }
    childEnv.CONTROL_PLANE_API_KEY = key;
    execute(tunnel, ['runtimes', 'connect', '--alias', alias, '--profile', profile, '--tunnel-id', config.tunnelId, '--mcp-command', target, '--runtime-api-key', 'env:CONTROL_PLANE_API_KEY'], { env: childEnv });
    const raw = execute(tunnel, ['runtimes', 'status', alias, '--json'], { capture: true, timeout: 30000, env: childEnv });
    const ready = JSON.parse(raw);
    console.log(raw);
    if (![ready.process_running, ready.healthy, ready.ready].every(v => v === true)) throw new Error('Runtime started but is not ready. Inspect tunnel-client status before connecting ChatGPT.');
    if ((releaseLifecycle || v2Lifecycle) && !releaseTargetMatches(ready, config.tunnelId, alias, target)) throw new Error('RELEASE_TARGET_UNVERIFIED: retaining BBC deployment reservation.');
    if (reservation) execute(process.execPath,[join(root,'scripts','bbc-drain-control.mjs'),'release',bbcDrainGeneration,reservation.deployment_id],{env:buildEnv});
  } finally {
    delete childEnv.CONTROL_PLANE_API_KEY;
    key = '';
  }
}

async function setup(paths, args) {
  if (args.length && (args[0] !== '--tunnel-id' || args.length !== 2)) throw new Error('Usage: setup [--tunnel-id tunnel_...]');
  const existing = loadConfig(paths, false);
  let tunnelId = args[1] || existing.tunnelId;
  // Import only the old deployment identifier; no source file or credential is changed.
  if (!tunnelId && process.platform === 'darwin') {
    try { tunnelId = readFileSync(join(projectRoot, 'scripts', 'connect-macos.sh'), 'utf8').match(/^MACOS_TUNNEL_ID='(tunnel_[a-z0-9_]+)'/m)?.[1]; } catch { /* New installations ask below. */ }
  }
  if (!args[1]) {
    if (!process.stdin.isTTY) throw new Error('Use setup --tunnel-id tunnel_... in a non-interactive terminal.');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { tunnelId = (await rl.question(`Tunnel ID${tunnelId ? ` [${tunnelId}]` : ''}: `)).trim() || tunnelId; } finally { rl.close(); }
  }
  const config = validateConfig({ version: 1, alias: paths.alias, profile: paths.alias, dataDir: paths.defaultDataDir, legacyMacAdapters: true, env: {}, ...existing, tunnelId });
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.configFile, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  console.log(`Saved local configuration: ${paths.configFile}\nData: ${runtimeEnvironment(config).CODEPILOT_DATA_DIR}\nStore a key: node scripts/codepilot.mjs key\nConnect: node scripts/codepilot.mjs connect`);
}

function doctor(paths, config) {
  console.log(`OS: ${process.platform} ${process.arch}\nNode: ${process.version}\nProject: ${projectRoot}\nConfig: ${paths.configFile}\nData: ${runtimeEnvironment(config).CODEPILOT_DATA_DIR}`);
  let missing = false;
  for (const [name, getPath] of [['npm', () => findNpm()], ['tunnel-client', () => findTunnel(config)], ['Git', () => findExecutable('git')]]) {
    try { const path = getPath(); if (!path) throw new Error('missing'); console.log(`${name}: ${path}`); } catch { console.log(`${name}: missing`); missing = true; }
  }
  console.log(`Tunnel configuration: ${config.tunnelId ? 'configured' : 'run setup'}`);
  for (const name of ['docker', 'podman', 'uv']) console.log(`${name} (optional): ${findExecutable(name) ? 'found' : 'not found'}`);
  for (const name of ['SERENA', 'GRAPH', 'POSTMAN']) console.log(`${name} adapter: ${runtimeEnvironment(config)[`CODEPILOT_${name}_COMMAND`] ? 'configured; verify with workspace_health' : 'optional; Mac legacy discovery may supply it'}`);
  console.log('Test runner also requires a digest-pinned CODEPILOT_SANDBOX_IMAGE. Credentials were not read.');
  if (missing) process.exitCode = 1;
}

export async function main(args = process.argv.slice(2)) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ is required.');
  const paths = platformPaths();
  const [action = 'help', ...rest] = args;
  if (action === 'setup') return setup(paths, rest);
  if (['help', '--help', '-h'].includes(action)) {
    console.log('CodePilot Windows/macOS launcher\nsetup [--tunnel-id ID] | key [postman|bbc-worker] | connect | update-v2 --previous-root ABSOLUTE_PATH | cutover-v2-install --previous-root ABSOLUTE_PATH --session UUID --generation UUID | recover-windows [--check | --execute --plan KIND --plan-digest SHA256] | update-status | status | stop | doctor | start | cli [...args]\nSecrets are accepted only through local hidden prompts or process environment.');
    return;
  }
  if(action==='cutover-v2-install'){
    if(!['darwin','win32'].includes(process.platform)||!process.stdin.isTTY||!process.stdout.isTTY||rest.length!==6||rest[0]!=='--previous-root'||!isAbsolute(rest[1])||rest[2]!=='--session'||rest[4]!=='--generation'||![rest[3],rest[5]].every(v=>/^[a-f0-9-]{36}$/.test(v)))throw Error('Usage (independent owner terminal): cutover-v2-install --previous-root ABSOLUTE_PATH --session UUID --generation UUID');
    const config=loadConfig(paths),root=realpathSync(projectRoot),previousRoot=realpathSync(rest[1]);
    const gitSha=directory=>assertImmutableRelease(directory,args=>run('git',args,{cwd:directory,capture:true}));
    const targetRevision=gitSha(root),previousRevision=gitSha(previousRoot),sessionId=rest[3],generation=rest[5];
    const tunnel=findTunnel(config),npm=findNpm(),alias=config.alias||paths.alias,guard=join(root,'scripts','worker-deployment-guard.mjs');
    const target=mcpCommand(process.execPath,join(root,'scripts','codepilot.mjs'));
    const workerEnv=runtimeEnvironment(config);
    if(!workerEnv.BBC_WORKFLOW_WORKER_TOKEN)workerEnv.BBC_WORKFLOW_WORKER_TOKEN=keyAction('load',config,'bbc-worker');
    if(!existsSync(join(root,'dist','index.js')))throw Error('NATIVE_DEPLOYMENT_STAGE_BUILD_FIRST');
    const readCentral=()=>JSON.parse(run(process.execPath,[guard,'status'],{capture:true,timeout:25000,env:workerEnv}));
    const request=ownerAdminRequest();
    const status=()=>JSON.parse(run(tunnel,['runtimes','status',alias,'--json'],{capture:true,timeout:15000}));
    const evidence=await superviseCutoverWorker({configDir:paths.configDir,sessionId,generation,targetRevision,previousRevision,readCentral,
      readAdmin:()=>request({method:'GET',path:'/api/v2/maintenance/status'}),
      observeStopped:()=>status().process_running===false,
      install:({deviceId})=>connectRuntime(config,{tunnel,npm,root,v2Lifecycle:{cutoverStopped:true,assertBeforeSwitch:workerEnv=>run(process.execPath,[guard,'cutover',sessionId,generation,deviceId],{capture:true,timeout:25000,env:workerEnv})}}),
      observeTarget:()=>({revision:releaseTargetMatches(status(),config.tunnelId,alias,target)&&gitSha(root)===targetRevision?targetRevision:null,health_ready:true}),
      savePin:()=>{if(process.platform==='win32')updateWindowsPin(paths.configDir,root,previousRevision,targetRevision);saveAutoPin(paths.configDir,previousRevision,targetRevision);}
    });
    console.log(JSON.stringify({global_maintenance_released:false,evidence}));
    return;
  }
  if(action==='restart-v3-auto'||action==='restart-v3-install'){
    if(process.platform!=='win32'||rest.length!==2||rest[0]!=='--previous-root'||!isAbsolute(rest[1]))throw Error('NATIVE_RESTART_ARGUMENTS_INVALID');
    const config=loadConfig(paths),root=realpathSync(projectRoot);
    if(realpathSync(rest[1])!==root)throw Error('NATIVE_RESTART_ROOT_MISMATCH');
    const revision=readAutoPin(paths.configDir).commit;
    ensureRoot(root,revision);
    const pin=JSON.parse(readFileSync(join(paths.configDir,'approved-windows-release.json'),'utf8'));
    if(pin.commit!==revision||pin.release!==revision.slice(0,7)||!existsSync(join(root,'dist','index.js')))throw Error('NATIVE_RESTART_PIN_MISMATCH');
    const owner=JSON.parse(readFileSync(join(paths.configDir,'automatic-runtime-update.lock','owner.json'),'utf8'));
    if(owner.phase!=='MUTATING'||owner.schema!==1)throw Error('NATIVE_RESTART_SUPERVISOR_LOCK_REQUIRED');
    const tunnel=findTunnel(config),npm=findNpm(),alias=config.alias||paths.alias;
    const target=mcpCommand(process.execPath,join(root,'scripts','codepilot.mjs'));
    const guard=join(root,'scripts','worker-deployment-guard.mjs');
    const workerEnv=runtimeEnvironment(config);
    const status=()=>JSON.parse(run(tunnel,['runtimes','status',alias,'--json'],{capture:true,timeout:15000}));
    const owned=v=>v?.process_running===true&&v.alias===alias&&v.tunnel_id===config.tunnelId&&v.process?.target_kind==='command'&&v.process.target_value===target;
    const verifyGuard=()=>run(process.execPath,[guard,'restart',paths.configDir,revision],{capture:true,timeout:25000,env:workerEnv});
    if(action==='restart-v3-install'){
      const j=readWorkerRestartJournal(paths.configDir);
      if(j.session.target_revision!==revision)throw Error('NATIVE_RESTART_PIN_MISMATCH');
      verifyGuard();
      const current=status();
      if(!owned(current))throw Error('NATIVE_RESTART_TARGET_UNVERIFIED');
      if(releaseTargetMatches(current,config.tunnelId,alias,target))return;
      writeFileSync(join(paths.configDir,'restart-'+j.session.deployment_id+'.receipt'),JSON.stringify({session_id:j.session.session_id,generation:j.session.generation,revision}),{flag:'wx',mode:0o600});
      return connectRuntime(config,{tunnel,npm,root,v2Lifecycle:{restartSameTarget:true,previousTarget:target,assertBeforeSwitch:verifyGuard}});
    }
    assertNoRecovery(paths.configDir);
    const c=readAutoConfig(paths.configDir);
    if(process.env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET!==c.ssh_target||process.env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY!==c.ssh_identity)throw Error('NATIVE_RESTART_OWNER_CONFIG_MISMATCH');
    const initial=status();
    if(!owned(initial))throw Error('NATIVE_RESTART_TARGET_UNVERIFIED');
    if(releaseTargetMatches(initial,config.tunnelId,alias,target))return;
    const installEnv={...process.env};
    delete installEnv.CODEPILOT_RELEASE_DRAIN_SSH_TARGET;delete installEnv.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY;
    const s=await superviseWorkerRelease({configDir:paths.configDir,root,previousRevision:revision,targetRevision:revision,restart:true,
      readCentral:()=>JSON.parse(run(process.execPath,[guard,'status'],{capture:true,timeout:25000,env:workerEnv})),
      observePrevious:()=>({revision:owned(status())?revision:null,lock_held:true}),
      install:()=>runInstaller(join(root,'scripts','codepilot.mjs'),root,installEnv,'restart-v3-install'),
      observeTarget:()=>({revision:releaseTargetMatches(status(),config.tunnelId,alias,target)&&readAutoPin(paths.configDir).commit===revision?revision:null,lock_held:true,health_ready:true})
    });
    console.log(JSON.stringify({state:s.state,session_id:s.session_id,target_revision:revision}));
    return;
  }
  if (action === 'update-v2' || action === 'update-v2-install' || action === 'update-v2-auto') {
    if (!['darwin','win32'].includes(process.platform) || rest.length!==2 || rest[0]!=='--previous-root' || !isAbsolute(rest[1])) throw Error('Usage: update-v2 --previous-root ABSOLUTE_IMMUTABLE_RELEASE_PATH');
    const config=loadConfig(paths), root=realpathSync(projectRoot), previousRoot=realpathSync(rest[1]);
    const gitSha=directory=>assertImmutableRelease(directory,a=>run('git',a,{cwd:directory,capture:true}));
    const targetRevision=gitSha(root), previousRevision=gitSha(previousRoot);
    if (targetRevision===previousRevision) throw Error('NATIVE_DEPLOYMENT_SAME_REVISION');
    const tunnel=findTunnel(config), npm=findNpm(), alias=config.alias||paths.alias;
    const previousTarget=mcpCommand(process.execPath,join(previousRoot,'scripts','codepilot.mjs'));
    const target=mcpCommand(process.execPath,join(root,'scripts','codepilot.mjs'));
    const guard=join(root,'scripts','worker-deployment-guard.mjs');
    const status=()=>JSON.parse(run(tunnel,['runtimes','status',alias,'--json'],{capture:true,timeout:15000}));
    if(action==='update-v2-install'){
      const j=readWorkerJournal(paths.configDir);
      if(j.session.target_revision!==targetRevision||j.session.previous_revision!==previousRevision)throw Error('NATIVE_DEPLOYMENT_TARGET_UNVERIFIED');
      // Exclusive, durable one-shot installer claim. A failed attempt requires recovery.
      writeFileSync(join(paths.configDir,'install-'+j.session.deployment_id+'.receipt'),JSON.stringify({session_id:j.session.session_id,generation:j.session.generation,revision:targetRevision}),{flag:'wx',mode:0o600});
      return connectRuntime(config,{tunnel,npm,root,v2Lifecycle:{previousTarget,assertBeforeSwitch:workerEnv=>run(process.execPath,[guard,'verify',paths.configDir,targetRevision],{capture:true,timeout:25000,env:workerEnv})}});
    }
    if(action==='update-v2-auto'){
      const approved=verifyAutoInvocation(paths.configDir,root,previousRoot,targetRevision,previousRevision);
      if(process.env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET!==approved.ssh_target||process.env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY!==approved.ssh_identity)throw Error('AUTO_UPDATE_OWNER_CONFIG_MISMATCH');
    }else if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('NATIVE_DEPLOYMENT_REQUIRES_INDEPENDENT_OWNER_TERMINAL');
    const workerEnv=runtimeEnvironment(config);
    if(!workerEnv.BBC_WORKFLOW_WORKER_TOKEN)workerEnv.BBC_WORKFLOW_WORKER_TOKEN=keyAction('load',config,'bbc-worker');
    if(!existsSync(join(root,'dist','index.js')))throw Error('NATIVE_DEPLOYMENT_STAGE_BUILD_FIRST');
    const readCentral=()=>JSON.parse(run(process.execPath,[guard,'status'],{capture:true,timeout:25000,env:workerEnv}));
    const installEnv={...process.env};
    delete installEnv.CODEPILOT_RELEASE_DRAIN_SSH_TARGET;
    delete installEnv.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY;
    const s=await superviseWorkerRelease({configDir:paths.configDir,root,previousRevision,targetRevision,readCentral,
      observePrevious:()=>({revision:releaseTargetMatches(status(),config.tunnelId,alias,previousTarget)&&gitSha(previousRoot)===previousRevision?previousRevision:null,lock_held:true}),
      install:()=>runInstaller(join(root,'scripts','codepilot.mjs'),previousRoot,installEnv),
      observeTarget:()=>({revision:releaseTargetMatches(status(),config.tunnelId,alias,target)&&gitSha(root)===targetRevision?targetRevision:null,lock_held:true,health_ready:true}),
      savePin:()=>{if(process.platform==='win32')updateWindowsPin(paths.configDir,root,previousRevision,targetRevision);saveAutoPin(paths.configDir,previousRevision,targetRevision);}
    });
    console.log(JSON.stringify({state:s.state,session_id:s.session_id,target_revision:s.target_revision}));
    return;
  }
  if (action === 'update-handoff') {
    const oldConfig=runtimeEnvironment(loadConfig(paths,false));
    if(oldConfig.BBC_WORKFLOW_COORDINATOR_URL||oldConfig.BBC_WORKFLOW_REQUIRE_COORDINATOR==='1')throw Error('UPDATE_REQUIRED_USE_NATIVE_V2');
    if (process.platform !== 'darwin' || rest.length !== 2 || rest[0] !== '--bbc-drain-generation')
      throw Error('Usage (macOS): update-handoff --bbc-drain-generation UUID');
    const root = realpathSync(projectRoot);
    const sha = assertImmutableRelease(root,args=>run('git',args,{cwd:root,capture:true}));
    console.log(JSON.stringify(createOwnerHandoff(paths.configDir,{root,sha,generation:rest[1],nodePath:process.execPath}),null,2));
    return;
  }
  if (action === 'update-status') {
    if (rest.length) throw new Error('Usage: update-status');
    const journalPath=join(paths.configDir,'maintenance-deployment-v2.json');
    const journal=existsSync(journalPath)?JSON.parse(readFileSync(journalPath,'utf8')):null;
    console.log(JSON.stringify({authority:'native-host-observation',journal,lock_present:existsSync(join(paths.configDir,'release-cutover.lock')),legacy_receipt:journal?null:readReleaseReceipt(paths.configDir)},null,2));
    return;
  }
  if (action === 'recover-windows') {
    return runWindowsOwnerRecoveryCli(rest);
  }
  if (!['key', 'connect', 'update', 'status', 'stop', 'doctor', 'start', 'cli'].includes(action)) throw new Error('Unknown command. Use --help.');
  const bbcDrainGeneration = action==='update' && rest.length===2 && rest[0]==='--bbc-drain-generation' && /^[a-f0-9-]{36}$/.test(rest[1]) ? rest[1] : undefined;
  if (!bbcDrainGeneration && action !== 'cli' && rest.length && !(action === 'key' && rest.length === 1 && ['postman', 'bbc-worker'].includes(rest[0]))) throw new Error('Unexpected arguments. Never pass a literal key on the command line.');
  const required = !['doctor', 'start', 'cli'].includes(action);
  const config = loadConfig(paths, required);
  if (action === 'doctor') return doctor(paths, config);
  if (action === 'key') return keyAction('save', config, rest[0] || 'runtime');
  const env = runtimeEnvironment(config);
  if (['start', 'cli'].includes(action) && ['darwin', 'win32'].includes(process.platform) && (env.BBC_WORKFLOW_COORDINATOR_URL || env.BBC_WORKFLOW_REQUIRE_COORDINATOR === '1') && !env.BBC_WORKFLOW_WORKER_TOKEN) {
    try { env.BBC_WORKFLOW_WORKER_TOKEN = keyAction('load', config, 'bbc-worker'); } catch { /* BBC Coordinator is optional until configured. */ }
  }
  if (action === 'start' && ['darwin','win32'].includes(process.platform)) {
    const readiness = coordinatorReadiness(env);
    if (readiness !== 'not-configured') {
      env.BBC_WORKFLOW_REQUIRE_COORDINATOR = '1';
      console.error(`BBC Coordinator startup readiness: ${readiness}; central authority required.`);
    }
  }
  if (action === 'start' || action === 'cli') {
    Object.assign(env, applySerenaEnvironment(env));
    delete env.CONTROL_PLANE_API_KEY;
    if (!env.POSTMAN_API_KEY && env.CODEPILOT_POSTMAN_COMMAND) {
      try { const key = keyAction('load', config, 'postman'); env.POSTMAN_API_KEY = key; } catch { /* Optional adapter reports missing credentials when called. */ }
    }
    const legacy = process.platform === 'darwin' && config.legacyMacAdapters !== false && existsSync(join(projectRoot, 'scripts', 'start-macos.sh'));
    if (action === 'start' && legacy) return run('/bin/bash', [join(projectRoot, 'scripts', 'start-macos.sh')], { env });
    return run(process.execPath, [join(projectRoot, 'dist', action === 'start' ? 'index.js' : 'cli.js'), ...rest], { env });
  }
  const tunnel = findTunnel(config);
  if(action==='stop'&&process.platform==='win32'&&existsSync(join(paths.configDir,'automatic-runtime-update.json'))){
    const lock=acquireSupervisorLock(paths.configDir);
    try{
      assertNoRecovery(paths.configDir);
      const pin=readAutoPin(paths.configDir);
      writeSupervisorState(paths.configDir,setDesired(readSupervisorState(paths.configDir,pin.commit),'PAUSED'));
      return withReleaseLock(paths.configDir,()=>run(tunnel,['runtimes','stop',config.alias||paths.alias]));
    }finally{lock.release();}
  }
  if (action === 'status' || action === 'stop') return run(tunnel, ['runtimes', action, config.alias || paths.alias, ...(action === 'status' ? ['--json'] : [])]);
  if (action === 'update' && (env.BBC_WORKFLOW_COORDINATOR_URL || env.BBC_WORKFLOW_REQUIRE_COORDINATOR === '1')) throw Error('UPDATE_REQUIRED_USE_NATIVE_V2');
  if (process.platform === 'darwin' && action === 'update') {
    if (!bbcDrainGeneration) throw new Error('Mac release update requires --bbc-drain-generation UUID and an immutable SHA checkout.');
    return withReleaseLock(paths.configDir, () => {
      const root = realpathSync(projectRoot);
      const sha = assertImmutableRelease(root, args => run('git', args, {cwd:root,capture:true}));
      return withReleaseReceipt(paths.configDir, sha, bbcDrainGeneration, () =>
        connectRuntime(config, {tunnel,npm:findNpm(),root,bbcDrainGeneration,releaseLifecycle:{
          cleanup:() => cleanupLegacyReleaseJobs({home:homedir(),uid:process.getuid()})
        }}));
    });
  }
  if (action === 'connect') return withReleaseLock(paths.configDir, () => connectRuntime(config,{tunnel,npm:findNpm(),initialMacConnect:true}));
  return connectRuntime(config, { tunnel, npm: findNpm(), bbcDrainGeneration });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`CodePilot: ${error.message}`); process.exitCode = 1; });
}
