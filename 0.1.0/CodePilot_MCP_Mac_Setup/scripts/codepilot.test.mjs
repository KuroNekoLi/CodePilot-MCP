import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformPaths, validateConfig, runtimeEnvironment, secretCommand, mcpCommand, connectRuntime } from './codepilot.mjs';

const tunnelId = 'tunnel_0123456789abcdef0123456789abcdef';
const config = { version: 1, tunnelId, alias: 'codepilot-test', profile: 'codepilot-test' };

test('OS paths use native user directories and preserve the existing data folder', () => {
  const win = platformPaths('win32', { APPDATA: 'C:\\Users\\Example\\AppData\\Roaming' }, 'C:\\Users\\Example');
  assert.equal(win.configFile, 'C:\\Users\\Example\\AppData\\Roaming\\CodePilotMCP\\config.json');
  assert.equal(win.defaultDataDir, 'C:\\Users\\Example\\.codepilot-mcp');
  const mac = platformPaths('darwin', {}, '/Users/example');
  assert.equal(mac.configFile, '/Users/example/Library/Application Support/CodePilotMCP/config.json');
  assert.equal(mac.defaultDataDir, '/Users/example/.codepilot-mcp');
  assert.notEqual(win.alias, mac.alias);
  assert.throws(() => platformPaths('unsupported'), /supports Windows and macOS/);
});

test('configuration accepts scoped adapter settings and rejects secret fields or nonlocal IDE URLs', () => {
  assert.equal(validateConfig(config), config);
  for (const invalid of [
    { ...config, apiKey: 'fake' },
    { ...config, alias: 'bad alias' },
    { ...config, env: { POSTMAN_API_KEY: 'fake' } },
    { ...config, env: { CODEPILOT_GRAPH_ARGS_JSON: '{}' } },
    { ...config, env: { CODEPILOT_GRAPH_ARGS_JSON: JSON.stringify(['--api-key']) } },
    { ...config, env: { CODEPILOT_JETBRAINS_URL: 'https://example.com/mcp' } },
  ]) assert.throws(() => validateConfig(invalid));
  validateConfig({ ...config, env: { CODEPILOT_JETBRAINS_URL: 'http://127.0.0.1:64342/stream', CODEPILOT_GRAPH_ARGS_JSON: '["--ui=false"]' } });
});

test('BBC Coordinator settings require a safe URL, valid Worker ID, and absolute artifact directory', () => {
  assert.doesNotThrow(() => validateConfig({ version: 1, env: {
    BBC_WORKFLOW_COORDINATOR_URL: 'http://127.0.0.1:18092',
    BBC_WORKFLOW_WORKER_ID: 'bbc-macos-primary-prod-v2',
    BBC_WORKFLOW_ARTIFACT_DIRECTORY: '/Users/test/.codepilot-mcp/bbc-artifacts',
    BBC_WORKFLOW_REQUIRE_COORDINATOR: '1',
  } }, false));
  for (const value of ['http://coordinator.example', 'https://user:pass@coordinator.example', 'https://coordinator.example/?token=x']) {
    assert.throws(() => validateConfig({ version: 1, env: { BBC_WORKFLOW_COORDINATOR_URL: value } }, false));
  }
  assert.throws(() => validateConfig({ version: 1, env: { BBC_WORKFLOW_WORKER_ID: '../bad' } }, false));
  assert.throws(() => validateConfig({ version: 1, env: { BBC_WORKFLOW_ARTIFACT_DIRECTORY: 'relative/path' } }, false));
  assert.throws(() => validateConfig({ version: 1, env: { BBC_WORKFLOW_WORKER_TOKEN: 'must-not-be-configured' } }, false));
});

test('MCP and CLI share data settings and explicit environment overrides adapter defaults', () => {
  const env = runtimeEnvironment({ dataDir: join(tmpdir(), 'configured-data'), env: { CODEPILOT_GRAPH_COMMAND: 'configured' } }, { CODEPILOT_DATA_DIR: join(tmpdir(), 'override-data'), CODEPILOT_GRAPH_COMMAND: 'override' });
  assert.equal(env.CODEPILOT_DATA_DIR, join(tmpdir(), 'override-data'));
  assert.equal(env.CODEPILOT_GRAPH_COMMAND, 'override');
});

test('provider storage config accepts absolute paths without moving core data', () => {
  const providerDir = join(tmpdir(), 'provider-volume');
  const c = { ...config, dataDir: join(tmpdir(), 'core-data'), env: { CODEPILOT_PROVIDER_DATA_DIR: providerDir } };
  assert.equal(validateConfig(c), c);
  const env = runtimeEnvironment(c, {});
  assert.equal(env.CODEPILOT_DATA_DIR, c.dataDir);
  assert.equal(env.CODEPILOT_PROVIDER_DATA_DIR, providerDir);
  assert.throws(() => validateConfig({ ...c, env: { CODEPILOT_PROVIDER_DATA_DIR: 'relative/path' } }));
});

test('secret-store commands contain identifiers, never literal credentials', () => {
  const win = secretCommand('load', tunnelId, 'win32', 'C:/Code Pilot');
  assert.equal(win.command, 'powershell.exe');
  assert.ok(win.args.includes('-SecretId'));
  const mac = secretCommand('load', tunnelId, 'darwin', '/Code Pilot');
  assert.equal(mac.command, '/bin/bash');
  assert.equal(mac.args.at(-1), tunnelId);
  assert.equal(secretCommand('save', 'postman', 'darwin').args.at(-1), 'postman');
  assert.equal(secretCommand('load', 'bbc-worker', 'darwin').args.at(-1), 'bbc-worker');
  assert.equal(secretCommand('save', 'bbc-worker', 'win32').args.at(-1), 'bbc-worker');
  assert.equal(secretCommand('load', 'bbc-worker', 'win32').args.at(-1), 'bbc-worker');
  assert.throws(() => secretCommand('load', '../bad', 'win32'));
});

test('generated MCP command quotes executable and source paths with spaces', () => {
  assert.equal(mcpCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\Code Pilot\\scripts\\codepilot.mjs'), '"C:/Program Files/nodejs/node.exe" "C:/Code Pilot/scripts/codepilot.mjs" start');
  assert.throws(() => mcpCommand('/unsafe$path/node', '/codepilot.mjs'));
});

function fixture(t, behavior = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codepilot-platform-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'index.js'), '');
  writeFileSync(join(root, 'package-lock.json'), '{}');
  const calls = [];
  let statusCalls = 0;
  const execute = (command, args, options) => {
    calls.push({ command, args: [...args], env: { ...options.env } });
    if (args[0]?.endsWith('bbc-drain-control.mjs')) {
      if (args[1]==='reserve' && behavior.drainFails) throw new Error('BBC_DEPLOYMENT_NOT_DRAINED_OR_RESERVED');
      return JSON.stringify({drained:true,generation:args[2],deployment_id:'reservation-1'});
    }
    if (args.includes('build') && behavior.buildFails) throw new Error('build failed');
    if (args[1] === 'status') {
      statusCalls++;
      return JSON.stringify({ process_running: !(behavior.initiallyStopped && statusCalls<=2), healthy: true, ready: behavior.notReady && statusCalls > 1 ? false : true, tunnel_id: behavior.otherTunnel || tunnelId });
    }
    return '';
  };
  return { root, execute, calls };
}

test('build failure leaves the running Tunnel untouched', t => {
  const f = fixture(t, { buildFails: true });
  assert.throws(() => connectRuntime(config, { ...f, tunnel: 'mock-tunnel', npm: 'mock-npm-cli.js', getKey: () => 'dummy' }), /build failed/);
  assert.ok(!f.calls.some(c => c.args[1] === 'stop' || c.args[1] === 'connect'));
});

test('missing credentials leave dependencies and runtime untouched', t => {
  const f = fixture(t);
  assert.throws(() => connectRuntime(config, { ...f, getKey: () => '' }), /key unavailable/);
  assert.equal(f.calls.length, 0);
});

test('reconnect builds before stopping, keeps secrets out of args/builds, and reuses dependency stamp', t => {
  const f = fixture(t);
  const options = { ...f, tunnel: 'mock-tunnel', npm: 'mock-npm-cli.js', getKey: () => 'fake', env: { POSTMAN_API_KEY: 'pm42' } };
  connectRuntime(config, options);
  assert.ok(f.calls.findIndex(c => c.args.includes('build')) < f.calls.findIndex(c => c.args[1] === 'stop'));
  const connect = f.calls.find(c => c.args[1] === 'connect');
  assert.equal(connect.env.CONTROL_PLANE_API_KEY, 'fake');
  assert.equal(connect.env.MCP_STDIO_SEND_INITIALIZED_NOTIFICATION, 'true');
  assert.ok(connect.args.includes('env:CONTROL_PLANE_API_KEY'));
  assert.ok(!f.calls.some(c => c.args.join(' ').includes('fake')));
  for (const call of f.calls.filter(c => c.args[0] === 'mock-npm-cli.js')) {
    assert.equal(call.env.CONTROL_PLANE_API_KEY, undefined);
    assert.equal(call.env.POSTMAN_API_KEY, undefined);
  }
  f.calls.length = 0;
  connectRuntime(config, options);
  assert.ok(!f.calls.some(c => c.args.includes('ci')));
});

test('BBC Worker OS credential is passed only to the runtime and excluded from build environment', t => {
  const f = fixture(t,{initiallyStopped:true});
  connectRuntime(config, {
    ...f,
    tunnel: 'mock-tunnel',
    npm: 'mock-npm-cli.js',
    getKey: () => 'fake',
    getWorkerKey: () => 'bbc-worker-token-value',
    env: { BBC_WORKFLOW_COORDINATOR_URL: 'http://127.0.0.1:18092', BBC_WORKFLOW_WORKER_ID: 'bbc-macos-primary-prod-v2' },
  });
  const connect = f.calls.find(c => c.args[1] === 'connect');
  assert.equal(connect.env.BBC_WORKFLOW_WORKER_TOKEN, 'bbc-worker-token-value');
  for (const call of f.calls.filter(c => c.args[0] === 'mock-npm-cli.js')) {
    assert.equal(call.env.BBC_WORKFLOW_WORKER_TOKEN, undefined);
  }
  assert.ok(!f.calls.some(c => c.args.join(' ').includes('bbc-worker-token-value')));
});

test('an alias on another Tunnel is not stopped', t => {
  const f = fixture(t, { otherTunnel: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.throws(() => connectRuntime(config, { ...f, tunnel: 'mock-tunnel', npm: 'mock-npm-cli.js', getKey: () => 'dummy' }), /another Tunnel/);
  assert.ok(!f.calls.some(c => c.args[1] === 'stop'));
});

test('a runtime that has not reached ready state is reported as incomplete', t => {
  const f = fixture(t, { notReady: true });
  assert.throws(() => connectRuntime(config, { ...f, tunnel: 'mock-tunnel', npm: 'mock-npm-cli.js', getKey: () => 'dummy' }), /not ready/);
});

test('scoped IDE run grants survive launcher validation and keep exact project/config names',()=>{
 const grant=JSON.stringify({p_demo:['build:esbuild']});const input={...config,env:{CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON:grant}};validateConfig(input);assert.equal(runtimeEnvironment(input,{}).CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON,grant);
 for(const value of ['[]','not-json','{"p_demo":["*"]}','{"p_demo":"build:esbuild"}'])assert.throws(()=>validateConfig({...config,env:{CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON:value}}));
});

test('Oracle profile settings accept native names and reject embedded credentials or relative catalog paths',()=>{
 assert.doesNotThrow(()=>validateConfig({version:1,env:{CODEPILOT_ORACLE_CONNECTION_NAME:'OracleChatGPT'}},false));
 assert.throws(()=>validateConfig({version:1,env:{CODEPILOT_ORACLE_CONNECTION_NAME:'user/password@service'}},false),/Invalid Oracle named connection/);
 assert.throws(()=>validateConfig({version:1,env:{CODEPILOT_ORACLE_CATALOG_FILE:'relative.sqlite3'}},false),/absolute local paths/);
});

test('guarded update reserves after build and before stop, releases only after ready',t=>{
  const f=fixture(t);
  connectRuntime(config,{...f,tunnel:'mock-tunnel',npm:'mock-npm-cli.js',getKey:()=> 'dummy',bbcDrainGeneration:'generation-1'});
  const pos=(action)=>f.calls.findIndex(c=>c.args[1]===action);
  assert.ok(f.calls.findIndex(c=>c.args.includes('build'))<pos('reserve'));
  assert.ok(pos('reserve')<pos('stop'));
  assert.ok(pos('connect')<pos('release'));
  assert.ok(f.calls.findLastIndex(c=>c.args[1]==='status')<pos('release'));
});

test('guarded update refuses to stop if not drained; unhealthy restart retains reservation',t=>{
  for(const behavior of [{drainFails:true},{notReady:true}]){
    const f=fixture(t,behavior);
    assert.throws(()=>connectRuntime(config,{...f,tunnel:'mock-tunnel',npm:'mock-npm-cli.js',getKey:()=> 'dummy',bbcDrainGeneration:'generation-1'}),behavior.drainFails?/NOT_DRAINED/:/not ready/);
    if(behavior.drainFails) assert.ok(!f.calls.some(c=>c.args[1]==='stop'));
    assert.ok(!f.calls.some(c=>c.args[1]==='release'));
  }
});
