import { existsSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { oracleRuntimeLayout, managedOracleRuntimeReady } from './oracle-runtime.mjs';
import { loadConfig, platformPaths, runtimeEnvironment } from './codepilot.mjs';

const dir = fileURLToPath(new URL("../../../tools/oracle-knowledge-mcp/", import.meta.url));
const env = ['darwin', 'win32'].includes(process.platform)
  ? runtimeEnvironment(loadConfig(platformPaths(), false))
  : process.env;
const layout = oracleRuntimeLayout(dir, env);
const catalog = env.CODEPILOT_ORACLE_CATALOG_FILE ?? resolve(homedir(),
  'Library/Application Support/OracleKnowledgeMCP/catalog.sqlite3');
const configured = !!(env.CODEPILOT_ORACLE_PYTHON || env.CODEPILOT_ORACLE_CONNECTION_NAME ||
  env.CODEPILOT_ORACLE_CATALOG_FILE || env.CODEPILOT_ORACLE_SQLCL_BIN ||
  existsSync(catalog) || existsSync(layout.root) || existsSync(layout.legacyPython));
const checkCode = [
  'import importlib.metadata as m, pathlib, sys',
  'assert sys.version_info >= (3, 11)',
  'for line in pathlib.Path(sys.argv[1]).read_text().splitlines():',
  '    if line.strip() and not line.startswith("#"):',
  '        name, version = line.strip().split("==", 1)',
  '        assert m.version(name) == version, name',
  'import sqlglot, mcp, pydantic, sqlite3',
].join('\n');
function verified(python) {
  return existsSync(python) && spawnSync(python, ['-c', checkCode, layout.lock],
    { stdio: 'ignore', env, timeout: 30000, windowsHide: true }).status === 0;
}
function run(command, args) {
  const r = spawnSync(command, args, { stdio: 'inherit', env, windowsHide: true });
  if (r.error || r.status !== 0) throw Error('ORACLE_RUNTIME_SETUP_FAILED');
}

if (process.argv.includes('--if-configured') && !configured) {
  console.log('Oracle runtime: optional, not configured.');
} else if (env.CODEPILOT_ORACLE_PYTHON) {
  if (!isAbsolute(env.CODEPILOT_ORACLE_PYTHON) || !verified(env.CODEPILOT_ORACLE_PYTHON))
    throw Error('ORACLE_RUNTIME_OVERRIDE_INVALID');
  console.log('Oracle runtime: verified explicit Python override.');
} else if (managedOracleRuntimeReady(layout) && verified(layout.python)) {
  console.log('Oracle runtime: reused verified persistent environment.');
} else {
  mkdirSync(layout.root, { recursive: true, mode: 0o700 });
  const lockDir = layout.directory + '.install-lock';
  // Avoid concurrent installs into the same environment; fail before stopping the old gateway.
  try { mkdirSync(lockDir, { mode: 0o700 }); }
  catch { throw Error('ORACLE_RUNTIME_INSTALL_LOCKED'); }
  try {
    if (managedOracleRuntimeReady(layout)) {
      if (!verified(layout.python)) throw Error('ORACLE_RUNTIME_REPAIR_REQUIRED');
    } else {
      // A partial install has no ready marker and is never selected by the Gateway.
      mkdirSync(layout.directory, { recursive: true, mode: 0o700 });
      const pythonArg = process.argv.indexOf('--python');
      const explicit = pythonArg >= 0 ? process.argv[pythonArg + 1] : undefined;
      if (pythonArg >= 0 && !explicit) throw Error('ORACLE_RUNTIME_PYTHON_REQUIRED');
      const python = explicit ?? (process.platform === 'darwin' && existsSync('/opt/homebrew/bin/python3.14')
        ? '/opt/homebrew/bin/python3.14' : process.platform === 'win32' ? 'py' : 'python3');
      const prefix = python === 'py' ? ['-3'] : [];
      run(python, [...prefix, '-m', 'venv', resolve(layout.directory, '.venv')]);
      run(layout.python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', layout.lock]);
      if (!verified(layout.python)) throw Error('ORACLE_RUNTIME_VERIFICATION_FAILED');
      const temporary = layout.ready + '.tmp';
      writeFileSync(temporary, layout.fingerprint + '\n', { mode: 0o600 });
      renameSync(temporary, layout.ready);
    }
    console.log('Oracle runtime: persistent environment ready; SQLcl credentials, catalog and trust unchanged.');
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}
