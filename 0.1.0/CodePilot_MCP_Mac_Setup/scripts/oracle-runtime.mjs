import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

// Shared by setup, release preflight and the Gateway. Never store a venv in a release.
export function oracleRuntimeLayout(sourceDir, env = process.env, platform = process.platform, arch = process.arch) {
  const lock = resolve(sourceDir, 'requirements-lock.txt');
  const fingerprint = createHash('sha256').update(readFileSync(lock)).digest('hex');
  const root = resolve(env.CODEPILOT_DATA_DIR ?? resolve(homedir(), '.codepilot-mcp'), 'runtimes', 'oracle');
  const directory = resolve(root, platform + '-' + arch + '-' + fingerprint);
  const executable = platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  return { lock, fingerprint, root, directory, python: resolve(directory, '.venv', executable),
    legacyPython: resolve(sourceDir, '.venv', executable), ready: resolve(directory, '.ready') };
}

export function managedOracleRuntimeReady(layout) {
  try {
    return existsSync(layout.python) && readFileSync(layout.ready, 'utf8').trim() === layout.fingerprint;
  } catch { return false; }
}

export function resolveOraclePython(sourceDir, env = process.env) {
  const layout = oracleRuntimeLayout(sourceDir, env);
  const override = env.CODEPILOT_ORACLE_PYTHON;
  if (override) {
    if (!isAbsolute(override)) throw Error('ORACLE_PROFILE_INVALID');
    return override;
  }
  if (managedOracleRuntimeReady(layout)) return layout.python;
  // Old checkout installs remain usable until the first managed setup.
  if (existsSync(layout.legacyPython)) return layout.legacyPython;
  throw Error('ORACLE_RUNTIME_NOT_INSTALLED');
}
