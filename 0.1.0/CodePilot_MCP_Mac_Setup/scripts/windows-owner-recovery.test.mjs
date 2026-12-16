import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpCommand } from './codepilot.mjs';
import { journalWriter } from './maintenance-supervisor.mjs';
import { assertNoRecovery, releaseRoot } from './runtime-auto-update.mjs';
import { freshState, writeSupervisorState, readSupervisorState } from './runtime-supervisor-state.mjs';
import { executeWindowsRecovery, inspectWindowsRecovery, main as recoveryMain, defaultVerifyReleaseRoot } from './windows-owner-recovery.mjs';
import { ADMIN, beginMaintenance, effectiveSession, maintenanceStatus, transitionMaintenance } from '../dist/coordinator/maintenance.js';
import { maintenanceRoute } from '../dist/coordinator/maintenance-api.js';
import { claimNextJob, createJobs, issueWorker, openCoordinatorDatabase, registerWorkflow } from '../dist/coordinator/store.js';

const PREV = '1'.repeat(40);
const TARGET = '2'.repeat(40);
const OTHER = '3'.repeat(40);
const DEVICE_ID = 'desktop-fixture';
const WORKER_ID = 'worker-win-fixture';
const TUNNEL_ID = 'tunnel_0123456789abcdef0123456789abcdef';
const ALIAS = 'codepilot-windows';
const FLOW = 'recovery-test-flow';
const PREFIX = '/api/v2/maintenance';
const START_TICKS = '639330045991767020';

function createFixture(t) {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'win-owner-recovery-')));

  const home = join(rootDir, 'home');
  const configDir = join(rootDir, 'appdata', 'CodePilotMCP');
  mkdirSync(home, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  for (const rev of [PREV, TARGET]) {
    const rel = releaseRoot(rev, home, 'win32');
    mkdirSync(join(rel, 'scripts'), { recursive: true });
    mkdirSync(join(rel, 'dist'), { recursive: true });
    writeFileSync(join(rel, 'scripts', 'codepilot.mjs'), '// fixture\n');
    writeFileSync(join(rel, 'dist', 'index.js'), '// fixture\n');
  }

  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    version: 1,
    tunnelId: TUNNEL_ID,
    alias: ALIAS,
    profile: ALIAS,
  }, null, 2));

  const setPins = (autoRev, winRev = autoRev) => {
    writeFileSync(join(configDir, 'runtime-auto-pin.json'), JSON.stringify({
      schema: 1,
      commit: autoRev,
      release: autoRev.slice(0, 7),
    }, null, 2));
    writeFileSync(join(configDir, 'approved-windows-release.json'), JSON.stringify({
      commit: winRev,
      release: winRev.slice(0, 7),
    }, null, 2));
  };
  setPins(PREV);

  const writeLock = (phase = 'MUTATING', pid = 8732, start = START_TICKS) => {
    const lock = join(configDir, 'automatic-runtime-update.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      schema: 1,
      id: '8eb30516-cee6-4ea8-8088-f9a9ab2b9fef',
      pid,
      start,
      phase,
    }));
    return lock;
  };

  let currentNow = Date.now();
  const dbPath = join(rootDir, 'coordinator.sqlite');
  const db = openCoordinatorDatabase(dbPath);
  t.after(() => {
    if (db.open) db.close();
    rmSync(rootDir, { recursive: true, force: true });
  });
  registerWorkflow(db, { workflow_id: FLOW, version: '1', stages: [{ id: 'DISCOVERY' }] }, currentNow);
  issueWorker(db, {
    worker_id: WORKER_ID,
    device_id: DEVICE_ID,
    runtime_id: 'runtime-1',
    session_id: 'session-1',
    instance_id: 'inst-1',
    platform: 'win32',
    capabilities: [`workflow.${FLOW}`],
  }, currentNow);

  const postKeys = [];
  const request = async req => {
    if (req.method === 'POST') postKeys.push(req);
    return maintenanceRoute(db, ADMIN, req.method, req.path, req.body, req.key, currentNow).body;
  };

  let activeRevision = PREV;
  let taskState = { installed: true, enabled: true, state: 'Ready' };
  const taskTransitions = [];

  const runtimeStatus = () => {
    const rel = releaseRoot(activeRevision, home, 'win32');
    return {
      process_running: true,
      healthy: true,
      ready: true,
      tunnel_id: TUNNEL_ID,
      alias: ALIAS,
      process: {
        target_kind: 'command',
        target_value: mcpCommand(process.execPath, join(rel, 'scripts', 'codepilot.mjs')),
      },
    };
  };

  const readWorkerCentral = () => ({
    ok: true,
    device_id: DEVICE_ID,
    status: maintenanceStatus(db, { type: 'WORKER', id: WORKER_ID }, currentNow),
  });

  const baseDeps = {
    configDir,
    home,
    platform: 'win32',
    request,
    readRuntimeStatus: runtimeStatus,
    readWorkerCentral,
    probeProcessStart: () => null,
    countUpdaters: () => 0,
    readTask: () => ({ ...taskState }),
    setTaskEnabled: enabled => {
      taskTransitions.push(enabled);
      taskState = { ...taskState, enabled, state: enabled ? 'Ready' : 'Disabled' };
    },
    verifyReleaseRoot: (root, sha) => {
      if (!existsSync(join(root, 'dist', 'index.js'))) throw Error('RECOVERY_RELEASE_BUILD_MISSING');
      if (realpathSync(root) !== realpathSync(releaseRoot(sha, home, 'win32'))) throw Error('RECOVERY_IMMUTABLE_ROOT_REQUIRED');
    },
    now: () => currentNow,
  };

  const makeDeploySession = ({ deploymentId = 'deploy-1', state = 'DEPLOYING' } = {}) => {
    const s0 = beginMaintenance(db, ADMIN, {
      scope: { type: 'WORKER', id: DEVICE_ID },
      operation_kind: 'DEPLOY',
      reason_code: 'NATIVE_RELEASE',
      deployment_id: deploymentId,
      target_revision: TARGET,
      previous_revision: PREV,
    }, currentNow);
    const d = transitionMaintenance(db, ADMIN, s0.session_id, {
      generation: s0.generation,
      expected_state_version: s0.state_version,
      action: 'observe-drain',
    }, currentNow);
    if (state === 'DRAINED') return d;
    const dep = transitionMaintenance(db, ADMIN, d.session_id, {
      generation: d.generation,
      expected_state_version: d.state_version,
      action: 'begin-deploy',
      evidence: {
        kind: 'NATIVE_RECEIPT',
        phase: 'INTENT',
        receipt_id: 'intent-1',
        session_id: d.session_id,
        generation: d.generation,
        deployment_id: deploymentId,
        scope_type: 'WORKER',
        scope_id: DEVICE_ID,
        target_revision: TARGET,
        observed_revision: PREV,
        observed_at_ms: currentNow,
        lock_held: true,
      },
    }, currentNow);
    if (state === 'DEPLOYING') return dep;
    if (state === 'RECOVERY_REQUIRED') {
      return transitionMaintenance(db, ADMIN, dep.session_id, {
        generation: dep.generation,
        expected_state_version: dep.state_version,
        action: 'request-recovery',
      }, currentNow);
    }
    return dep;
  };

  const writeDeployJournal = (session, journalState = session?.state ?? 'RECOVERY_REQUIRED', pendingRequest = null) => {
    const input = {
      scope: { type: 'WORKER', id: DEVICE_ID },
      operation_kind: 'DEPLOY',
      reason_code: 'NATIVE_RELEASE',
      deployment_id: session?.deployment_id ?? 'deploy-1',
      target_revision: TARGET,
      previous_revision: PREV,
    };
    writeFileSync(join(configDir, 'maintenance-deployment-v2.json'), JSON.stringify({
      schema_version: 2,
      state: journalState,
      input,
      session,
      updated_at_ms: currentNow,
      pending_request: pendingRequest,
    }, null, 2));
    return input;
  };

  return {
    rootDir,
    home,
    configDir,
    db,
    postKeys,
    taskTransitions,
    baseDeps,
    setNow: v => { currentNow = v; },
    setActiveRevision: rev => { activeRevision = rev; },
    setPins,
    writeLock,
    makeDeploySession,
    writeDeployJournal,
  };
}

test('interrupted deploy in RECOVERY_REQUIRED executes verified rollback, opens admission, and archives lock + journal', async t => {
  const f = createFixture(t);
  const session = f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
  f.writeDeployJournal(session, 'RECOVERY_REQUIRED');
  f.writeLock('MUTATING');
  mkdirSync(join(f.configDir, 'release-cutover.lock'));

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.mutation_performed, false);
  assert.equal(preflight.plan.kind, 'VERIFIED_ROLLBACK');
  assert.equal(preflight.plan.executable, true);
  assert.equal(preflight.plan.expected_revision, PREV);
  assert.deepEqual(preflight.plan.artifacts_to_archive, [
    'automatic-runtime-update.lock',
    'maintenance-deployment-v2.json',
    'release-cutover.lock',
  ]);
  assert.equal(f.postKeys.length, 0);
  assert.equal(effectiveSession(f.db, WORKER_ID).state, 'RECOVERY_REQUIRED');

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });

  assert.equal(result.state, 'RECOVERED');
  assert.equal(result.central_session_state, 'ROLLED_BACK');
  assert.equal(result.admission, 'OPEN');
  assert.equal(effectiveSession(f.db, WORKER_ID), undefined);
  assert.deepEqual(f.taskTransitions, [false, true]);
  assert.equal(existsSync(join(f.configDir, 'automatic-runtime-update.lock')), false);
  assert.equal(existsSync(join(f.configDir, 'maintenance-deployment-v2.json')), false);
  assert.equal(existsSync(join(f.configDir, 'release-cutover.lock')), false);

  const receipt = JSON.parse(readFileSync(join(result.archive_dir, 'recovery-receipt.json'), 'utf8'));
  assert.equal(receipt.central_session_state, 'ROLLED_BACK');
  assert.equal(receipt.admission, 'OPEN');
  assert.doesNotThrow(() => assertNoRecovery(f.configDir));
  assert.doesNotThrow(() => journalWriter(f.configDir));
});

test('interrupted deploy still in fresh DEPLOYING requests recovery, takes over, and completes rollback', async t => {
  const f = createFixture(t);
  const session = f.makeDeploySession({ deploymentId: 'deploy-fresh', state: 'DEPLOYING' });
  f.writeDeployJournal(session, 'DEPLOYING');
  f.writeLock('MUTATING');

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'VERIFIED_ROLLBACK');
  assert.equal(preflight.plan.executable, true);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });

  assert.equal(result.central_session_state, 'ROLLED_BACK');
  assert.equal(result.actions_executed[0].action, 'request-recovery');
  assert.equal(result.actions_executed[1].action, 'takeover');
  assert.equal(effectiveSession(f.db, WORKER_ID), undefined);
});

test('unstarted interrupted deploy without INTENT or receipt cancels safely and clears admission', async t => {
  const f = createFixture(t);
  const s0 = beginMaintenance(f.db, ADMIN, {
    scope: { type: 'WORKER', id: DEVICE_ID },
    operation_kind: 'DEPLOY',
    reason_code: 'NATIVE_RELEASE',
    deployment_id: 'deploy-unstarted',
    target_revision: TARGET,
    previous_revision: PREV,
  }, f.baseDeps.now());
  const stale = transitionMaintenance(f.db, ADMIN, s0.session_id, {
    generation: s0.generation,
    expected_state_version: s0.state_version,
    action: 'request-recovery',
  }, f.baseDeps.now());
  f.writeDeployJournal(stale, 'RECOVERY_REQUIRED');
  f.writeLock('MUTATING');

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'CANCEL_UNSTARTED');
  assert.equal(preflight.plan.executable, true);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });

  assert.equal(result.central_session_state, 'CANCELLED');
  assert.equal(effectiveSession(f.db, WORKER_ID), undefined);
  assert.doesNotThrow(() => assertNoRecovery(f.configDir));
});

test('completed switch with unclosed central session completes target verification and syncs lagging pins', async t => {
  const f = createFixture(t);
  const session = f.makeDeploySession({ deploymentId: 'deploy-unclosed', state: 'RECOVERY_REQUIRED' });
  f.writeDeployJournal(session, 'RECOVERY_REQUIRED');
  f.writeLock('MUTATING');
  writeSupervisorState(f.configDir, freshState(PREV));
  f.setActiveRevision(TARGET);
  // Leave pins on PREV to verify controlled pin sync with backup.
  f.setPins(PREV, PREV);

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'COMPLETE_VERIFIED_TARGET');
  assert.equal(preflight.plan.executable, true);
  assert.equal(preflight.plan.pin_sync_needed, true);
  assert.equal(preflight.plan.expected_revision, TARGET);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });

  assert.equal(result.central_session_state, 'COMPLETED');
  assert.equal(effectiveSession(f.db, WORKER_ID), undefined);
  assert.equal(JSON.parse(readFileSync(join(f.configDir, 'runtime-auto-pin.json'), 'utf8')).commit, TARGET);
  assert.equal(JSON.parse(readFileSync(join(f.configDir, 'approved-windows-release.json'), 'utf8')).commit, TARGET);
  assert.equal(readdirSync(f.configDir).filter(x => x.startsWith('approved-windows-release.json.before-')).length, 1);
  assert.equal(readSupervisorState(f.configDir, TARGET).last_known_good.revision, TARGET);
  assert.doesNotThrow(() => assertNoRecovery(f.configDir));
  assert.doesNotThrow(() => journalWriter(f.configDir));
});

test('completed switch with unclosed central session and already-aligned pins completes without redundant pin backup', async t => {
  const f = createFixture(t);
  const session = f.makeDeploySession({ deploymentId: 'deploy-aligned-pins', state: 'RECOVERY_REQUIRED' });
  f.writeDeployJournal(session, 'RECOVERY_REQUIRED');
  f.writeLock('MUTATING');
  f.setActiveRevision(TARGET);
  f.setPins(TARGET, TARGET);

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'COMPLETE_VERIFIED_TARGET');
  assert.equal(preflight.plan.pin_sync_needed, false);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });
  assert.equal(result.central_session_state, 'COMPLETED');
  assert.equal(readdirSync(f.configDir).filter(x => x.startsWith('approved-windows-release.json.before-')).length, 0);
  assert.doesNotThrow(() => assertNoRecovery(f.configDir));
});

test('already rolled-back central session with residual MUTATING lock and ROLLED_BACK journal archives cleanly without central writes', async t => {
  const f = createFixture(t);
  const taken = f.makeDeploySession({ deploymentId: 'deploy-already-rb', state: 'RECOVERY_REQUIRED' });
  // Transition central session all the way to ROLLED_BACK via maintenanceRoute.
  const took = await f.baseDeps.request({
    method: 'POST',
    path: `${PREFIX}/sessions/${taken.session_id}/takeover`,
    key: 'take-rb',
    body: {
      generation: taken.generation,
      expected_state_version: taken.state_version,
      reason: 'Already rolled back',
      evidence: {
        kind: 'RECOVERY_PROOF',
        session_id: taken.session_id,
        generation: taken.generation,
        receipt_id: 'proof-rb',
        observed_at_ms: f.baseDeps.now(),
        lock_held: true,
        prior_process_stopped: true,
        disposition: 'ROLLBACK',
        observed_revision: PREV,
        compatible_previous: true,
        backup_verified: true,
      },
    },
  });
  const rolling = transitionMaintenance(f.db, ADMIN, took.session_id, {
    generation: took.generation,
    expected_state_version: took.state_version,
    action: 'begin-rollback',
    evidence: {
      kind: 'RECOVERY_PROOF',
      session_id: took.session_id,
      generation: took.generation,
      receipt_id: 'proof-rb-2',
      observed_at_ms: f.baseDeps.now(),
      lock_held: true,
      prior_process_stopped: true,
      disposition: 'ROLLBACK',
      observed_revision: PREV,
      compatible_previous: true,
      backup_verified: true,
    },
  }, f.baseDeps.now());
  const verifying = transitionMaintenance(f.db, ADMIN, rolling.session_id, {
    generation: rolling.generation,
    expected_state_version: rolling.state_version,
    action: 'verify-deploy',
    evidence: {
      kind: 'NATIVE_RECEIPT',
      phase: 'ROLLBACK_VERIFIED',
      receipt_id: 'rb-verified',
      session_id: rolling.session_id,
      generation: rolling.generation,
      deployment_id: rolling.deployment_id,
      scope_type: 'WORKER',
      scope_id: DEVICE_ID,
      target_revision: TARGET,
      observed_revision: PREV,
      observed_at_ms: f.baseDeps.now(),
      lock_held: true,
      health_ready: true,
      protocol: 2,
      round_trip: true,
    },
  }, f.baseDeps.now());
  const closed = transitionMaintenance(f.db, ADMIN, verifying.session_id, {
    generation: verifying.generation,
    expected_state_version: verifying.state_version,
    action: 'complete',
  }, f.baseDeps.now());
  assert.equal(closed.state, 'ROLLED_BACK');

  f.writeDeployJournal(closed, 'ROLLED_BACK');
  f.writeLock('MUTATING');
  f.postKeys.length = 0;

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'ARCHIVE_TERMINAL_ARTIFACTS');
  assert.equal(preflight.plan.executable, true);
  assert.equal(preflight.plan.expected_revision, PREV);
  assert.deepEqual(preflight.plan.artifacts_to_archive, [
    'automatic-runtime-update.lock',
    'maintenance-deployment-v2.json',
  ]);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });

  assert.equal(result.state, 'RECOVERED');
  assert.equal(result.central_session_state, 'ROLLED_BACK');
  assert.equal(f.postKeys.length, 0);
  assert.doesNotThrow(() => assertNoRecovery(f.configDir));
  assert.doesNotThrow(() => journalWriter(f.configDir));

  const afterClean = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(afterClean.plan.kind, 'NO_RECOVERY_NEEDED');
  assert.equal(afterClean.plan.executable, false);
});

test('lost begin response with NOT_FOUND reconciles and archives unresolved journal when runtime and pins stay on previous', async t => {
  const f = createFixture(t);
  f.writeDeployJournal(null, 'BEGIN_REQUESTED', { action: 'begin', key: 'lost-begin-key' });
  f.writeLock('MUTATING');

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.central.reconcile.state, 'UNRESOLVED');
  assert.equal(preflight.central.reconcile.operation, 'NOT_FOUND');
  assert.equal(preflight.plan.kind, 'ARCHIVE_TERMINAL_ARTIFACTS');
  assert.equal(preflight.plan.expected_revision, PREV);

  const result = await executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => true,
  });
  assert.equal(result.state, 'RECOVERED');
  assert.doesNotThrow(() => journalWriter(f.configDir));
});

test('version mismatch, live lock owner, global maintenance, active lease, and corrupt artifacts fail closed', async t => {
  // 1. Runtime running unrelated third revision
  {
    const f = createFixture(t);
    f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
    f.writeLock('MUTATING');
    f.setActiveRevision(OTHER);
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.equal(p.plan.executable, false);
    assert.ok(p.plan.blockers.includes('RECOVERY_RUNTIME_REVISION_UNRECOGNIZED'));
  }

  // 2. Central COMPLETED while runtime is still on previous revision
  {
    const f = createFixture(t);
    const s = f.makeDeploySession({ deploymentId: 'deploy-done-mismatch', state: 'DEPLOYING' });
    const v = transitionMaintenance(f.db, ADMIN, s.session_id, {
      generation: s.generation,
      expected_state_version: s.state_version,
      action: 'verify-deploy',
      evidence: {
        kind: 'NATIVE_RECEIPT',
        phase: 'VERIFIED',
        receipt_id: 'v-1',
        session_id: s.session_id,
        generation: s.generation,
        deployment_id: s.deployment_id,
        scope_type: 'WORKER',
        scope_id: DEVICE_ID,
        target_revision: TARGET,
        observed_revision: TARGET,
        observed_at_ms: f.baseDeps.now(),
        lock_held: true,
        health_ready: true,
        protocol: 2,
        round_trip: true,
      },
    }, f.baseDeps.now());
    const done = transitionMaintenance(f.db, ADMIN, v.session_id, {
      generation: v.generation,
      expected_state_version: v.state_version,
      action: 'complete',
    }, f.baseDeps.now());
    f.writeDeployJournal(done, 'COMPLETED');
    f.writeLock('MUTATING');
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('REVISION_MISMATCH'));
  }

  // 2b. Central ROLLED_BACK while runtime is on target revision
  {
    const f = createFixture(t);
    const s = f.makeDeploySession({ deploymentId: 'deploy-rb-mismatch', state: 'RECOVERY_REQUIRED' });
    const took = await f.baseDeps.request({
      method: 'POST',
      path: `${PREFIX}/sessions/${s.session_id}/takeover`,
      key: 'take-rb-mismatch',
      body: {
        generation: s.generation,
        expected_state_version: s.state_version,
        reason: 'Rollback mismatch fixture',
        evidence: {
          kind: 'RECOVERY_PROOF',
          session_id: s.session_id,
          generation: s.generation,
          receipt_id: 'proof-rb-m',
          observed_at_ms: f.baseDeps.now(),
          lock_held: true,
          prior_process_stopped: true,
          disposition: 'ROLLBACK',
          observed_revision: PREV,
          compatible_previous: true,
          backup_verified: true,
        },
      },
    });
    const rb = transitionMaintenance(f.db, ADMIN, took.session_id, {
      generation: took.generation,
      expected_state_version: took.state_version,
      action: 'begin-rollback',
      evidence: {
        kind: 'RECOVERY_PROOF',
        session_id: took.session_id,
        generation: took.generation,
        receipt_id: 'proof-rb-m2',
        observed_at_ms: f.baseDeps.now(),
        lock_held: true,
        prior_process_stopped: true,
        disposition: 'ROLLBACK',
        observed_revision: PREV,
        compatible_previous: true,
        backup_verified: true,
      },
    }, f.baseDeps.now());
    const ver = transitionMaintenance(f.db, ADMIN, rb.session_id, {
      generation: rb.generation,
      expected_state_version: rb.state_version,
      action: 'verify-deploy',
      evidence: {
        kind: 'NATIVE_RECEIPT',
        phase: 'ROLLBACK_VERIFIED',
        receipt_id: 'rb-m-ver',
        session_id: rb.session_id,
        generation: rb.generation,
        deployment_id: rb.deployment_id,
        scope_type: 'WORKER',
        scope_id: DEVICE_ID,
        target_revision: TARGET,
        observed_revision: PREV,
        observed_at_ms: f.baseDeps.now(),
        lock_held: true,
        health_ready: true,
        protocol: 2,
        round_trip: true,
      },
    }, f.baseDeps.now());
    const closed = transitionMaintenance(f.db, ADMIN, ver.session_id, {
      generation: ver.generation,
      expected_state_version: ver.state_version,
      action: 'complete',
    }, f.baseDeps.now());
    f.writeDeployJournal(closed, 'ROLLED_BACK');
    f.setActiveRevision(TARGET);
    f.setPins(TARGET, TARGET);
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('REVISION_MISMATCH'));
  }

  // 3. Pins disagree with previous runtime
  {
    const f = createFixture(t);
    f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
    f.setPins(TARGET, PREV);
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('PIN_REVISION_MISMATCH'));
  }

  // 4. Live lock owner PID
  {
    const f = createFixture(t);
    f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
    f.writeLock('MUTATING');
    const p = await inspectWindowsRecovery({ ...f.baseDeps, probeProcessStart: () => START_TICKS });
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('UPDATER_PROCESS_ACTIVE'));
  }

  // 5. GLOBAL maintenance active
  {
    const f = createFixture(t);
    beginMaintenance(f.db, ADMIN, { scope: { type: 'GLOBAL', id: 'GLOBAL' }, operation_kind: 'MANUAL', reason_code: 'GLOBAL_OP' }, f.baseDeps.now());
    f.writeLock('MUTATING');
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('GLOBAL_MAINTENANCE_ACTIVE'));
  }

  // 6. Active worker job lease blocks recovery
  {
    const f = createFixture(t);
    createJobs(f.db, FLOW, [{ job_key: 'live-job', title: 'Live Job' }], f.baseDeps.now());
    claimNextJob(f.db, WORKER_ID, FLOW, 30000, f.baseDeps.now());
    const s = beginMaintenance(f.db, ADMIN, {
      scope: { type: 'WORKER', id: DEVICE_ID },
      operation_kind: 'DEPLOY',
      reason_code: 'NATIVE_RELEASE',
      deployment_id: 'deploy-live-job',
      target_revision: TARGET,
      previous_revision: PREV,
    }, f.baseDeps.now());
    transitionMaintenance(f.db, ADMIN, s.session_id, {
      generation: s.generation,
      expected_state_version: s.state_version,
      action: 'request-recovery',
    }, f.baseDeps.now());
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('WORKER_NOT_DRAINED'));
  }

  // 7. Worker round-trip unavailable blocks VERIFIED_ROLLBACK
  {
    const f = createFixture(t);
    const s = f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
    f.writeDeployJournal(s, 'RECOVERY_REQUIRED');
    const p = await inspectWindowsRecovery({
      ...f.baseDeps,
      readWorkerCentral: () => ({ ok: false, error_code: 'WORKER_OFFLINE' }),
    });
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('WORKER_ROUND_TRIP_UNAVAILABLE'));
  }

  // 8. Symlinked lock or reclaim.json or windows-update.lock or unresolved cutover journal
  {
    const f = createFixture(t);
    const fakeDir = join(f.rootDir, 'fake-lock-target');
    mkdirSync(fakeDir);
    symlinkSync(fakeDir, join(f.configDir, 'automatic-runtime-update.lock'), process.platform === 'win32' ? 'junction' : 'dir');
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('RECOVERY_LOCK_INVALID'));
  }
  {
    const f = createFixture(t);
    const lock = f.writeLock('MUTATING');
    writeFileSync(join(lock, 'reclaim.json'), '1234');
    writeFileSync(join(f.configDir, 'windows-update.lock'), '');
    writeFileSync(join(f.configDir, 'cutover-worker-v2.json'), JSON.stringify({ state: 'INSTALLING' }));
    const p = await inspectWindowsRecovery(f.baseDeps);
    assert.equal(p.plan.kind, 'BLOCKED');
    assert.ok(p.plan.blockers.includes('RECOVERY_LOCK_RECLAIM_PRESENT'));
    assert.ok(p.plan.blockers.includes('LEGACY_HOST_LOCK_PRESENT'));
    assert.ok(p.plan.blockers.includes('CUTOVER_JOURNAL_UNRESOLVED'));
  }
});

test('execution refuses digest mismatch, declined confirmation, and non-TTY terminal with zero mutations', async t => {
  const f = createFixture(t);
  const s = f.makeDeploySession({ state: 'RECOVERY_REQUIRED' });
  f.writeDeployJournal(s, 'RECOVERY_REQUIRED');
  f.writeLock('MUTATING');

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.executable, true);

  await assert.rejects(executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: 'f'.repeat(64),
    confirm: () => true,
  }), /RECOVERY_PLAN_CHANGED/);

  await assert.rejects(executeWindowsRecovery({
    ...f.baseDeps,
    planKind: preflight.plan.kind,
    planDigest: preflight.plan.plan_digest,
    confirm: () => false,
  }), /RECOVERY_CANCELLED_BY_OWNER/);

  await assert.rejects(recoveryMain([
    '--execute',
    '--plan', preflight.plan.kind,
    '--plan-digest', preflight.plan.plan_digest,
    '--config-dir', f.configDir,
  ], { ...f.baseDeps, isTTY: false }), /RECOVERY_REQUIRES_INDEPENDENT_OWNER_TERMINAL/);

  assert.equal(f.postKeys.length, 0);
  assert.equal(f.taskTransitions.length, 0);
  assert.equal(effectiveSession(f.db, WORKER_ID).state, 'RECOVERY_REQUIRED');
  assert.equal(existsSync(join(f.configDir, 'automatic-runtime-update.lock')), true);
});

test('defaultVerifyReleaseRoot verifies immutable git release checkouts and rejects dirty trees', t => {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'win-recovery-git-')));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const home = join(rootDir, 'home');
  const stageRepo = join(rootDir, 'stage');
  mkdirSync(join(stageRepo, '0.1.0', 'CodePilot_MCP_Mac_Setup', 'scripts'), { recursive: true });
  writeFileSync(join(stageRepo, '0.1.0', 'CodePilot_MCP_Mac_Setup', 'scripts', 'codepilot.mjs'), '// release\n');
  const git = (cwd, args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    assert.equal(r.status, 0, r.stderr);
    return (r.stdout ?? '').trim();
  };
  git(stageRepo, ['init']);
  git(stageRepo, ['config', 'user.email', 'recovery-test@example.test']);
  git(stageRepo, ['config', 'user.name', 'Recovery Test']);
  git(stageRepo, ['add', '.']);
  git(stageRepo, ['commit', '-m', 'init']);
  const sha = git(stageRepo, ['rev-parse', 'HEAD']);
  const rel = releaseRoot(sha, home, 'win32');
  mkdirSync(join(rel, '..', '..'), { recursive: true });
  git(rootDir, ['clone', stageRepo, join(home, 'Documents', 'CodePilot-Releases', sha.slice(0, 7))]);

  assert.throws(() => defaultVerifyReleaseRoot(rel, sha, { home, platform: 'win32' }), /RECOVERY_RELEASE_BUILD_MISSING/);
  mkdirSync(join(rel, 'dist'), { recursive: true });
  writeFileSync(join(rel, 'dist', 'index.js'), '// built\n');
  assert.doesNotThrow(() => defaultVerifyReleaseRoot(rel, sha, { home, platform: 'win32' }));

  writeFileSync(join(rel, 'scripts', 'codepilot.mjs'), '// dirty\n');
  assert.throws(() => defaultVerifyReleaseRoot(rel, sha, { home, platform: 'win32' }), /RECOVERY_IMMUTABLE_ROOT_REQUIRED/);

  assert.throws(() => defaultVerifyReleaseRoot(rel, sha), /ENOENT|AUTO_UPDATE_IMMUTABLE_ROOT_REQUIRED/);
});

test('persisted owner authority executes ARCHIVE_TERMINAL_ARTIFACTS without TTY and rejects broader plans', async t => {
  const f = createFixture(t);
  f.writeLock('MUTATING');
  f.writeDeployJournal(null, 'BEGIN_REQUESTED', { action: 'begin', key: 'lost-begin-key' });

  const preflight = await inspectWindowsRecovery(f.baseDeps);
  assert.equal(preflight.plan.kind, 'ARCHIVE_TERMINAL_ARTIFACTS');
  assert.equal(preflight.plan.executable, true);

  await assert.rejects(recoveryMain([
    '--execute',
    '--plan', 'VERIFIED_ROLLBACK',
    '--plan-digest', preflight.plan.plan_digest,
    '--owner-authority',
    '--config-dir', f.configDir,
  ], {
    ...f.baseDeps,
    platform: 'win32',
    isTTY: false,
    resolveOwnerAuthority: () => { throw Error('SHOULD_NOT_BE_CALLED'); },
  }), /RECOVERY_OWNER_AUTHORITY_SCOPE_EXCEEDED/);

  await assert.rejects(recoveryMain([
    '--execute',
    '--plan', 'ARCHIVE_TERMINAL_ARTIFACTS',
    '--plan-digest', preflight.plan.plan_digest,
    '--owner-authority',
    '--config-dir', f.configDir,
  ], {
    ...f.baseDeps,
    platform: 'win32',
    isTTY: false,
    resolveOwnerAuthority: () => { throw Error('TRUST_FULL_TRUST_REQUIRED'); },
  }), /TRUST_FULL_TRUST_REQUIRED/);

  const audits = [];
  await recoveryMain([
    '--execute',
    '--plan', 'ARCHIVE_TERMINAL_ARTIFACTS',
    '--plan-digest', preflight.plan.plan_digest,
    '--owner-authority',
    '--config-dir', f.configDir,
  ], {
    ...f.baseDeps,
    platform: 'win32',
    isTTY: false,
    resolveOwnerAuthority: () => ({ trust_revision: 3, grant_id: 'grant-win-1' }),
    appendTrustAudit: entry => audits.push(entry),
  });

  assert.equal(existsSync(join(f.configDir, 'automatic-runtime-update.lock')), false);
  assert.equal(existsSync(join(f.configDir, 'maintenance-deployment-v2.json')), false);
  const archiveDirs = readdirSync(f.configDir).filter(x => x.startsWith('owner-recovery-'));
  assert.equal(archiveDirs.length, 1);
  const receipt = JSON.parse(readFileSync(join(f.configDir, archiveDirs[0], 'recovery-receipt.json'), 'utf8'));
  assert.equal(receipt.authorization_mode, 'persisted_owner_authority');
  assert.equal(receipt.trust_revision, 3);
  assert.equal(receipt.grant_id, 'grant-win-1');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'windows_owner_recovery');
  assert.equal(audits[0].detail.authorization_mode, 'persisted_owner_authority');
});

