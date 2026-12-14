import copy
import unittest
from projection_config_delta import COORD, PUB, REQUIRED, CANARY, MODE, state, verify_delta


def fixture(mode='OFF', material=''):
    enabled = mode != 'OFF'
    return {'services': {
        COORD: {'image': 'fixture-coordinator', 'environment': {'FIXTURE': 'unchanged', REQUIRED: 'true' if enabled else 'false', CANARY: material}, 'volumes': ['fixture-volume']},
        PUB: {'image': 'fixture-publisher', 'environment': {MODE: 'enabled' if enabled else 'off'}, 'secrets': ['fixture-secret'], 'mem_limit': '512m'},
        'other': {'image': 'fixture-other'}}, 'networks': {'default': {}}, 'secrets': {'fixture-secret': {'file': '/fixture/path'}}}


class ConfigDeltaTest(unittest.TestCase):
    def test_off_to_canary(self):
        self.assertEqual(verify_delta(fixture(), fixture('CANARY', 'bbc_test'), 'CANARY', 'bbc_test')['config_delta'], 'PASS')
    def test_canary_to_on(self):
        self.assertEqual(verify_delta(fixture('CANARY', 'bbc_test'), fixture('ON'), 'ON')['to'], 'ON')
    def test_cancel_canary_only(self):
        self.assertEqual(verify_delta(fixture("CANARY", "bbc_test"), fixture(), "OFF")["to"], "OFF")
        with self.assertRaisesRegex(ValueError, "TRANSITION_NOT_ALLOWED"):
            verify_delta(fixture("ON"), fixture(), "OFF")
        with self.assertRaisesRegex(ValueError, "TRANSITION_NOT_ALLOWED"):
            verify_delta(fixture("CANARY", "bbc_test"), fixture("CANARY", "bbc_other"), "CANARY", "bbc_other")
    def test_direct_on_denied(self):
        with self.assertRaisesRegex(ValueError, 'TRANSITION_NOT_ALLOWED'):
            verify_delta(fixture(), fixture('ON'), 'ON')
    def test_mismatch_denied(self):
        x = fixture('CANARY', 'bbc_test'); x['services'][PUB]['environment'][MODE] = 'off'
        with self.assertRaisesRegex(ValueError, 'PROJECTION_PROTOCOL_MISMATCH'): state(x)
    def test_invalid_id_denied(self):
        with self.assertRaisesRegex(ValueError, 'CANARY_ID_INVALID'): state(fixture('CANARY', 'a/b'))
    def test_wrong_target_denied(self):
        with self.assertRaisesRegex(ValueError, 'TARGET_MODE_MISMATCH'):
            verify_delta(fixture(), fixture('CANARY', 'bbc_other'), 'CANARY', 'bbc_test')
    def test_off_with_id_denied(self):
        with self.assertRaisesRegex(ValueError, 'PROJECTION_PROTOCOL_MISMATCH'): state(fixture('OFF', 'bbc_test'))
    def test_other_changes_denied(self):
        for key, val in [('image', 'other'), ('mem_limit', '1g'), ('secrets', []), ('privileged', True)]:
            with self.subTest(key=key):
                x = fixture('CANARY', 'bbc_test'); x['services'][PUB][key] = val
                with self.assertRaisesRegex(ValueError, 'UNEXPECTED_CONFIG_DELTA'):
                    verify_delta(fixture(), x, 'CANARY', 'bbc_test')
    def test_other_service_denied(self):
        x = fixture('CANARY', 'bbc_test'); x['services']['other']['image'] = 'changed'
        with self.assertRaisesRegex(ValueError, 'UNEXPECTED_CONFIG_DELTA'):
            verify_delta(fixture(), x, 'CANARY', 'bbc_test')
    def test_rollback_review(self):
        self.assertEqual(verify_delta(fixture('CANARY', 'bbc_test'), fixture(), 'OFF', rollback=True)['to'], 'OFF')
    def test_wrong_scope_denied(self):
        x = fixture('CANARY', 'bbc_test'); x['services'][PUB]['environment'][REQUIRED] = 'true'
        with self.assertRaisesRegex(ValueError, 'FLAG_SCOPE_INVALID'): state(x)
    def test_no_mutation_no_authorization(self):
        a, b = fixture(), fixture('CANARY', 'bbc_test'); aa, bb = copy.deepcopy(a), copy.deepcopy(b)
        self.assertFalse(verify_delta(a, b, 'CANARY', 'bbc_test')['production_authorized'])
        self.assertEqual((a,b),(aa,bb))

if __name__ == '__main__': unittest.main()
