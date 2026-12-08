import { remoteConfig, listRemote } from '../dist/coordinator/bbc-client.js';
import { assertCoordinatorDrain } from './release-lifecycle.mjs';

// Reuse the existing Worker credential from the runtime environment; never pass it in argv.
const config = remoteConfig();
if (config) {
  assertCoordinatorDrain(await listRemote(config, 1));
  console.log('BBC_COORDINATOR_RELEASE_DRAIN_OK');
} else {
  console.log('BBC_LEGACY_MODE: local reservation is the authority');
}
