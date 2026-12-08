import { remoteConfig, listRemote } from '../dist/coordinator/bbc-client.js';
import { assertCoordinatorDrain } from './release-lifecycle.mjs';
import { readReleaseAdminDrain } from './release-drain-admin.mjs';

// Reuse the existing Worker credential from the runtime environment; never pass it in argv.
const config = remoteConfig();
if (config) {
  const snapshot = await listRemote(config, 1);
  const admin = readReleaseAdminDrain();
  assertCoordinatorDrain(snapshot, admin?.snapshot, admin?.generation);
  console.log('BBC_COORDINATOR_RELEASE_DRAIN_OK');
} else {
  console.log('BBC_LEGACY_MODE: local reservation is the authority');
}
