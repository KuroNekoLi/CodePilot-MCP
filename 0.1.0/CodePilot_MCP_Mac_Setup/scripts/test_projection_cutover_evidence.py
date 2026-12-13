import copy
import unittest
from projection_config_delta import COORD, PUB, REQUIRED, CANARY, MODE
from projection_cutover_evidence import plan, verify_readback


def fixture(enabled=False):
    return {'services': {COORD: {'environment': {REQUIRED: 'true' if enabled else 'false', CANARY: 'bbc_fixture' if enabled else ''}}, PUB: {'environment': {MODE: 'enabled' if enabled else 'off'}}}}


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        self.i = plan(fixture(), fixture(True), 'CANARY', 'bbc_fixture')
        self.s = {'scope_type': 'GLOBAL', 'scope_id': 'GLOBAL', 'owner_type': 'ADMIN', 'state': 'DEPLOYING', 'session_id': 'fixture-session', 'generation': 'fixture-generation', 'deployment_id': 'fixture-deployment'}
        self.o = {**{k: self.s[k] for k in ('session_id', 'generation', 'deployment_id')}, 'lock_held': True, 'drained': True, 'live_count': 0, 'unresolved_publisher': 0,
                  'config_sha256': self.i['target_sha256'], 'mode': 'CANARY', 'material_id': 'bbc_fixture', 'coordinator_required': True, 'coordinator_canary': True, 'publisher_mode': 'enabled',
                  'coordinator_before_image': 'sha256:'+'a'*64, 'coordinator_after_image': 'sha256:'+'a'*64, 'publisher_before_image': 'sha256:'+'b'*64, 'publisher_after_image': 'sha256:'+'b'*64,
                  'coordinator_ready': True, 'publisher_ready': True, 'mounts_unchanged': True, 'unrelated_services_unchanged': True, 'publisher_identity_verified': True, 'backup_verified': True}

    def verify(self):
        return verify_readback(self.i, self.s, self.o, phase='TARGET')

    def test_target(self):
        self.assertTrue(self.verify()['configuration_verified'])
        self.assertFalse(self.verify()['production_authorized'])

    def test_same_images_not_sufficient(self):
        self.o['config_sha256'] = self.i['previous_sha256']
        with self.assertRaisesRegex(ValueError, 'CONFIG_READBACK_MISMATCH'): self.verify()

    def test_wrong_canary(self):
        self.o['material_id'] = 'bbc_other'
        with self.assertRaisesRegex(ValueError, 'RUNNING_FLAGS_MISMATCH'): self.verify()

    def test_wrong_session(self):
        self.o['generation'] = 'other'
        with self.assertRaisesRegex(ValueError, 'SESSION_BINDING_MISMATCH'): self.verify()

    def test_active_worker(self):
        self.o['live_count'] = 1
        with self.assertRaisesRegex(ValueError, 'ACTIVE_LEASE'): self.verify()

    def test_unresolved_publisher(self):
        self.o['unresolved_publisher'] = 1
        with self.assertRaisesRegex(ValueError, 'ACTIVE_LEASE'): self.verify()

    def test_lock_required(self):
        self.o['lock_held'] = False
        with self.assertRaisesRegex(ValueError, 'LOCK_AND_DRAIN_REQUIRED'): self.verify()

    def test_global_scope(self):
        self.s['scope_type'] = 'PUBLISHER'
        with self.assertRaisesRegex(ValueError, 'GLOBAL_SESSION_REQUIRED'): self.verify()

    def test_image_delta(self):
        self.o['publisher_after_image'] = 'sha256:'+'c'*64
        with self.assertRaisesRegex(ValueError, 'IMAGE_CHANGED'): self.verify()

    def test_not_ready(self):
        self.o['publisher_ready'] = False
        with self.assertRaisesRegex(ValueError, 'SERVICE_NOT_READY'): self.verify()

    def test_native_verification_missing(self):
        for key in ('mounts_unchanged', 'unrelated_services_unchanged', 'publisher_identity_verified', 'backup_verified'):
            with self.subTest(key=key):
                self.o[key] = False
                with self.assertRaisesRegex(ValueError, 'NATIVE_VERIFICATION_INCOMPLETE'): self.verify()
                self.o[key] = True

    def test_rollback_exact_prior_config(self):
        self.s['state'] = 'ROLLING_BACK'
        self.o.update(config_sha256=self.i['previous_sha256'], mode='OFF', material_id='', coordinator_required=False, coordinator_canary=False, publisher_mode='off')
        self.assertEqual(verify_readback(self.i, self.s, self.o, phase='ROLLBACK')['mode'], 'OFF')
        self.o['config_sha256'] = self.i['target_sha256']
        with self.assertRaisesRegex(ValueError, 'CONFIG_READBACK_MISMATCH'): verify_readback(self.i, self.s, self.o, phase='ROLLBACK')

    def test_wrong_phase(self):
        with self.assertRaisesRegex(ValueError, 'SESSION_PHASE_MISMATCH'): verify_readback(self.i, self.s, self.o, phase='ROLLBACK')

if __name__ == '__main__': unittest.main()
