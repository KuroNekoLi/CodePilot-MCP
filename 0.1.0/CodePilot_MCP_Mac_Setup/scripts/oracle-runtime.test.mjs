import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectRuntime } from './codepilot.mjs';
import { oracleRuntimeLayout, managedOracleRuntimeReady, resolveOraclePython } from './oracle-runtime.mjs';

test('Oracle preflight fails before stopping or reserving the running gateway', t => {
  const root = mkdtempSync(join(tmpdir(), 'oracle-preflight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist', 'index.js'), '');
  writeFileSync(join(root, 'package-lock.json'), '{}');
  const config = { version: 1, tunnelId: 'tunnel_' + '0'.repeat(32), alias: 'oracle-test', profile: 'oracle-test' };
  const calls = [];
  const execute = (command, args) => {
    calls.push(args);
    if (args[0]?.endsWith('setup-oracle.mjs')) throw new Error('ORACLE_RUNTIME_SETUP_FAILED');
    return JSON.stringify({ process_running: true, healthy: true, ready: true, tunnel_id: config.tunnelId });
  };
  assert.throws(() => connectRuntime(config, { root, execute, tunnel: 'mock-tunnel', npm: 'mock-npm-cli.js', getKey: () => 'dummy', bbcDrainGeneration: 'generation-1' }), /ORACLE_RUNTIME_SETUP_FAILED/);
  assert.ok(calls.some(args => args[0]?.endsWith('setup-oracle.mjs')));
  assert.ok(!calls.some(args => ['stop', 'connect', 'reserve'].includes(args[1])));
});

test('Oracle runtime is shared across releases, separated by platform, arch and lockfile, with legacy and override compatibility', t => {
  const root = mkdtempSync(join(tmpdir(), 'oracle-layout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { CODEPILOT_DATA_DIR: join(root, 'data') };
  const one = join(root, 'release-one'), two = join(root, 'release-two');
  for (const dir of [one, two]) {
    mkdirSync(dir);
    writeFileSync(join(dir, 'requirements-lock.txt'), 'sqlglot==30.25.0\n');
  }
  const a = oracleRuntimeLayout(one, env);
  const b = oracleRuntimeLayout(two, env);
  assert.equal(a.python, b.python);
  assert.notEqual(a.python, a.legacyPython);
  mkdirSync(join(a.legacyPython, '..'), { recursive: true });
  writeFileSync(a.legacyPython, '');
  assert.equal(resolveOraclePython(one, env), a.legacyPython);
  assert.throws(() => resolveOraclePython(two, env), /ORACLE_RUNTIME_NOT_INSTALLED/);
  mkdirSync(join(a.python, '..'), { recursive: true });
  writeFileSync(a.python, '');
  assert.equal(managedOracleRuntimeReady(a), false);
  assert.throws(() => resolveOraclePython(two, env), /ORACLE_RUNTIME_NOT_INSTALLED/);
  writeFileSync(a.ready, a.fingerprint);
  assert.equal(resolveOraclePython(one, env), a.python);
  assert.equal(resolveOraclePython(two, env), a.python);
  assert.equal(resolveOraclePython(two, { ...env, CODEPILOT_ORACLE_PYTHON: a.legacyPython }), a.legacyPython);
  assert.throws(() => resolveOraclePython(two, { ...env, CODEPILOT_ORACLE_PYTHON: 'relative/python' }), /ORACLE_PROFILE_INVALID/);
  assert.notEqual(oracleRuntimeLayout(one, env, 'darwin', 'arm64').python, oracleRuntimeLayout(one, env, 'win32', 'x64').python);
  assert.match(oracleRuntimeLayout(one, env, 'win32', 'x64').python, /Scripts[\\/]python\.exe$/);
  writeFileSync(join(two, 'requirements-lock.txt'), 'sqlglot==30.25.1\n');
  assert.notEqual(oracleRuntimeLayout(two, env).python, a.python);
  assert.throws(() => resolveOraclePython(two, env), /ORACLE_RUNTIME_NOT_INSTALLED/);
});
