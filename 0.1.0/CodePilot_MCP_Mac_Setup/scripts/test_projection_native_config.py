import os
import pathlib
import tempfile
import unittest
from projection_native_config import render_canary, read_regular, write_private_backup, restore_bytes, sha256, require_recovery_scope
from projection_config_delta import REQUIRED, CANARY, MODE


class NativeConfigTest(unittest.TestCase):
    def test_default_off_flags_append_preserve_other_bytes(self):
        raw = b"OTHER=keep\n# comment\n"
        result = render_canary(raw, "bbc_fixture")
        self.assertTrue(result.startswith(raw))
        self.assertIn((REQUIRED + "=true\n").encode(), result)
        self.assertIn((CANARY + "=bbc_fixture\n").encode(), result)
        self.assertIn((MODE + "=enabled\n").encode(), result)

    def test_existing_canonical_flags(self):
        raw = (REQUIRED + "=false\nOTHER=keep\n" + CANARY + "=\n" + MODE + "=off\n").encode()
        self.assertEqual(render_canary(raw, "bbc_fixture"), (REQUIRED + "=true\nOTHER=keep\n" + CANARY + "=bbc_fixture\n" + MODE + "=enabled\n").encode())

    def test_duplicate_flags_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "DUPLICATE_FLAG"):
            render_canary((REQUIRED + "=false\n" + REQUIRED + "=false\n").encode(), "bbc_fixture")

    def test_noncanonical_flag_rejected(self):
        for text in (REQUIRED + "=true", "export " + REQUIRED + "=false", REQUIRED + '="false"'):
            with self.subTest(text=text), self.assertRaisesRegex(RuntimeError, "NONCANONICAL_OR_NON_OFF_FLAG"):
                render_canary(text.encode(), "bbc_fixture")

    def test_invalid_material_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "CANARY_ID_INVALID"):
            render_canary(b"", "bad/path")

    def test_exact_backup_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            path = root / "fixture.env"
            raw = b"OTHER=keep\n"
            write_private_backup(path, raw)
            self.assertEqual(restore_bytes(path, sha256(raw)), raw)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                write_private_backup(path, b"changed")
            self.assertEqual(read_regular(path), raw)
            with self.assertRaisesRegex(RuntimeError, "CONFIG_BACKUP_HASH_MISMATCH"):
                restore_bytes(path, sha256(b"changed"))

    def test_symlink_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp)
            (path / "real").write_bytes(b"fixture")
            (path / "link").symlink_to(path / "real")
            with self.assertRaises(OSError): read_regular(path / "link")

    def test_foreign_recovery_session_rejected(self):
        old = {"session_id": "s", "generation": "old", "deployment_id": "d"}
        current = {**old, "generation": "new", "state_version": 3, "state": "ROLLING_BACK", "owner_type": "ADMIN", "scope_type": "GLOBAL", "scope_id": "GLOBAL"}
        journal = {"activation": {"kind": "PROJECTION_CONFIG_CUTOVER"}, "session": old}
        status = {"global": {"admission": "BLOCKED", "active_session": dict(current)}, "central_leases": {"drained": True, "live_count": 0, "unresolved_publisher": 0}}
        require_recovery_scope(current, journal, status)
        status["global"]["active_session"]["deployment_id"] = "foreign"
        with self.assertRaisesRegex(RuntimeError, "RECOVERY_SESSION_MISMATCH"):
            require_recovery_scope(current, journal, status)

    def test_recovery_requires_drained_and_rollback_state(self):
        s = {"session_id": "s", "generation": "g", "deployment_id": "d", "state_version": 1, "state": "ROLLING_BACK", "owner_type": "ADMIN", "scope_type": "GLOBAL", "scope_id": "GLOBAL"}
        journal = {"activation": {"kind": "PROJECTION_CONFIG_CUTOVER"}, "session": s}
        status = {"global": {"admission": "BLOCKED", "active_session": s}, "central_leases": {"drained": False, "live_count": 1, "unresolved_publisher": 0}}
        with self.assertRaisesRegex(RuntimeError, "RECOVERY_NOT_DRAINED"):
            require_recovery_scope(s, journal, status)
        s["state"] = "DEPLOYING"
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_SESSION_REQUIRED"):
            require_recovery_scope(s, journal, status)

if __name__ == "__main__": unittest.main()
