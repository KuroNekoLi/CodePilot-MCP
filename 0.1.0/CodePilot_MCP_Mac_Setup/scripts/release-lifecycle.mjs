import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

// Only old version-specific, one-shot cutover jobs. Never match a tunnel service.
const releaseLabel = /^com\.codepilot\.(?:release|gateway\.cutover)\.[a-f0-9]{7,40}$/;
export function legacyReleaseLabels(domainOutput) {
  return [...new Set(domainOutput.split(/\r?\n/).map(line => line.trim().split(/\s+/).at(-1)).filter(label => releaseLabel.test(label || '')))].sort();
}

export function withReleaseLock(configDir, callback) {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const lock = join(configDir, 'release-cutover.lock');
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('RELEASE_CUTOVER_LOCKED: another cutover or interrupted deployment requires review.');
    throw error;
  }
  try { return callback(); } finally { rmdirSync(lock); }
}

// Receipt is independent of the running Gateway. Never persist command output,
// credentials or exception messages; recovery must not infer lease safety from it.
const receiptName = 'release-cutover-receipt.json';
function writeReleaseReceipt(configDir, receipt) {
  const destination = join(configDir, receiptName);
  const temporary = join(configDir, '.' + receiptName + '-' + randomUUID());
  try {
    writeFileSync(temporary, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, destination);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function readReleaseReceipt(configDir) {
  const lockPresent = existsSync(join(configDir, 'release-cutover.lock'));
  const path = join(configDir, receiptName);
  if (!existsSync(path)) return { receipt: null, lock_present: lockPresent, recovery_review_required: lockPresent };
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  if (receipt.schema_version !== 1 || !['RUNNING','LAUNCHER_VERIFIED','FAILED_REVIEW_REQUIRED'].includes(receipt.state))
    throw new Error('RELEASE_RECEIPT_INVALID');
  return { receipt, lock_present: lockPresent,
    recovery_review_required: lockPresent || receipt.state !== 'LAUNCHER_VERIFIED' };
}

// Must be invoked inside the existing release lock, from the independent owner
// process. A receipt never authorizes automatic rollback, unlock or drain exit.
export function withReleaseReceipt(configDir, sha, generation, callback) {
  const receipt = {
    schema_version: 1, attempt_id: randomUUID(), target_sha: sha,
    local_drain_generation: generation, owner_pid: process.pid,
    started_at: new Date().toISOString(), state: 'RUNNING'
  };
  writeReleaseReceipt(configDir, receipt);
  let result;
  try { result = callback(); }
  catch (error) {
    try { writeReleaseReceipt(configDir, { ...receipt, state: 'FAILED_REVIEW_REQUIRED', finished_at: new Date().toISOString() }); }
    catch { /* Preserve the original failure; a RUNNING receipt also requires review. */ }
    throw error;
  }
  writeReleaseReceipt(configDir, { ...receipt, state: 'LAUNCHER_VERIFIED', finished_at: new Date().toISOString() });
  return result;
}

// A one-shot owner Terminal handoff, never an automatically restarted service.
// The update itself rechecks immutable checkout, central drain and reservation.
export function createOwnerHandoff(configDir, { root, sha, generation, nodePath }) {
  if (!/^[a-f0-9]{40}$/.test(sha) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(generation) ||
      ![root,nodePath].every(value => typeof value === 'string' && value.startsWith('/') && !/[\r\n\0]/.test(value)))
    throw Error('RELEASE_HANDOFF_ARGUMENTS_INVALID');
  if (existsSync(join(configDir,'release-cutover.lock'))) throw Error('RELEASE_CUTOVER_LOCKED');
  const directory = join(configDir, 'release-handoffs');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const path = join(directory, sha.slice(0,12)+'-'+randomUUID()+'.command');
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  const command = [nodePath,join(root,'scripts','codepilot.mjs'),'update','--bbc-drain-generation',generation].map(quote).join(' ');
  const body = [
    '#!/bin/bash','set -eu',
    'if [ ! -t 0 ] || [ ! -t 1 ]; then echo "Independent owner Terminal required"; exit 1; fi',
    'printf "%s\\n" '+quote('Target release: '+sha),
    'printf "%s\\n" '+quote('Confirm central and local BBC maintenance are held. Type UPDATE to continue.'),
    'IFS= read -r confirmation',
    '[ "$confirmation" = UPDATE ] || { echo "Cancelled"; exit 1; }',
    // Consume the request before invoking the existing guarded launcher.
    '/bin/rm -- '+quote(path),
    'cd '+quote(root),
    'exec '+command,''
  ].join('\n');
  writeFileSync(path,body,{flag:'wx',mode:0o700});
  return {handoff_path:path,target_sha:sha,local_drain_generation:generation,owner_confirmation_required:true};
}

export function releaseTargetMatches(status, tunnelId, alias, target) {
  return status?.process_running === true && status.healthy === true && status.ready === true &&
    status.tunnel_id === tunnelId && status.alias === alias &&
    status.process?.target_kind === 'command' && status.process.target_value === target;
}

export function assertImmutableRelease(root, git) {
  const sha = git(['rev-parse', 'HEAD']).trim();
  if (!/^[a-f0-9]{40}$/.test(sha) ||
      !root.split(/[\\/]/).some(part => /^[a-f0-9]{7,40}$/.test(part) && sha.startsWith(part)) ||
      git(['status', '--porcelain', '--untracked-files=no']).trim())
    throw new Error('RELEASE_REQUIRES_CLEAN_SHA_DIRECTORY: use a separate immutable release checkout named for its commit.');
  return sha;
}

function native(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore','pipe','pipe'] });
  if (result.error || result.status !== 0) throw new Error('RELEASE_JOB_COMMAND_FAILED: ' + command + ' ' + args[0]);
  return result.stdout;
}

// Invoked only after the BBC deployment reservation and under the per-user lock.
// Run from an independent owner process, never from a legacy cutover LaunchAgent.
export function cleanupLegacyReleaseJobs({ home, uid, execute = native }) {
  const domain = 'gui/' + uid;
  const list = () => legacyReleaseLabels(execute('/bin/launchctl', ['print', domain]));
  const agents = join(home, 'Library', 'LaunchAgents');
  const quarantine = join(home, 'Library', 'Application Support', 'CodePilotMCP', 'retired-release-jobs');
  const files = new Map();
  if (existsSync(agents)) {
    for (const name of readdirSync(agents)) {
      const label = name.endsWith('.plist') ? name.slice(0,-6) : '';
      if (!releaseLabel.test(label)) continue;
      const path = join(agents, name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() ||
          execute('/usr/bin/plutil', ['-extract','Label','raw','-o','-',path]).trim() !== label)
        throw new Error('RELEASE_JOB_PLIST_MISMATCH: ' + label);
      files.set(label, path);
    }
  }
  const loaded = list();
  const labels = [...new Set([...loaded, ...files.keys()])].sort();
  if (files.size) mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  for (const label of labels) {
    execute('/bin/launchctl', ['disable', domain + '/' + label]);
    if (loaded.includes(label)) {
      try { execute('/bin/launchctl', ['bootout', domain + '/' + label]); }
      catch (error) { if (list().includes(label)) throw error; }
    }
    if (files.has(label)) renameSync(files.get(label), join(quarantine, label + '-' + randomUUID() + '.plist'));
  }
  if (list().length) throw new Error('RELEASE_JOBS_STILL_LOADED');
  return labels;
}

export function assertCoordinatorDrain(snapshot, admin, expectedGeneration) {
  const generation = snapshot?.coordinator_maintenance?.generation;
  const running = snapshot?.summary?.status_counts?.RUNNING;
  const validWorker = snapshot?.authority === 'vps-coordinator' &&
    snapshot.coordinator_maintenance?.enabled === true &&
    typeof generation === 'string' && generation.length > 0 &&
    snapshot.worker_pool?.active_count === 0 &&
    Number.isSafeInteger(running) && running >= 0;
  // Admin API evaluates expiry against Coordinator server time and includes
  // publication and discovery leases. Never infer expiry from the Mac clock.
  const validDrain = admin === undefined
    ? running === 0 && expectedGeneration === undefined
    : typeof expectedGeneration === 'string' && generation === expectedGeneration &&
      admin?.enabled === true && admin.generation === expectedGeneration &&
      admin.drained === true && admin.running_count === 0 &&
      admin.running_job_count === 0 && admin.publishing_count === 0 &&
      admin.discovery_sweep_count === 0 &&
      Number.isSafeInteger(admin.expired_job_count) && admin.expired_job_count >= running;
  if (!validWorker || !validDrain)
    throw new Error('BBC_COORDINATOR_RELEASE_NOT_DRAINED: enter central maintenance and resolve active leases before cutover.');
}
