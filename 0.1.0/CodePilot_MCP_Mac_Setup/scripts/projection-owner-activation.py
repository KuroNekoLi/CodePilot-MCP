"""Candidate owner-local activation entrypoint; no CI dispatch or permission grant.

Install only from an independently reviewed release via the existing VPS Owner
native authorization mechanism. Root execution and explicit apply are required.
This program never installs itself, modifies sudoers, provisions credentials, or
takes over a foreign/ambiguous maintenance session.
"""
import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import stat
import sys
import threading
import time
import uuid

HERE = pathlib.Path(__file__).resolve().parent
ACTIVATION_FILES = (
    "projection-owner-activation.py",
    "projection-native-host.py",
    "projection_native_config.py",
    "projection_config_delta.py",
    "projection_cutover_evidence.py",
    "publisher-first-activation.py",
    "publisher-activation-preflight.py",
    "coordinator-deployment-v2.py",
    "owner-production-activation.py",
    "muse-native-validate.py",
)
FILES_MANIFEST = "projection-owner-activation.files"
RELEASE_MANIFEST = "projection-owner-activation.release.json"


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def verify_release_bundle(root, release):
    require(isinstance(release, dict) and set(release) == {"schemaVersion", "sourceCommit", "files"},
            "PROJECTION_RELEASE_MANIFEST_INVALID")
    require(release["schemaVersion"] == 1 and isinstance(release["sourceCommit"], str) and
            re.fullmatch(r"[a-f0-9]{40}", release["sourceCommit"]), "PROJECTION_RELEASE_MANIFEST_INVALID")
    manifest_path = pathlib.Path(root) / FILES_MANIFEST
    require(manifest_path.is_file() and not manifest_path.is_symlink() and
            manifest_path.read_text(encoding="utf-8").splitlines() == list(ACTIVATION_FILES),
            "PROJECTION_RELEASE_FILE_LIST_INVALID")
    expected = []
    for name in ACTIVATION_FILES:
        path = pathlib.Path(root) / name
        try:
            st = path.lstat()
        except OSError:
            require(False, "PROJECTION_RELEASE_DEPENDENCY_MISSING")
        require(stat.S_ISREG(st.st_mode) and not path.is_symlink(), "PROJECTION_RELEASE_DEPENDENCY_INVALID")
        expected.append({"file": name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    require(release["files"] == expected, "PROJECTION_RELEASE_VERSION_MISMATCH")


LOCK = pathlib.Path("/run/lock/codepilot-coordinator-production-deploy.lock")


def trusted_release():
    require(os.geteuid() == 0, "PROJECTION_OWNER_NATIVE_REQUIRED")
    # Owner-installed release must not be writable by a non-root account.
    for path in (HERE, *HERE.parents):
        st = path.stat()
        require(st.st_uid == 0 and not st.st_mode & 0o022, "PROJECTION_RELEASE_NOT_PROTECTED")
    for name in (*ACTIVATION_FILES, FILES_MANIFEST, RELEASE_MANIFEST):
        st = (HERE / name).lstat()
        require(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022, "PROJECTION_RELEASE_NOT_PROTECTED")
    try:
        release = json.loads((HERE / RELEASE_MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        require(False, "PROJECTION_RELEASE_MANIFEST_INVALID")
    verify_release_bundle(HERE, release)


if __name__ == "__main__":
    trusted_release()
spec = importlib.util.spec_from_file_location("projection_native_host", HERE / "projection-native-host.py")
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
d = host.d


def projection_commitment(intent):
    plan = intent["plan"]
    value = {"previous_sha256": plan["previous_sha256"], "target_sha256": plan["target_sha256"],
             "material_id": plan.get("material_id") or plan["target_material"],
             "publisher_image_id": intent["publisher_image_id"]}
    if plan.get("material_id"):
        value.update(previous_mode=plan["previous_mode"], target_mode=plan["target_mode"])
    acceptance = intent.get("promotion_acceptance")
    if acceptance:
        value.update(publication_id=acceptance["publication_id"], acceptance_sha256=acceptance["acceptance_sha256"])
    return value


def activate(material_id, coordinator_revision, publisher_revision):
    host.root_lock()
    require(d.SHA.fullmatch(coordinator_revision) and d.SHA.fullmatch(publisher_revision), "PROJECTION_REVISION_INVALID")
    ref = d.inspect("{{.Config.Image}}")
    label = '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
    require(d.IMAGE.fullmatch(ref) and d.inspect(label) == coordinator_revision and d.inspect(label, host.PUB) == publisher_revision,
            "PROJECTION_REVIEWED_RELEASE_MISMATCH")
    d.main(argv=[coordinator_revision, ref, ref, ref], projection=host.NativeHost(material_id))


def cancel(material_id, coordinator_revision, publisher_revision):
    host.root_lock()
    require(d.SHA.fullmatch(coordinator_revision) and d.SHA.fullmatch(publisher_revision), "PROJECTION_REVISION_INVALID")
    ref = d.inspect("{{.Config.Image}}")
    label = '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
    require(d.IMAGE.fullmatch(ref) and d.inspect(label) == coordinator_revision and d.inspect(label, host.PUB) == publisher_revision,
            "PROJECTION_REVIEWED_RELEASE_MISMATCH")
    d.main(argv=[coordinator_revision, ref, ref, ref], projection=host.NativeHost(material_id, "OFF"))


def promote(material_id, publication_id, coordinator_revision, publisher_revision):
    host.root_lock()
    require(d.SHA.fullmatch(coordinator_revision) and d.SHA.fullmatch(publisher_revision), "PROJECTION_REVISION_INVALID")
    ref = d.inspect("{{.Config.Image}}")
    label = '{{ index .Config.Labels "org.opencontainers.image.revision" }}'
    require(d.IMAGE.fullmatch(ref) and d.inspect(label) == coordinator_revision and
            d.inspect(label, host.PUB) == publisher_revision, "PROJECTION_REVIEWED_RELEASE_MISMATCH")
    d.main(argv=[coordinator_revision, ref, ref, ref],
           projection=host.NativeHost(material_id, "ON", publication_id))


def begin_owned_recovery(journal, session):
    """Use the existing ADMIN recovery contract under the same host lock.

    Never recover a foreign or ambiguous journal; no replay of unknown writes.
    Interrupted evidence can authorize rollback only, not release.
    """
    host.root_lock()
    require(journal.get("pending_request") is None, "PROJECTION_AMBIGUOUS_REQUEST_REQUIRES_NATIVE_REVIEW")
    original = journal.get("session") or {}
    require(all(session.get(k) and session[k] == original.get(k) for k in ("session_id", "deployment_id")), "RECOVERY_SESSION_MISMATCH")
    status = d.api("GET", "/status")
    active = status["global"]["active_session"]
    require(status["global"]["admission"] == "BLOCKED" and active and all(active.get(k) == session.get(k) for k in ("session_id", "generation", "deployment_id", "state_version", "state")), "PROJECTION_SESSION_LOST")
    leases = status["central_leases"]
    require(leases["drained"] is True and leases["live_count"] == 0 and leases["unresolved_publisher"] == 0, "PROJECTION_RECOVERY_NOT_DRAINED")
    intent = journal["activation"]
    require(session.get("reason_code") == "PROJECTION_CONFIG_CUTOVER" and session.get("target_revision") == session.get("previous_revision") == intent["baseline"]["coordinator_image_id"], "PROJECTION_ROLLBACK_BINDING_MISMATCH")
    commitment = projection_commitment(intent)
    require(json.loads(session.get("reason") or "null") == commitment, "PROJECTION_ROLLBACK_BINDING_MISMATCH")
    require(session.get("state") in ("DEPLOYING", "VERIFYING", "RECOVERY_REQUIRED"), "PROJECTION_RECOVERY_STATE_UNSUPPORTED")
    require(session.get("owner_type") == "ADMIN" and session.get("scope_type") == "GLOBAL" and session.get("scope_id") == "GLOBAL", "PROJECTION_RECOVERY_SESSION_REQUIRED")
    # All local observations must succeed before changing central state.
    observation = host.recovery_observation(journal)

    def post(suffix, body):
        nonlocal session
        key = str(uuid.uuid4())
        before = session
        journal.update(state="TRANSITION_REQUESTED", session=session, pending_request={"key": key, "body": body}, updated_at_ms=d.now())
        d.write_json(d.STATE, journal)
        session = d.api("POST", "/sessions/" + session["session_id"] + suffix, body, key)
        require(all(session.get(k) == before.get(k) for k in ("session_id", "deployment_id")) and session.get("state_version") == before["state_version"] + 1, "PROJECTION_RECOVERY_SESSION_LOST")
        journal.update(state=session["state"], session=session, pending_request=None, updated_at_ms=d.now())
        d.write_json(d.STATE, journal)

    def version():
        return {"generation": session["generation"], "expected_state_version": session["state_version"]}

    def proof():
        return {"kind": "RECOVERY_PROOF", "session_id": session["session_id"], "generation": session["generation"],
                "receipt_id": str(uuid.uuid4()), "observed_at_ms": d.now(), "lock_held": True, "prior_process_stopped": True,
                "disposition": "ROLLBACK", "observed_revision": session["previous_revision"], "compatible_previous": True,
                "backup_verified": True, "projection_interrupted": observation}

    if session["state"] != "RECOVERY_REQUIRED":
        post("/transition", {**version(), "action": "request-recovery"})
    require(session["state"] == "RECOVERY_REQUIRED", "PROJECTION_RECOVERY_STATE_UNSUPPORTED")
    post("/takeover", {**version(), "reason": "Owner-approved projection configuration rollback", "evidence": proof()})
    require(session["state"] == "RECOVERY_REQUIRED", "PROJECTION_RECOVERY_TAKEOVER_FAILED")
    post("/transition", {**version(), "action": "begin-rollback", "evidence": proof()})
    require(session["state"] == "ROLLING_BACK", "PROJECTION_RECOVERY_ROLLBACK_REQUIRED")
    return session


def restore_owned_rollback():
    """Restore only a journal-bound, unambiguous owner-authorized session."""
    host.root_lock()
    journal = json.loads(host.read_regular(d.STATE))
    require(journal.get("pending_request") is None, "PROJECTION_AMBIGUOUS_REQUEST_REQUIRES_NATIVE_REVIEW")
    status = d.api("GET", "/status")
    s = status["global"]["active_session"]
    require(isinstance(s, dict), "PROJECTION_ROLLBACK_SESSION_REQUIRED")
    if s.get("state") != "ROLLING_BACK":
        s = begin_owned_recovery(journal, s)
        status = d.api("GET", "/status")
    host.require_recovery_scope(s, journal, status)
    intent = journal["activation"]
    require(s.get("reason_code") == "PROJECTION_CONFIG_CUTOVER" and s.get("target_revision") == s.get("previous_revision") == intent["baseline"]["coordinator_image_id"], "PROJECTION_ROLLBACK_BINDING_MISMATCH")
    commitment = projection_commitment(intent)
    require(json.loads(s.get("reason") or "null") == commitment, "PROJECTION_ROLLBACK_BINDING_MISMATCH")

    def record(state, **extra):
        journal.update(state=state, session=s, updated_at_ms=d.now(), **extra)
        d.write_json(d.STATE, journal)

    def transition(action, evidence=None):
        nonlocal s
        key = str(uuid.uuid4())
        body = {"generation": s["generation"], "expected_state_version": s["state_version"], "action": action}
        if evidence is not None:
            body["evidence"] = evidence
        record("TRANSITION_REQUESTED", pending_request={"key": key, "body": body})
        before = s
        s = d.api("POST", "/sessions/" + s["session_id"] + "/transition", body, key)
        require(all(s.get(k) == before.get(k) for k in ("session_id", "generation", "deployment_id")) and s.get("state_version") == before["state_version"] + 1, "PROJECTION_ROLLBACK_SESSION_LOST")
        record(s["state"], pending_request=None)

    last_heartbeat = 0
    heartbeat_error = []
    stop = threading.Event()
    thread = None

    def heartbeat():
        nonlocal last_heartbeat
        v = d.api("POST", "/sessions/" + s["session_id"] + "/heartbeat", {"generation": s["generation"], "expected_state_version": s["state_version"]})
        require(all(v.get(k) == s.get(k) for k in ("session_id", "generation", "state_version", "state")), "PROJECTION_ROLLBACK_SESSION_LOST")
        last_heartbeat = d.now()

    def pulse():
        while not stop.wait(15):
            try:
                heartbeat()
            except Exception:
                if d.now() - last_heartbeat >= 90_000:
                    heartbeat_error.append(True)
                    return

    record("ROLLING_BACK", pending_request=None)
    try:
        heartbeat()
        thread = threading.Thread(target=pulse, daemon=True)
        thread.start()
        host.restore_configuration(journal, s)
        proof = None
        while d.now() < s["deadline_at_ms"] and not heartbeat_error and d.now() - last_heartbeat < 100_000:
            try:
                proof = host.verify_restored(journal, s)
                break
            except Exception:
                time.sleep(2)
        stop.set()
        thread.join()
        thread = None
        require(proof is not None and not heartbeat_error, "PROJECTION_ROLLBACK_READBACK_FAILED")
        heartbeat()
        record("ROLLING_BACK", projection_rollback_readback=proof)
        receipt = {"kind": "NATIVE_RECEIPT", "phase": "ROLLBACK_VERIFIED", "receipt_id": str(uuid.uuid4()),
                   "session_id": s["session_id"], "generation": s["generation"], "deployment_id": s["deployment_id"],
                   "scope_type": "GLOBAL", "scope_id": "GLOBAL", "target_revision": s["target_revision"],
                   "observed_revision": d.inspect("{{.Image}}"), "observed_at_ms": d.now(), "lock_held": True,
                   "health_ready": True, "protocol": 2, "round_trip": True, "mounts_verified": True,
                   "unrelated_services_verified": True,
                   "projection_config": {"config_sha256": proof["config_sha256"], "mode": proof["mode"],
                                         "material_id": proof["material_id"], "publisher_image_id": intent["publisher_image_id"]}}
        transition("verify-deploy", receipt)
        require(s["state"] == "VERIFYING", "PROJECTION_ROLLBACK_VERIFICATION_FAILED")
        transition("complete")
        require(s["state"] == "ROLLED_BACK", "PROJECTION_ROLLBACK_COMPLETION_FAILED")
        os.replace(d.STATE, d.LAST)
    except Exception:
        stop.set()
        if thread is not None:
            thread.join()
        # A pending request may already have committed. Keep the journal and
        # never retry, take over, or release based on a guessed state.
        if journal.get("pending_request") is None and s.get("state") == "ROLLING_BACK":
            try:
                transition("request-recovery")
            except Exception:
                pass
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    canary = sub.add_parser("canary")
    canary.add_argument("--material-id", required=True)
    canary.add_argument("--coordinator-revision", required=True)
    canary.add_argument("--publisher-revision", required=True)
    canary.add_argument("--apply", action="store_true")
    cancel_cmd = sub.add_parser("cancel", help="Cancel the exact active canary using the native cutover supervisor")
    cancel_cmd.add_argument("--material-id", required=True)
    cancel_cmd.add_argument("--coordinator-revision", required=True)
    cancel_cmd.add_argument("--publisher-revision", required=True)
    cancel_cmd.add_argument("--apply", action="store_true")
    promote_cmd = sub.add_parser("promote")
    promote_cmd.add_argument("--material-id", required=True)
    promote_cmd.add_argument("--publication-id", required=True)
    promote_cmd.add_argument("--coordinator-revision", required=True)
    promote_cmd.add_argument("--publisher-revision", required=True)
    promote_cmd.add_argument("--apply", action="store_true")
    rollback = sub.add_parser("rollback")
    rollback.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    require(args.apply, "PROJECTION_EXPLICIT_OWNER_APPLY_REQUIRED")
    trusted_release()
    fd = os.open(LOCK, os.O_RDWR | os.O_NOFOLLOW)
    if fd != 9:
        os.dup2(fd, 9)
        os.close(fd)
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.command == "canary":
            activate(args.material_id, args.coordinator_revision, args.publisher_revision)
        elif args.command == "cancel":
            cancel(args.material_id, args.coordinator_revision, args.publisher_revision)
        elif args.command == "promote":
            promote(args.material_id, args.publication_id, args.coordinator_revision, args.publisher_revision)
        else:
            restore_owned_rollback()
    finally:
        os.close(9)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}", code) else "PROJECTION_NATIVE_ACTIVATION_FAILED", file=sys.stderr)
        sys.exit(1)
