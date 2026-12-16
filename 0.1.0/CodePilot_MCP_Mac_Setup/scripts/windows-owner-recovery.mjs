import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findTunnel, loadConfig, mcpCommand, platformPaths, run, runtimeEnvironment, secretCommand,
} from './codepilot.mjs';
import { reconcileDeploymentJournal } from './maintenance-reconcile.mjs';
import { releaseTargetMatches } from './release-lifecycle.mjs';
import {
  assertNoRecovery, ensureRoot, readAutoConfig, readAutoPin, releaseRoot, saveAutoPin, windowsProcessStart,
} from './runtime-auto-update.mjs';
import { WINDOWS_TASK } from './runtime-auto-update-install.mjs';
import {
  markKnownGood, readSupervisorState, retrySuccess, writeSupervisorState,
} from './runtime-supervisor-state.mjs';
import { ownerAdminRequest } from './worker-native-deployment.mjs';

const SHA_RE = /^[a-f0-9]{40}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const START_TICKS_RE = /^\d{15,20}$/;
const TERMINAL_STATES = new Set(['COMPLETED', 'ROLLED_BACK', 'CANCELLED']);
const CLEAN_JOURNAL_STATES = new Set(['COMPLETED', 'NOT_STARTED']);
const PREFIX = '/api/v2/maintenance';
const PROJECT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const RECOVERY_PLANS = Object.freeze([
  'VERIFIED_ROLLBACK',
  'CANCEL_UNSTARTED',
  'COMPLETE_VERIFIED_TARGET',
  'ARCHIVE_TERMINAL_ARTIFACTS',
  'NO_RECOVERY_NEEDED',
  'BLOCKED',
]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, canonical(value[key])]),
    );
  }
  return value;
}

export function computePlanDigest(planPayload) {
  return createHash('sha256').update(JSON.stringify(canonical(planPayload))).digest('hex');
}

function readRegularJson(filePath) {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) throw Error('RECOVERY_FILE_NOT_REGULAR');
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function psLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function runPowerShell(command) {
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference="Stop"; ' + command,
    ],
    { encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (r.error || r.status !== 0) throw Error('RECOVERY_POWERSHELL_FAILED');
  return (r.stdout ?? '').trim();
}

export function countActiveUpdaterProcesses() {
  if (process.platform !== 'win32') return 0;
  const out = runPowerShell(
    `$self=${process.pid}; @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {$_.ProcessId -ne $self -and $_.Name -match "^(node|wscript|cscript|cmd|git|ssh)(\\.exe)?$" -and $_.CommandLine -match "runtime-auto-update|update-v2-auto|update-windows-runtime|maintenance-supervisor|worker-native-deployment|restart-v3-auto|restart-v3-install"}).Count`,
  );
  if (!/^\d+$/.test(out)) throw Error('RECOVERY_PROCESS_PROBE_FAILED');
  return Number(out);
}

export function readWindowsTaskState() {
  if (process.platform !== 'win32') return { installed: false, enabled: null, state: 'NotInstalled' };
  const out = runPowerShell(
    `$t=Get-ScheduledTask -TaskName ${psLiteral(WINDOWS_TASK)} -TaskPath "\\" -ErrorAction SilentlyContinue; if($null -eq $t){'{"installed":false}'}else{[pscustomobject]@{installed=$true;enabled=[bool]$t.Settings.Enabled;state=$t.State.ToString()}|ConvertTo-Json -Compress}`,
  );
  return JSON.parse(out);
}

export function setWindowsTaskEnabled(enabled) {
  if (process.platform !== 'win32') return;
  const cmd = enabled ? 'Enable-ScheduledTask' : 'Disable-ScheduledTask';
  runPowerShell(`${cmd} -TaskName ${psLiteral(WINDOWS_TASK)} -TaskPath "\\" | Out-Null`);
}

export function inspectSupervisorLock(configDir, probeProcessStart = windowsProcessStart) {
  const lockPath = join(configDir, 'automatic-runtime-update.lock');
  if (!existsSync(lockPath)) return { present: false };
  let st;
  try {
    st = lstatSync(lockPath);
  } catch {
    return { present: true, valid: false, error_code: 'RECOVERY_LOCK_INVALID' };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { present: true, valid: false, error_code: 'RECOVERY_LOCK_INVALID' };
  }
  const entries = readdirSync(lockPath);
  if (entries.includes('reclaim.json')) {
    return { present: true, valid: false, error_code: 'RECOVERY_LOCK_RECLAIM_PRESENT' };
  }
  const ownerPath = join(lockPath, 'owner.json');
  if (!existsSync(ownerPath)) {
    return {
      present: true,
      valid: false,
      legacy_empty: entries.length === 0,
      error_code: entries.length === 0 ? 'RECOVERY_LEGACY_LOCK_REVIEW_REQUIRED' : 'RECOVERY_LOCK_INVALID',
    };
  }
  if (entries.some(name => name !== 'owner.json')) {
    return { present: true, valid: false, error_code: 'RECOVERY_LOCK_INVALID' };
  }
  let owner;
  try {
    owner = readRegularJson(ownerPath);
    if (
      owner?.schema !== 1
      || !Number.isSafeInteger(owner.pid)
      || owner.pid <= 0
      || typeof owner.start !== 'string'
      || !START_TICKS_RE.test(owner.start)
      || typeof owner.id !== 'string'
      || !UUID_RE.test(owner.id)
      || !['CHECKING', 'MUTATING', 'FINISHED'].includes(owner.phase)
    ) {
      return { present: true, valid: false, error_code: 'RECOVERY_LOCK_OWNER_INVALID' };
    }
  } catch {
    return { present: true, valid: false, error_code: 'RECOVERY_LOCK_OWNER_INVALID' };
  }
  let observed;
  try {
    observed = probeProcessStart(owner.pid);
  } catch {
    return {
      present: true,
      valid: true,
      owner,
      owner_alive: 'UNKNOWN',
      pid_reused: false,
      prior_process_stopped: false,
      error_code: 'RECOVERY_OWNER_PROBE_FAILED',
    };
  }
  if (observed !== null && (typeof observed !== 'string' || !START_TICKS_RE.test(observed))) {
    return {
      present: true,
      valid: true,
      owner,
      owner_alive: 'UNKNOWN',
      pid_reused: false,
      prior_process_stopped: false,
      error_code: 'RECOVERY_OWNER_PROBE_FAILED',
    };
  }
  if (observed === owner.start) {
    return {
      present: true,
      valid: true,
      owner,
      owner_alive: true,
      pid_reused: false,
      prior_process_stopped: false,
    };
  }
  return {
    present: true,
    valid: true,
    owner,
    owner_alive: false,
    pid_reused: observed !== null,
    prior_process_stopped: true,
  };
}

export function inspectHostLocks(configDir) {
  const cutoverPath = join(configDir, 'release-cutover.lock');
  let releaseCutover = { present: false, valid: true, empty: true };
  if (existsSync(cutoverPath)) {
    try {
      const st = lstatSync(cutoverPath);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        releaseCutover = { present: true, valid: false, empty: false, error_code: 'RECOVERY_HOST_LOCK_INVALID' };
      } else {
        const entries = readdirSync(cutoverPath);
        releaseCutover = {
          present: true,
          valid: entries.length === 0,
          empty: entries.length === 0,
          ...(entries.length === 0 ? {} : { error_code: 'RECOVERY_HOST_LOCK_NON_EMPTY' }),
        };
      }
    } catch {
      releaseCutover = { present: true, valid: false, empty: false, error_code: 'RECOVERY_HOST_LOCK_INVALID' };
    }
  }
  const windowsUpdatePath = join(configDir, 'windows-update.lock');
  return {
    release_cutover_lock: releaseCutover,
    windows_update_lock_present: existsSync(windowsUpdatePath),
  };
}

export function inspectPins(configDir) {
  const autoPinPath = join(configDir, 'runtime-auto-pin.json');
  const winPinPath = join(configDir, 'approved-windows-release.json');
  let autoPin = null;
  let windowsPin = null;
  let errorCode = null;
  try {
    if (!existsSync(autoPinPath) || !existsSync(winPinPath)) {
      errorCode = 'RECOVERY_PIN_MISSING';
    } else {
      const stAuto = lstatSync(autoPinPath);
      if (!stAuto.isFile() || stAuto.isSymbolicLink()) throw Error('RECOVERY_PIN_INVALID');
      autoPin = readAutoPin(configDir);
      windowsPin = readRegularJson(winPinPath);
      if (
        !windowsPin
        || typeof windowsPin.commit !== 'string'
        || !SHA_RE.test(windowsPin.commit)
        || windowsPin.release !== windowsPin.commit.slice(0, 7)
      ) {
        throw Error('RECOVERY_PIN_INVALID');
      }
    }
  } catch (error) {
    errorCode = errorCode || (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECOVERY_PIN_INVALID');
  }
  return {
    valid: !errorCode && Boolean(autoPin) && Boolean(windowsPin),
    error_code: errorCode,
    auto_pin: autoPin,
    windows_pin: windowsPin,
    pins_aligned: Boolean(autoPin && windowsPin && autoPin.commit === windowsPin.commit),
  };
}

export function inspectJournals(configDir) {
  const journalPath = join(configDir, 'maintenance-deployment-v2.json');
  const cutoverPath = join(configDir, 'cutover-worker-v2.json');
  let journal = null;
  let journalValid = false;
  let journalError = null;
  if (existsSync(journalPath)) {
    try {
      journal = readRegularJson(journalPath);
      if (
        journal?.schema_version !== 2
        || typeof journal.state !== 'string'
        || !journal.input
        || !journal.input.scope
        || !ID_RE.test(journal.input.scope.id ?? '')
        || !['GLOBAL', 'WORKER', 'PUBLISHER'].includes(journal.input.scope.type)
      ) {
        journalError = 'RECOVERY_JOURNAL_INVALID';
      } else {
        journalValid = true;
      }
    } catch {
      journalError = 'RECOVERY_JOURNAL_INVALID';
    }
  }
  let cutoverJournal = null;
  let cutoverError = null;
  if (existsSync(cutoverPath)) {
    try {
      cutoverJournal = readRegularJson(cutoverPath);
      if (cutoverJournal?.state !== 'VERIFIED') cutoverError = 'RECOVERY_CUTOVER_JOURNAL_UNRESOLVED';
    } catch {
      cutoverError = 'RECOVERY_CUTOVER_JOURNAL_INVALID';
    }
  }
  const deploymentId = journal?.input?.deployment_id;
  const validDeploymentId = typeof deploymentId === 'string' && ID_RE.test(deploymentId);
  return {
    present: existsSync(journalPath),
    valid: existsSync(journalPath) ? journalValid : true,
    error_code: journalError,
    journal,
    install_receipt_exists: validDeploymentId && existsSync(join(configDir, `install-${deploymentId}.receipt`)),
    restart_receipt_exists: validDeploymentId && existsSync(join(configDir, `restart-${deploymentId}.receipt`)),
    cutover_present: existsSync(cutoverPath),
    cutover_state: cutoverJournal?.state ?? null,
    cutover_error: cutoverError,
  };
}

export function defaultVerifyReleaseRoot(root, sha, { home = homedir(), platform = process.platform } = {}) {
  if (!SHA_RE.test(sha ?? '')) throw Error('RECOVERY_RELEASE_SHA_INVALID');
  if (home === homedir() && platform === process.platform) {
    ensureRoot(root, sha);
    if (!existsSync(join(root, 'dist', 'index.js'))) throw Error('RECOVERY_RELEASE_BUILD_MISSING');
    return;
  }
  const expectedRoot = releaseRoot(sha, home, platform);
  if (!existsSync(root) || !existsSync(expectedRoot) || realpathSync(root) !== realpathSync(expectedRoot)) {
    throw Error('RECOVERY_IMMUTABLE_ROOT_REQUIRED');
  }
  if (!existsSync(join(root, 'dist', 'index.js'))) throw Error('RECOVERY_RELEASE_BUILD_MISSING');
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (head.error || head.status !== 0 || (head.stdout ?? '').trim() !== sha) {
    throw Error('RECOVERY_IMMUTABLE_ROOT_REQUIRED');
  }
  const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (dirty.error || dirty.status !== 0 || (dirty.stdout ?? '').trim() !== '') {
    throw Error('RECOVERY_IMMUTABLE_ROOT_REQUIRED');
  }
}

export function inspectRuntimeTarget({
  runtimeStatus,
  config,
  alias,
  nodePath = process.execPath,
  candidateRevisions,
  home = homedir(),
  platform = process.platform,
  verifyReleaseRoot = defaultVerifyReleaseRoot,
}) {
  if (!runtimeStatus || runtimeStatus.process_running !== true) {
    return { running: false, healthy: false, verified_revision: null, matched_root: null, error_code: 'RECOVERY_RUNTIME_NOT_RUNNING' };
  }
  if (runtimeStatus.healthy !== true || runtimeStatus.ready !== true) {
    return { running: true, healthy: false, verified_revision: null, matched_root: null, error_code: 'RECOVERY_RUNTIME_UNHEALTHY' };
  }
  if (runtimeStatus.tunnel_id !== config.tunnelId || runtimeStatus.alias !== alias) {
    return { running: true, healthy: false, verified_revision: null, matched_root: null, error_code: 'RECOVERY_RUNTIME_IDENTITY_MISMATCH' };
  }
  if (runtimeStatus.process?.target_kind !== 'command' || typeof runtimeStatus.process?.target_value !== 'string') {
    return { running: true, healthy: false, verified_revision: null, matched_root: null, error_code: 'RECOVERY_RUNTIME_TARGET_UNKNOWN' };
  }
  const uniqueShas = [...new Set((candidateRevisions ?? []).filter(sha => SHA_RE.test(sha ?? '')))];
  for (const sha of uniqueShas) {
    const root = releaseRoot(sha, home, platform);
    const expectedCmd = mcpCommand(nodePath, join(root, 'scripts', 'codepilot.mjs'));
    const exact = releaseTargetMatches(runtimeStatus, config.tunnelId, alias, expectedCmd);
    const winMatch = platform === 'win32'
      && runtimeStatus.process.target_value.toLowerCase() === expectedCmd.toLowerCase();
    if (exact || winMatch) {
      try {
        verifyReleaseRoot(root, sha, { home, platform });
        return {
          running: true,
          healthy: true,
          verified_revision: sha,
          matched_root: root,
          target_value: runtimeStatus.process.target_value,
          error_code: null,
        };
      } catch (error) {
        return {
          running: true,
          healthy: false,
          verified_revision: null,
          matched_root: root,
          target_value: runtimeStatus.process.target_value,
          error_code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECOVERY_RELEASE_UNVERIFIED',
        };
      }
    }
  }
  return {
    running: true,
    healthy: false,
    verified_revision: null,
    matched_root: null,
    target_value: runtimeStatus.process.target_value,
    error_code: 'RECOVERY_RUNTIME_REVISION_UNRECOGNIZED',
  };
}

export function evaluateRecoveryPlan(snapshot) {
  const blockers = [];
  const { central, local, device_id: deviceId } = snapshot;

  if (central?.status?.maintenance_protocol !== 2) blockers.push('CENTRAL_PROTOCOL_INVALID');
  if (central?.status?.global?.admission !== 'OPEN') blockers.push('GLOBAL_MAINTENANCE_ACTIVE');
  if (!deviceId || !ID_RE.test(deviceId)) blockers.push('DEVICE_ID_UNRESOLVED');
  if (local.device_mismatch) blockers.push('DEVICE_ID_MISMATCH');

  const scoped = central?.status?.workers?.find(w => w.device_id === deviceId) ?? null;
  if (deviceId && central?.status?.maintenance_protocol === 2 && !scoped) {
    blockers.push('DEVICE_NOT_REGISTERED');
  }

  if (local.active_updater_processes !== 0) blockers.push('UPDATER_PROCESS_ACTIVE');
  if (local.lock.present) {
    if (!local.lock.valid) blockers.push(local.lock.error_code || 'LOCK_INVALID');
    else if (local.lock.owner_alive === true) blockers.push('UPDATER_PROCESS_ACTIVE');
    else if (local.lock.owner_alive === 'UNKNOWN' || local.lock.prior_process_stopped !== true) {
      blockers.push(local.lock.error_code || 'LOCK_OWNER_PROBE_FAILED');
    }
  }
  if (!local.host_locks.release_cutover_lock.valid) blockers.push('HOST_LOCK_INVALID');
  if (local.host_locks.windows_update_lock_present) blockers.push('LEGACY_HOST_LOCK_PRESENT');
  if (local.journals.cutover_error) blockers.push('CUTOVER_JOURNAL_UNRESOLVED');
  if (local.task?.installed && local.task.state === 'Running') blockers.push('SCHEDULED_TASK_RUNNING');
  if (!local.journals.valid) blockers.push(local.journals.error_code || 'JOURNAL_INVALID');
  if (local.journals.present && local.journals.valid && local.journals.journal.input.scope.type !== 'WORKER') {
    blockers.push('JOURNAL_SCOPE_UNSUPPORTED');
  }
  if (local.journals.present && local.journals.valid && central?.reconcile_error) {
    blockers.push('JOURNAL_RECONCILE_FAILED');
  }
  if (!local.pins.valid) blockers.push(local.pins.error_code || 'PINS_INVALID');
  if (!local.runtime.healthy || !local.runtime.verified_revision) {
    blockers.push(local.runtime.error_code || 'RUNTIME_NOT_HEALTHY');
  }

  const artifactsToArchive = [];
  if (local.lock.present && local.lock.valid) artifactsToArchive.push('automatic-runtime-update.lock');
  if (local.host_locks.release_cutover_lock.present && local.host_locks.release_cutover_lock.valid) {
    artifactsToArchive.push('release-cutover.lock');
  }

  const buildResult = ({
    kind,
    executable,
    expectedRevision = null,
    pinSyncNeeded = false,
    session = null,
    nextSteps = [],
  }) => {
    const sortedArtifacts = [...new Set(artifactsToArchive)].sort();
    const payload = {
      device_id: deviceId ?? null,
      kind,
      session_id: session?.session_id ?? null,
      session_state: session?.state ?? null,
      generation: session?.generation ?? null,
      state_version: session?.state_version ?? null,
      observed_revision: local.runtime.verified_revision ?? null,
      expected_revision: expectedRevision,
      pin_sync_needed: pinSyncNeeded,
      artifacts_to_archive: executable ? sortedArtifacts : [],
    };
    const planDigest = computePlanDigest(payload);
    return {
      ...payload,
      executable,
      blockers: [...new Set(blockers)],
      plan_digest: planDigest,
      confirm_code: planDigest.slice(0, 12),
      next_steps: nextSteps,
      recommended_command: executable
        ? `node scripts/windows-owner-recovery.mjs --execute --plan ${kind} --plan-digest ${planDigest}`
        : null,
    };
  };

  if (blockers.length > 0) {
    return buildResult({ kind: 'BLOCKED', executable: false });
  }

  const active = scoped.active_session;
  const leases = scoped.leases;
  if (leases?.drained !== true || leases.live_count !== 0 || leases.unresolved_publisher !== 0) {
    blockers.push('WORKER_NOT_DRAINED');
    return buildResult({ kind: 'BLOCKED', executable: false, session: active });
  }

  const observedRev = local.runtime.verified_revision;
  const autoRev = local.pins.auto_pin.commit;
  const winRev = local.pins.windows_pin.commit;
  const j = local.journals.present ? local.journals.journal : null;
  const reconcile = central.reconcile;

  if (active) {
    const session = central.session ?? active;
    if (j && reconcile?.session_id && reconcile.session_id !== active.session_id) {
      blockers.push('JOURNAL_SESSION_MISMATCH');
      return buildResult({ kind: 'BLOCKED', executable: false, session });
    }
    const evaluatedAt = central.status.evaluated_at_ms;
    const isStale = Number.isSafeInteger(evaluatedAt)
      && (evaluatedAt - session.heartbeat_at_ms >= 120_000 || evaluatedAt >= session.deadline_at_ms);
    if (session.state !== 'RECOVERY_REQUIRED' && !isStale && session.owner?.type !== 'ADMIN') {
      blockers.push('OWNER_SESSION_FRESH_NON_ADMIN');
      return buildResult({ kind: 'BLOCKED', executable: false, session });
    }
    if (j) artifactsToArchive.push('maintenance-deployment-v2.json');

    if (session.operation_kind === 'DEPLOY') {
      const prev = session.previous_revision;
      const target = session.target_revision;
      if (!SHA_RE.test(prev ?? '') || !SHA_RE.test(target ?? '')) {
        blockers.push('SESSION_REVISIONS_INVALID');
        return buildResult({ kind: 'BLOCKED', executable: false, session });
      }
      if (observedRev === prev) {
        if (autoRev !== prev || winRev !== prev) {
          blockers.push('PIN_REVISION_MISMATCH');
          return buildResult({ kind: 'BLOCKED', executable: false, session, expectedRevision: prev });
        }
        const canCancelUnstarted = session.evidence_present === false
          && !local.journals.install_receipt_exists
          && j?.state !== 'DEPLOYING'
          && j?.session?.state !== 'DEPLOYING'
          && !['ROLLING_BACK', 'VERIFYING'].includes(session.state);
        if (canCancelUnstarted) {
          return buildResult({
            kind: 'CANCEL_UNSTARTED',
            executable: true,
            expectedRevision: prev,
            session,
            nextSteps: [
              'admin_takeover_with_no_side_effects_proof',
              'transition_recover_cancel_unstarted',
              'verify_worker_admission_open',
              'archive_residual_journal_and_locks',
            ],
          });
        }
        if (!central.worker_round_trip) {
          blockers.push('WORKER_ROUND_TRIP_UNAVAILABLE');
          return buildResult({ kind: 'BLOCKED', executable: false, session, expectedRevision: prev });
        }
        return buildResult({
          kind: 'VERIFIED_ROLLBACK',
          executable: true,
          expectedRevision: prev,
          session,
          nextSteps: [
            'admin_takeover_with_rollback_proof',
            'transition_begin_rollback',
            'verify_previous_runtime_and_worker_round_trip',
            'transition_verify_deploy_rollback_verified',
            'transition_complete_to_rolled_back',
            'verify_worker_admission_open',
            'archive_residual_journal_and_locks',
          ],
        });
      }
      if (observedRev === target) {
        if (!central.worker_round_trip) {
          blockers.push('WORKER_ROUND_TRIP_UNAVAILABLE');
          return buildResult({ kind: 'BLOCKED', executable: false, session, expectedRevision: target });
        }
        if (![prev, target].includes(autoRev) || ![prev, target].includes(winRev)) {
          blockers.push('PIN_REVISION_MISMATCH');
          return buildResult({ kind: 'BLOCKED', executable: false, session, expectedRevision: target });
        }
        const pinSyncNeeded = autoRev !== target || winRev !== target;
        return buildResult({
          kind: 'COMPLETE_VERIFIED_TARGET',
          executable: true,
          expectedRevision: target,
          pinSyncNeeded,
          session,
          nextSteps: [
            'admin_takeover_with_verify_target_proof',
            'transition_recover_verify_target',
            ...(pinSyncNeeded ? ['sync_local_pins_to_target_revision'] : []),
            'verify_target_runtime_and_worker_round_trip',
            'transition_verify_deploy_verified',
            'transition_complete_to_completed',
            'verify_worker_admission_open',
            'archive_residual_journal_and_locks',
          ],
        });
      }
      blockers.push('REVISION_MISMATCH');
      return buildResult({ kind: 'BLOCKED', executable: false, session });
    }

    if (session.operation_kind === 'MANUAL') {
      const prev = session.previous_revision;
      if (prev && (observedRev !== prev || autoRev !== prev || winRev !== prev)) {
        blockers.push(observedRev !== prev ? 'REVISION_MISMATCH' : 'PIN_REVISION_MISMATCH');
        return buildResult({ kind: 'BLOCKED', executable: false, session, expectedRevision: prev });
      }
      return buildResult({
        kind: 'CANCEL_UNSTARTED',
        executable: true,
        expectedRevision: prev || observedRev,
        session,
        nextSteps: [
          'admin_takeover_with_no_side_effects_proof',
          'transition_recover_cancel_unstarted',
          'verify_worker_admission_open',
          'archive_residual_journal_and_locks',
        ],
      });
    }

    blockers.push('UNSUPPORTED_OPERATION_KIND');
    return buildResult({ kind: 'BLOCKED', executable: false, session });
  }

  // No active WORKER session on Coordinator (admission is OPEN).
  if (scoped.effective_admission !== 'OPEN') {
    blockers.push('WORKER_ADMISSION_NOT_OPEN');
    return buildResult({ kind: 'BLOCKED', executable: false });
  }

  let expectedRevision = observedRev;
  if (j) {
    if (reconcile?.state === 'COMPLETED') {
      expectedRevision = j.input.target_revision;
    } else if (reconcile?.state === 'ROLLED_BACK' || reconcile?.state === 'CANCELLED') {
      expectedRevision = j.input.previous_revision;
    } else if (
      reconcile?.state === 'UNRESOLVED'
      && reconcile.operation === 'NOT_FOUND'
      && !local.journals.install_receipt_exists
      && !local.journals.restart_receipt_exists
    ) {
      expectedRevision = j.input.previous_revision;
    } else {
      blockers.push('CENTRAL_SESSION_STATE_AMBIGUOUS');
      return buildResult({ kind: 'BLOCKED', executable: false });
    }
    if (observedRev !== expectedRevision) {
      blockers.push('REVISION_MISMATCH');
      return buildResult({ kind: 'BLOCKED', executable: false, expectedRevision });
    }
  }

  if (autoRev !== expectedRevision || winRev !== expectedRevision) {
    blockers.push('PIN_REVISION_MISMATCH');
    return buildResult({ kind: 'BLOCKED', executable: false, expectedRevision });
  }

  if (j && (!CLEAN_JOURNAL_STATES.has(j.state) || (reconcile?.state && TERMINAL_STATES.has(reconcile.state) && j.state !== reconcile.state))) {
    artifactsToArchive.push('maintenance-deployment-v2.json');
  }

  if (artifactsToArchive.length > 0) {
    return buildResult({
      kind: 'ARCHIVE_TERMINAL_ARTIFACTS',
      executable: true,
      expectedRevision,
      session: central.session,
      nextSteps: [
        'verify_central_admission_open_and_local_evidence',
        'archive_residual_journal_and_locks',
      ],
    });
  }

  return buildResult({
    kind: 'NO_RECOVERY_NEEDED',
    executable: false,
    expectedRevision,
    session: central.session,
  });
}

function defaultReadWorkerCentral({ config, runtimeRoot, env = process.env, platform = process.platform }) {
  try {
    const workerEnv = runtimeEnvironment(config, env);
    if (!workerEnv.BBC_WORKFLOW_WORKER_TOKEN) {
      const cmd = secretCommand('load', 'bbc-worker', platform, PROJECT_ROOT);
      workerEnv.BBC_WORKFLOW_WORKER_TOKEN = run(cmd.command, cmd.args, { capture: true, timeout: 120000 }).trim();
    }
    const candidates = [
      join(PROJECT_ROOT, 'scripts', 'worker-deployment-guard.mjs'),
      ...(runtimeRoot ? [join(runtimeRoot, 'scripts', 'worker-deployment-guard.mjs')] : []),
    ];
    const guard = candidates.find(p => existsSync(p) && existsSync(join(resolve(p, '..', '..'), 'dist', 'coordinator', 'bbc-client.js')));
    if (!guard) return { ok: false, error_code: 'WORKER_GUARD_SCRIPT_UNAVAILABLE' };
    const status = JSON.parse(run(process.execPath, [guard, 'status'], { capture: true, timeout: 25000, env: workerEnv }));
    const deviceId = status?.workers?.length === 1 ? status.workers[0].device_id : null;
    if (status?.maintenance_protocol !== 2 || !deviceId) {
      return { ok: false, error_code: 'WORKER_STATUS_INVALID' };
    }
    return { ok: true, status, device_id: deviceId };
  } catch (error) {
    return {
      ok: false,
      error_code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'WORKER_ROUND_TRIP_FAILED',
    };
  }
}

export function resolveOwnerRequest(configDir, env = process.env, platform = process.platform) {
  let autoConfig = null;
  try {
    autoConfig = readAutoConfig(configDir);
  } catch (error) {
    if (error?.message !== 'AUTO_UPDATE_NOT_PROVISIONED') throw error;
  }
  if (autoConfig) {
    if (
      (env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET && env.CODEPILOT_RELEASE_DRAIN_SSH_TARGET !== autoConfig.ssh_target)
      || (env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY && env.CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY !== autoConfig.ssh_identity)
    ) {
      throw Error('RECOVERY_OWNER_CONFIG_MISMATCH');
    }
    return ownerAdminRequest(
      { ...env, CODEPILOT_RELEASE_DRAIN_SSH_TARGET: autoConfig.ssh_target, CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY: autoConfig.ssh_identity },
      spawnSync,
      platform,
    );
  }
  return ownerAdminRequest(env, spawnSync, platform);
}

export async function inspectWindowsRecovery({
  configDir,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  nodePath = process.execPath,
  deviceId: explicitDeviceId,
  request,
  readRuntimeStatus,
  readWorkerCentral,
  probeProcessStart = windowsProcessStart,
  countUpdaters = countActiveUpdaterProcesses,
  readTask = readWindowsTaskState,
  verifyReleaseRoot = defaultVerifyReleaseRoot,
  now = Date.now,
} = {}) {
  const paths = platformPaths('win32', env, home);
  const resolvedDir = configDir ?? paths.configDir;
  const config = loadConfig({ ...paths, configDir: resolvedDir, configFile: join(resolvedDir, 'config.json') });
  const alias = config.alias || paths.alias;
  const adminRequest = request ?? resolveOwnerRequest(resolvedDir, env, platform);

  const lock = inspectSupervisorLock(resolvedDir, probeProcessStart);
  const hostLocks = inspectHostLocks(resolvedDir);
  const pins = inspectPins(resolvedDir);
  const journals = inspectJournals(resolvedDir);
  const activeUpdaterProcesses = countUpdaters();
  const task = readTask();

  const status = await adminRequest({ method: 'GET', path: `${PREFIX}/status` });
  if (status?.maintenance_protocol !== 2) throw Error('NATIVE_MAINTENANCE_PROTOCOL_REQUIRED');

  let reconcile = null;
  let reconcileError = null;
  let centralSession = null;
  if (journals.present && journals.valid) {
    try {
      reconcile = await reconcileDeploymentJournal(journals.journal, adminRequest);
      if (reconcile.session_id) {
        centralSession = await adminRequest({ method: 'GET', path: `${PREFIX}/sessions/${reconcile.session_id}` });
      }
    } catch (error) {
      reconcileError = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'RECOVERY_RECONCILE_FAILED';
    }
  }

  const candidateRevisions = [
    pins.auto_pin?.commit,
    pins.windows_pin?.commit,
    journals.journal?.input?.previous_revision,
    journals.journal?.input?.target_revision,
    centralSession?.previous_revision,
    centralSession?.target_revision,
  ];
  const runtimeStatus = await (readRuntimeStatus ?? (() => {
    const tunnel = findTunnel(config, env, PROJECT_ROOT);
    return JSON.parse(run(tunnel, ['runtimes', 'status', alias, '--json'], { capture: true, timeout: 15000, env: runtimeEnvironment(config, env) }));
  }))();

  const runtime = inspectRuntimeTarget({
    runtimeStatus,
    config,
    alias,
    nodePath,
    candidateRevisions,
    home,
    platform,
    verifyReleaseRoot,
  });

  const workerCentral = await (readWorkerCentral
    ? readWorkerCentral()
    : Promise.resolve(defaultReadWorkerCentral({ config, runtimeRoot: runtime.matched_root, env, platform })));

  const deviceCandidates = [
    explicitDeviceId,
    workerCentral?.ok ? workerCentral.device_id : null,
    journals.valid && journals.journal?.input?.scope?.type === 'WORKER' ? journals.journal.input.scope.id : null,
  ].filter(Boolean);
  const uniqueDevices = [...new Set(deviceCandidates)];
  const deviceMismatch = uniqueDevices.length > 1;
  const resolvedDeviceId = deviceMismatch ? null : (uniqueDevices[0] ?? null);

  if (!centralSession && resolvedDeviceId) {
    const scoped = status.workers?.find(w => w.device_id === resolvedDeviceId);
    if (scoped?.active_session) centralSession = scoped.active_session;
  }

  const snapshot = {
    authority: 'vps-coordinator',
    mode: 'READ_ONLY_PREFLIGHT',
    mutation_performed: false,
    observed_at_ms: now(),
    device_id: resolvedDeviceId,
    central: {
      status,
      session: centralSession,
      reconcile,
      reconcile_error: reconcileError,
      worker_round_trip: Boolean(workerCentral?.ok),
      worker_round_trip_error: workerCentral?.ok ? null : (workerCentral?.error_code ?? 'WORKER_ROUND_TRIP_FAILED'),
    },
    local: {
      config_dir: resolvedDir,
      device_mismatch: deviceMismatch,
      active_updater_processes: activeUpdaterProcesses,
      task,
      lock,
      host_locks: hostLocks,
      pins,
      journals: {
        present: journals.present,
        valid: journals.valid,
        error_code: journals.error_code,
        state: journals.journal?.state ?? null,
        journal: journals.journal,
        install_receipt_exists: journals.install_receipt_exists,
        restart_receipt_exists: journals.restart_receipt_exists,
        cutover_present: journals.cutover_present,
        cutover_state: journals.cutover_state,
        cutover_error: journals.cutover_error,
      },
      runtime,
    },
  };

  return {
    ...snapshot,
    plan: evaluateRecoveryPlan(snapshot),
  };
}

function syncWindowsPinsAtomic({ configDir, previousRevision, targetRevision, pins, home, platform }) {
  const expectedRoot = releaseRoot(targetRevision, home, platform);
  if (pins.windows_pin.commit !== targetRevision) {
    if (pins.windows_pin.commit !== previousRevision || pins.windows_pin.release !== previousRevision.slice(0, 7)) {
      throw Error('WINDOWS_APPROVED_RELEASE_PIN_MISMATCH');
    }
    if (!existsSync(expectedRoot)) throw Error('WINDOWS_APPROVED_RELEASE_PATH_MISMATCH');
    const pinPath = join(configDir, 'approved-windows-release.json');
    const suffix = randomUUID();
    const temp = `${pinPath}.${suffix}`;
    copyFileSync(pinPath, `${pinPath}.before-${suffix}`);
    writeFileSync(temp, JSON.stringify({ commit: targetRevision, release: targetRevision.slice(0, 7) }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, pinPath);
  }
  if (pins.auto_pin.commit !== targetRevision) {
    saveAutoPin(configDir, previousRevision, targetRevision);
  }
}

export async function executeWindowsRecovery({
  planKind,
  planDigest,
  reason = 'Owner verified Windows deployment recovery',
  confirm,
  configDir,
  home = homedir(),
  platform = process.platform,
  env = process.env,
  nodePath = process.execPath,
  deviceId: explicitDeviceId,
  request,
  readRuntimeStatus,
  readWorkerCentral,
  probeProcessStart = windowsProcessStart,
  countUpdaters = countActiveUpdaterProcesses,
  readTask = readWindowsTaskState,
  setTaskEnabled = setWindowsTaskEnabled,
  verifyReleaseRoot = defaultVerifyReleaseRoot,
  now = Date.now,
  authorizationMeta = null,
} = {}) {
  if (!['VERIFIED_ROLLBACK', 'CANCEL_UNSTARTED', 'COMPLETE_VERIFIED_TARGET', 'ARCHIVE_TERMINAL_ARTIFACTS'].includes(planKind)) {
    throw Error('RECOVERY_PLAN_NOT_EXECUTABLE');
  }
  if (typeof planDigest !== 'string' || !DIGEST_RE.test(planDigest)) throw Error('RECOVERY_PLAN_DIGEST_INVALID');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw Error('RECOVERY_REASON_INVALID');
  if (typeof confirm !== 'function') throw Error('RECOVERY_CONFIRMATION_REQUIRED');

  const paths = platformPaths('win32', env, home);
  const resolvedDir = configDir ?? paths.configDir;
  const config = loadConfig({ ...paths, configDir: resolvedDir, configFile: join(resolvedDir, 'config.json') });
  const alias = config.alias || paths.alias;
  const adminRequest = request ?? resolveOwnerRequest(resolvedDir, env, platform);

  const inspectNow = () => inspectWindowsRecovery({
    configDir: resolvedDir,
    home,
    platform,
    env,
    nodePath,
    deviceId: explicitDeviceId,
    request: adminRequest,
    readRuntimeStatus,
    readWorkerCentral,
    probeProcessStart,
    countUpdaters,
    readTask,
    verifyReleaseRoot,
    now,
  });

  const initial = await inspectNow();
  if (!initial.plan.executable) throw Error('RECOVERY_NOT_EXECUTABLE');
  if (initial.plan.kind !== planKind || initial.plan.plan_digest !== planDigest) throw Error('RECOVERY_PLAN_CHANGED');

  const confirmed = await confirm(initial);
  if (confirmed !== true) throw Error('RECOVERY_CANCELLED_BY_OWNER');

  let disabledTask = false;
  let archiveFailed = false;
  const actionsExecuted = [];
  const post = (path, body) => {
    const key = randomUUID();
    actionsExecuted.push({ path, action: body.action ?? path.split('/').at(-1), key });
    return adminRequest({ method: 'POST', path: `${PREFIX}${path}`, key, body });
  };

  try {
    if (initial.local.task?.installed && initial.local.task.enabled === true) {
      setTaskEnabled(false);
      disabledTask = true;
      const rechecked = await inspectNow();
      if (!rechecked.plan.executable || rechecked.plan.kind !== planKind || rechecked.plan.plan_digest !== planDigest) {
        throw Error('RECOVERY_PLAN_CHANGED');
      }
    }

    const activeSnapshot = initial;
    const deviceId = activeSnapshot.device_id;
    const expectedRevision = activeSnapshot.plan.expected_revision;
    let session = activeSnapshot.central.session;

    const assertWorkerAndRuntime = async (expectedSession, revision) => {
      const centralWorker = await (readWorkerCentral
        ? readWorkerCentral()
        : Promise.resolve(defaultReadWorkerCentral({ config, runtimeRoot: releaseRoot(revision, home, platform), env, platform })));
      if (!centralWorker?.ok || centralWorker.device_id !== deviceId) throw Error('RECOVERY_WORKER_ROUND_TRIP_FAILED');
      const ws = centralWorker.status;
      const scoped = ws?.workers?.find(w => w.device_id === deviceId);
      const active = scoped?.active_session;
      if (
        ws?.maintenance_protocol !== 2
        || ws.global?.admission !== 'OPEN'
        || scoped?.effective_admission !== 'BLOCKED'
        || active?.session_id !== expectedSession.session_id
        || active.generation !== expectedSession.generation
        || active.state !== expectedSession.state
        || active.state_version !== expectedSession.state_version
        || scoped.leases?.drained !== true
        || scoped.leases.live_count !== 0
        || scoped.leases.unresolved_publisher !== 0
      ) {
        throw Error('RECOVERY_CENTRAL_ROUND_TRIP_MISMATCH');
      }
      const rtStatus = await (readRuntimeStatus ?? (() => {
        const tunnel = findTunnel(config, env, PROJECT_ROOT);
        return JSON.parse(run(tunnel, ['runtimes', 'status', alias, '--json'], { capture: true, timeout: 15000, env: runtimeEnvironment(config, env) }));
      }))();
      const rt = inspectRuntimeTarget({
        runtimeStatus: rtStatus,
        config,
        alias,
        nodePath,
        candidateRevisions: [revision],
        home,
        platform,
        verifyReleaseRoot,
      });
      if (!rt.healthy || rt.verified_revision !== revision) throw Error('RECOVERY_RUNTIME_UNVERIFIED');
      const currentPins = inspectPins(resolvedDir);
      if (!currentPins.valid || currentPins.auto_pin.commit !== revision || currentPins.windows_pin.commit !== revision) {
        throw Error('RECOVERY_PINS_UNVERIFIED');
      }
      if (countUpdaters() !== 0) throw Error('RECOVERY_UPDATER_ACTIVE');
    };

    const ensureAdminTakeover = async (s, disposition, extraProof = {}) => {
      let current = s;
      const centralNow = activeSnapshot.central.status.evaluated_at_ms;
      const stale = Number.isSafeInteger(centralNow)
        && (centralNow - current.heartbeat_at_ms >= 120_000 || centralNow >= current.deadline_at_ms);
      if (current.state !== 'RECOVERY_REQUIRED' && !stale) {
        current = await post(`/sessions/${current.session_id}/transition`, {
          generation: current.generation,
          expected_state_version: current.state_version,
          action: 'request-recovery',
        });
      }
      const taken = await post(`/sessions/${current.session_id}/takeover`, {
        generation: current.generation,
        expected_state_version: current.state_version,
        reason: reason.trim(),
        evidence: {
          kind: 'RECOVERY_PROOF',
          session_id: current.session_id,
          generation: current.generation,
          receipt_id: randomUUID(),
          observed_at_ms: now(),
          lock_held: true,
          prior_process_stopped: true,
          disposition,
          ...extraProof,
        },
      });
      if (taken.generation === current.generation || taken.last_error_code !== 'ADMIN_TAKEOVER') {
        throw Error('RECOVERY_TAKEOVER_UNVERIFIED');
      }
      return taken;
    };

    if (planKind === 'VERIFIED_ROLLBACK') {
      const taken = await ensureAdminTakeover(session, 'ROLLBACK', {
        observed_revision: expectedRevision,
        compatible_previous: true,
        backup_verified: true,
      });
      const rolling = await post(`/sessions/${taken.session_id}/transition`, {
        generation: taken.generation,
        expected_state_version: taken.state_version,
        action: 'begin-rollback',
        evidence: {
          kind: 'RECOVERY_PROOF',
          session_id: taken.session_id,
          generation: taken.generation,
          receipt_id: randomUUID(),
          observed_at_ms: now(),
          lock_held: true,
          prior_process_stopped: true,
          disposition: 'ROLLBACK',
          observed_revision: expectedRevision,
          compatible_previous: true,
          backup_verified: true,
        },
      });
      if (rolling.state !== 'ROLLING_BACK') throw Error('RECOVERY_ROLLBACK_STATE_UNVERIFIED');
      await assertWorkerAndRuntime(rolling, expectedRevision);
      const verifying = await post(`/sessions/${rolling.session_id}/transition`, {
        generation: rolling.generation,
        expected_state_version: rolling.state_version,
        action: 'verify-deploy',
        evidence: {
          kind: 'NATIVE_RECEIPT',
          phase: 'ROLLBACK_VERIFIED',
          receipt_id: randomUUID(),
          session_id: rolling.session_id,
          generation: rolling.generation,
          deployment_id: rolling.deployment_id,
          scope_type: 'WORKER',
          scope_id: deviceId,
          target_revision: rolling.target_revision,
          observed_revision: expectedRevision,
          observed_at_ms: now(),
          lock_held: true,
          health_ready: true,
          protocol: 2,
          round_trip: true,
        },
      });
      if (verifying.state !== 'VERIFYING') throw Error('RECOVERY_VERIFY_STATE_UNVERIFIED');
      session = await post(`/sessions/${verifying.session_id}/transition`, {
        generation: verifying.generation,
        expected_state_version: verifying.state_version,
        action: 'complete',
      });
      if (session.state !== 'ROLLED_BACK') throw Error('RECOVERY_COMPLETION_UNVERIFIED');
    } else if (planKind === 'CANCEL_UNSTARTED') {
      const extraProof = {
        no_side_effects: true,
        ...(session.previous_revision ? { observed_revision: session.previous_revision } : {}),
      };
      const taken = await ensureAdminTakeover(session, 'CANCEL_UNSTARTED', extraProof);
      session = await post(`/sessions/${taken.session_id}/transition`, {
        generation: taken.generation,
        expected_state_version: taken.state_version,
        action: 'recover',
        evidence: {
          kind: 'RECOVERY_PROOF',
          session_id: taken.session_id,
          generation: taken.generation,
          receipt_id: randomUUID(),
          observed_at_ms: now(),
          lock_held: true,
          prior_process_stopped: true,
          disposition: 'CANCEL_UNSTARTED',
          ...extraProof,
        },
      });
      if (session.state !== 'CANCELLED') throw Error('RECOVERY_CANCEL_UNVERIFIED');
    } else if (planKind === 'COMPLETE_VERIFIED_TARGET') {
      const taken = await ensureAdminTakeover(session, 'VERIFY_TARGET', {
        observed_revision: expectedRevision,
      });
      const deploying = await post(`/sessions/${taken.session_id}/transition`, {
        generation: taken.generation,
        expected_state_version: taken.state_version,
        action: 'recover',
        evidence: {
          kind: 'RECOVERY_PROOF',
          session_id: taken.session_id,
          generation: taken.generation,
          receipt_id: randomUUID(),
          observed_at_ms: now(),
          lock_held: true,
          prior_process_stopped: true,
          disposition: 'VERIFY_TARGET',
          observed_revision: expectedRevision,
        },
      });
      if (deploying.state !== 'DEPLOYING') throw Error('RECOVERY_DEPLOYING_STATE_UNVERIFIED');
      if (activeSnapshot.plan.pin_sync_needed) {
        syncWindowsPinsAtomic({
          configDir: resolvedDir,
          previousRevision: deploying.previous_revision,
          targetRevision: expectedRevision,
          pins: activeSnapshot.local.pins,
          home,
          platform,
        });
      }
      await assertWorkerAndRuntime(deploying, expectedRevision);
      const verifying = await post(`/sessions/${deploying.session_id}/transition`, {
        generation: deploying.generation,
        expected_state_version: deploying.state_version,
        action: 'verify-deploy',
        evidence: {
          kind: 'NATIVE_RECEIPT',
          phase: 'VERIFIED',
          receipt_id: randomUUID(),
          session_id: deploying.session_id,
          generation: deploying.generation,
          deployment_id: deploying.deployment_id,
          scope_type: 'WORKER',
          scope_id: deviceId,
          target_revision: expectedRevision,
          observed_revision: expectedRevision,
          observed_at_ms: now(),
          lock_held: true,
          health_ready: true,
          protocol: 2,
          round_trip: true,
        },
      });
      if (verifying.state !== 'VERIFYING') throw Error('RECOVERY_VERIFY_STATE_UNVERIFIED');
      session = await post(`/sessions/${verifying.session_id}/transition`, {
        generation: verifying.generation,
        expected_state_version: verifying.state_version,
        action: 'complete',
      });
      if (session.state !== 'COMPLETED') throw Error('RECOVERY_COMPLETION_UNVERIFIED');
      if (existsSync(join(resolvedDir, 'runtime-supervisor-state-v3.json'))) {
        const currentSupervisor = readSupervisorState(resolvedDir, expectedRevision);
        writeSupervisorState(resolvedDir, markKnownGood(retrySuccess(currentSupervisor, 'update'), expectedRevision, now()));
      }
    }

    // Mandatory central + local readback BEFORE archiving any residual artifact.
    const postStatus = await adminRequest({ method: 'GET', path: `${PREFIX}/status` });
    const postWorker = postStatus?.workers?.find(w => w.device_id === deviceId);
    if (
      postStatus?.maintenance_protocol !== 2
      || postStatus.global?.admission !== 'OPEN'
      || !postWorker
      || postWorker.active_session !== null
      || postWorker.effective_admission !== 'OPEN'
      || postWorker.leases?.drained !== true
      || postWorker.leases.live_count !== 0
      || postWorker.leases.unresolved_publisher !== 0
    ) {
      throw Error('RECOVERY_POST_ADMISSION_UNVERIFIED');
    }
    const targetSessionId = session?.session_id ?? activeSnapshot.central.reconcile?.session_id ?? null;
    let finalSessionState = session?.state ?? activeSnapshot.central.reconcile?.state ?? null;
    if (targetSessionId) {
      const readback = await adminRequest({ method: 'GET', path: `${PREFIX}/sessions/${targetSessionId}` });
      if (!TERMINAL_STATES.has(readback.state)) throw Error('RECOVERY_SESSION_NOT_TERMINAL');
      finalSessionState = readback.state;
    }

    const postPins = inspectPins(resolvedDir);
    if (!postPins.valid || postPins.auto_pin.commit !== expectedRevision || postPins.windows_pin.commit !== expectedRevision) {
      throw Error('RECOVERY_POST_PINS_UNVERIFIED');
    }
    const postRuntimeStatus = await (readRuntimeStatus ?? (() => {
      const tunnel = findTunnel(config, env, PROJECT_ROOT);
      return JSON.parse(run(tunnel, ['runtimes', 'status', alias, '--json'], { capture: true, timeout: 15000, env: runtimeEnvironment(config, env) }));
    }))();
    const postRuntime = inspectRuntimeTarget({
      runtimeStatus: postRuntimeStatus,
      config,
      alias,
      nodePath,
      candidateRevisions: [expectedRevision],
      home,
      platform,
      verifyReleaseRoot,
    });
    if (!postRuntime.healthy || postRuntime.verified_revision !== expectedRevision) {
      throw Error('RECOVERY_POST_RUNTIME_UNVERIFIED');
    }
    if (countUpdaters() !== 0) throw Error('RECOVERY_UPDATER_ACTIVE');
    if (activeSnapshot.local.lock.present) {
      const relock = inspectSupervisorLock(resolvedDir, probeProcessStart);
      if (
        !relock.present
        || !relock.valid
        || relock.owner.id !== activeSnapshot.local.lock.owner.id
        || relock.prior_process_stopped !== true
      ) {
        throw Error('RECOVERY_LOCK_CHANGED');
      }
    }

    // Archive residual artifacts strictly after all central & local readbacks succeed.
    const recoveryId = randomUUID();
    const archiveDir = join(resolvedDir, `owner-recovery-${recoveryId}`);
    const archived = [];
    try {
      mkdirSync(archiveDir, { recursive: false, mode: 0o700 });
      for (const name of activeSnapshot.plan.artifacts_to_archive) {
        const src = join(resolvedDir, name);
        if (!existsSync(src)) continue;
        renameSync(src, join(archiveDir, name));
        archived.push(name);
      }
      const receipt = {
        schema: 1,
        recovery_id: recoveryId,
        recovered_at_ms: now(),
        plan: planKind,
        plan_digest: planDigest,
        device_id: deviceId,
        expected_revision: expectedRevision,
        central_session_id: targetSessionId,
        central_session_state: finalSessionState,
        admission: 'OPEN',
        reason: reason.trim(),
        actions_executed: actionsExecuted,
        archived_artifacts: archived,
        ...(authorizationMeta && typeof authorizationMeta === 'object' ? authorizationMeta : {}),
      };
      writeFileSync(join(archiveDir, 'recovery-receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      assertNoRecovery(resolvedDir);
      if (existsSync(join(resolvedDir, 'automatic-runtime-update.lock'))) {
        throw Error('RECOVERY_LOCK_STILL_PRESENT');
      }
    } catch {
      archiveFailed = true;
      throw Error('RECOVERY_ARCHIVE_REVIEW_REQUIRED');
    }

    return {
      state: 'RECOVERED',
      recovery_id: recoveryId,
      plan: planKind,
      plan_digest: planDigest,
      device_id: deviceId,
      expected_revision: expectedRevision,
      central_session_id: targetSessionId,
      central_session_state: finalSessionState,
      admission: 'OPEN',
      archived_artifacts: archived,
      archive_dir: archiveDir,
      actions_executed: actionsExecuted,
      mutation_performed: true,
      ...(authorizationMeta && typeof authorizationMeta === 'object' ? authorizationMeta : {}),
    };
  } finally {
    if (disabledTask && !archiveFailed) {
      setTaskEnabled(true);
    }
  }
}

export function parseCliArgs(args) {
  let mode = null;
  let planKind = null;
  let planDigest = null;
  let reason = 'Owner verified Windows deployment recovery';
  let deviceId = null;
  let configDir = null;
  let ownerAuthority = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (['--help', '-h'].includes(arg)) return { help: true };
    if (arg === '--check') {
      if (mode && mode !== 'check') throw Error('RECOVERY_ARGUMENTS_INVALID');
      mode = 'check';
    } else if (arg === '--execute') {
      if (mode && mode !== 'execute') throw Error('RECOVERY_ARGUMENTS_INVALID');
      mode = 'execute';
    } else if (arg === '--owner-authority') {
      ownerAuthority = true;
    } else if (arg === '--plan') {
      planKind = args[++i] ?? null;
    } else if (arg === '--plan-digest') {
      planDigest = args[++i] ?? null;
    } else if (arg === '--reason') {
      reason = args[++i] ?? '';
    } else if (arg === '--device-id') {
      deviceId = args[++i] ?? null;
    } else if (arg === '--config-dir') {
      configDir = args[++i] ?? null;
    } else {
      throw Error('RECOVERY_ARGUMENTS_INVALID');
    }
  }

  if (!mode) mode = 'check';
  if (configDir !== null && !isAbsolute(configDir)) throw Error('RECOVERY_ARGUMENTS_INVALID');
  if (deviceId !== null && !ID_RE.test(deviceId)) throw Error('RECOVERY_ARGUMENTS_INVALID');
  if (mode === 'execute') {
    if (!planKind || !DIGEST_RE.test(planDigest ?? '') || !reason.trim() || reason.length > 500) {
      throw Error('RECOVERY_ARGUMENTS_INVALID');
    }
  } else if (planKind !== null || planDigest !== null || ownerAuthority) {
    throw Error('RECOVERY_ARGUMENTS_INVALID');
  }

  return { help: false, mode, planKind, planDigest, reason, deviceId, configDir, ownerAuthority };
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const parsed = parseCliArgs(args);
  if (parsed.help) {
    console.log(
      'CodePilot Windows Owner Recovery CLI\n'
      + 'Usage:\n'
      + '  node scripts/windows-owner-recovery.mjs --check [--device-id ID] [--config-dir ABSOLUTE_PATH]\n'
      + '  node scripts/windows-owner-recovery.mjs --execute --plan KIND --plan-digest SHA256 [--owner-authority] [--reason TEXT] [--device-id ID] [--config-dir ABSOLUTE_PATH]\n',
    );
    return;
  }

  if (parsed.mode === 'check') {
    const report = await inspectWindowsRecovery({
      configDir: parsed.configDir ?? undefined,
      deviceId: parsed.deviceId ?? undefined,
      ...deps,
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    throw Error('RECOVERY_REQUIRES_INDEPENDENT_OWNER_TERMINAL');
  }

  if (parsed.ownerAuthority) {
    if (parsed.planKind !== 'ARCHIVE_TERMINAL_ARTIFACTS') {
      throw Error('RECOVERY_OWNER_AUTHORITY_SCOPE_EXCEEDED');
    }
    const resolveAuthority = deps.resolveOwnerAuthority ?? (async opts => {
      const mod = await import(new URL('../dist/trust/owner-authority.js', import.meta.url).href);
      return mod.resolveOwnerAuthority(opts);
    });
    const authority = await resolveAuthority({
      configDir: parsed.configDir ?? undefined,
      platform,
      requireIdentityFile: false,
    });
    const authorizationMeta = {
      authorization_mode: 'persisted_owner_authority',
      trust_revision: authority.trust_revision,
      grant_id: authority.grant_id,
    };
    const result = await executeWindowsRecovery({
      planKind: parsed.planKind,
      planDigest: parsed.planDigest,
      reason: parsed.reason,
      configDir: parsed.configDir ?? undefined,
      deviceId: parsed.deviceId ?? undefined,
      authorizationMeta,
      confirm: deps.confirm ?? (async snapshot => (
        snapshot.plan.kind === 'ARCHIVE_TERMINAL_ARTIFACTS'
        && snapshot.plan.executable === true
        && snapshot.plan.plan_digest === parsed.planDigest
      )),
      ...deps,
    });
    const recordAudit = deps.appendTrustAudit ?? (deps.resolveOwnerAuthority
      ? null
      : await import(new URL('../dist/trust/store.js', import.meta.url).href)
        .then(mod => mod.appendTrustAudit)
        .catch(() => null));
    if (typeof recordAudit === 'function') {
      try {
        recordAudit({
          event: 'windows_owner_recovery',
          domain: 'trust',
          operation: 'archive_terminal_artifacts',
          decision: 'allow',
          revision: authority.trust_revision,
          detail: {
            authorization_mode: 'persisted_owner_authority',
            grant_id: authority.grant_id,
            plan: parsed.planKind,
            plan_digest: parsed.planDigest,
            recovery_id: result.recovery_id,
          },
        });
      } catch { /* Non-fatal if trust DB audit store is unavailable in isolated runs. */ }
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTTY) {
    throw Error('RECOVERY_REQUIRES_INDEPENDENT_OWNER_TERMINAL');
  }

  const result = await executeWindowsRecovery({
    planKind: parsed.planKind,
    planDigest: parsed.planDigest,
    reason: parsed.reason,
    configDir: parsed.configDir ?? undefined,
    deviceId: parsed.deviceId ?? undefined,
    confirm: deps.confirm ?? (async snapshot => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        process.stderr.write(
          `Windows Owner Recovery\n`
          + `  Device: ${snapshot.device_id}\n`
          + `  Plan: ${snapshot.plan.kind}\n`
          + `  Expected revision: ${snapshot.plan.expected_revision}\n`
          + `  Observed runtime: ${snapshot.local.runtime.verified_revision}\n`
          + `  Archive: ${snapshot.plan.artifacts_to_archive.join(', ') || '(none)'}\n`
          + `  Digest: ${snapshot.plan.plan_digest}\n`,
        );
        const answer = (await rl.question(`Type RECOVER ${snapshot.plan.confirm_code} to execute: `)).trim();
        return answer === `RECOVER ${snapshot.plan.confirm_code}`;
      } finally {
        rl.close();
      }
    }),
    ...deps,
  });

  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const code = error instanceof Error && /^[A-Z0-9_]{1,100}$/.test(error.message)
      ? error.message
      : 'WINDOWS_OWNER_RECOVERY_FAILED';
    console.error(code);
    process.exitCode = 1;
  });
}
