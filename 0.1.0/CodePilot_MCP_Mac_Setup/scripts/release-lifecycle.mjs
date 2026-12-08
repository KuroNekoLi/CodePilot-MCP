import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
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
