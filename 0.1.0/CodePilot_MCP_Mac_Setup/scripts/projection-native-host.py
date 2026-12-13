"""Owner-reviewed native OFF -> CANARY adapter. Library only, no CLI.

Uses existing host supervisor, fixed Compose project, lock and approved backup.
No installation, authorization grants, credential bootstrap, or maintenance
takeover/release. Configuration recovery requires the owned ROLLING_BACK session.
"""
import hashlib
import importlib.util
import json
import os
import pathlib
import re
import tempfile
import urllib.request
import uuid
from projection_config_delta import REQUIRED, CANARY, MODE, state
from projection_cutover_evidence import configuration_digest, plan, verify_readback
from projection_native_config import read_regular, render_canary, require_recovery_scope, restore_bytes, sha256, write_private_backup

spec = importlib.util.spec_from_file_location("publisher_activation", pathlib.Path(__file__).with_name("publisher-first-activation.py"))
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)
d, p = a.d, a.p
PUB = a.PUB
require = d.require
FLAGS = (REQUIRED, CANARY, MODE)


def root_lock():
    require(os.geteuid() == 0, "PROJECTION_OWNER_NATIVE_REQUIRED")
    d.assert_host_lock()
    require(not any(k in os.environ for k in FLAGS), "PROJECTION_AMBIENT_FLAG_OVERRIDE")


def resolve(env_path):
    args = a.compose_args(True)
    idx = args.index("--env-file") + 1
    args[idx] = str(env_path)
    return json.loads(d.run(*args, "config", "--format", "json", timeout=30))


def preview(raw):
    # Private temporary file beside the production .env. Never activate it.
    fd, name = tempfile.mkstemp(prefix=".projection-preview-", dir=d.BASE)
    path = pathlib.Path(name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        return resolve(path)
    finally:
        path.unlink(missing_ok=True)


def flag(container, key, default):
    require(key in FLAGS, "PROJECTION_FLAG_INVALID")
    fmt = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "' + key + '"}}{{println .}}{{end}}{{end}}'
    rows = d.inspect(fmt, container).splitlines()
    require(len(rows) <= 1 and (not rows or rows[0].startswith(key + "=")), "PROJECTION_LIVE_FLAG_AMBIGUOUS")
    return rows[0].split("=", 1)[1] if rows else default


def live_mode():
    required = flag(d.CONTAINER, REQUIRED, "false")
    material = flag(d.CONTAINER, CANARY, "")
    mode = flag(PUB, MODE, "off")
    config = {"services": {d.SERVICE: {"environment": {REQUIRED: required, CANARY: material}},
                            p.PUB: {"environment": {MODE: mode}}}}
    return state(config), required, material, mode


def ready_values():
    with urllib.request.urlopen("http://127.0.0.1:18092/readyz", timeout=3) as r:
        c = json.load(r)
    cmd = "fetch('http://127.0.0.1:8091/readyz').then(async r=>{if(!r.ok)process.exit(1);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(1))"
    pub = json.loads(d.run("docker", "exec", PUB, "node", "-e", cmd, timeout=15))
    return c, pub


def mount_rows(container):
    return sorted(d.inspect('{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}', container).splitlines())


def unrelated():
    return sorted(x for x in d.others() if x.split()[0] != PUB)


def hash_rows(rows):
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def baseline():
    return {"coordinator_image_id": d.inspect("{{.Image}}"), "publisher_image_id": d.inspect("{{.Image}}", PUB),
            "coordinator_mounts_sha256": hash_rows(d.mounts()), "publisher_mounts_sha256": hash_rows(mount_rows(PUB)),
            "unrelated_sha256": hash_rows(unrelated())}


def check_baseline(saved):
    require(baseline() == saved, "PROJECTION_RUNTIME_BASELINE_CHANGED")


def config_ready(config):
    paths = p.validate(config)
    p.check_files(paths)
    return paths


def verify_identity():
    # Existing Publisher identity validator; never return credential values.
    code = """const {cert}=require('/opt/elp-private-projection/node_modules/firebase-admin/app'); const {validatePublisherIdentity}=require('/opt/elp-private-projection/content-publisher-projection-runtime.cjs'); try { validatePublisherIdentity(cert(process.env.PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE),process.env.PUBLISHER_FIREBASE_PROJECT); console.log('PASS'); } catch { process.exit(1); }"""
    require(d.run("docker", "exec", PUB, "node", "-e", code, timeout=15) == "PASS", "PROJECTION_IDENTITY_UNVERIFIED")


def observe(intent, session, phase, data_backup_verified):
    root_lock()
    status = d.api("GET", "/status")
    active = status["global"]["active_session"]
    require(active is not None and all(active.get(k) == session.get(k) for k in ("session_id", "generation", "deployment_id", "state", "state_version")), "PROJECTION_SESSION_LOST")
    require(status["global"]["admission"] == "BLOCKED", "PROJECTION_ADMISSION_OPEN")
    leases = status["central_leases"]
    config = resolve(d.BASE / ".env")
    config_ready(config)
    saved = intent["baseline"]
    check_baseline(saved)
    (mode, material), required, _, pub_mode = live_mode()
    require(state(config) == (mode, material), "PROJECTION_CONFIG_LIVE_MISMATCH")
    c, pub = ready_values()
    require(c.get("projection_config_recovery_contract")==1,"PROJECTION_RECOVERY_AUTHORITY_REQUIRED")
    verify_identity()
    backup_path = d.BASE / ".projection-config-backups" / (intent["backup_id"] + ".env")
    restore_bytes(backup_path, intent["previous_file_sha256"])
    return {"session_id": session["session_id"], "generation": session["generation"], "deployment_id": session["deployment_id"],
            "lock_held": True, "drained": leases["drained"], "live_count": leases["live_count"], "unresolved_publisher": leases["unresolved_publisher"],
            "config_sha256": configuration_digest(config), "mode": mode, "material_id": material,
            "coordinator_required": c.get("publisher_projection_required"), "coordinator_canary": c.get("publisher_projection_canary"),
            "publisher_mode": pub.get("content_projection_mode"),
            "coordinator_before_image": saved["coordinator_image_id"], "coordinator_after_image": d.inspect("{{.Image}}"),
            "publisher_before_image": saved["publisher_image_id"], "publisher_after_image": d.inspect("{{.Image}}", PUB),
            "coordinator_ready": c.get("status") == "ready" and c.get("maintenance_protocol") == 2 and c.get("schema_version") == 4,
            "publisher_ready": pub.get("status") == "ready" and pub.get("coordinator_ready") is True and pub.get("content_projection_mode") == pub_mode,
            "mounts_unchanged": True, "unrelated_services_unchanged": True,
            # Existing Publisher startup validates its projection identity; the
            # existing category readback is also mandatory. Write permission
            # remains a separate live canary gate.
            "publisher_identity_verified": True, "backup_verified": data_backup_verified is True}


def recreate():
    for service in (d.SERVICE, p.PUB):
        d.compose("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--force-recreate", service, inherit_lock=True)


class NativeHost:
    def __init__(self, material_id):
        self.material = material_id
        self.backup_id = uuid.uuid4().hex
        self.data_backup_verified = False
        self.category_verified = False

    def preflight(self, previous, image):
        root_lock()
        require(previous == image, "PROJECTION_SAME_IMAGE_REQUIRED")
        self.env = d.BASE / ".env"
        self.raw = read_regular(self.env)
        self.target_raw = render_canary(self.raw, self.material)
        before, after = resolve(self.env), preview(self.target_raw)
        config_ready(before)
        config_ready(after)
        verify_identity()
        self.plan = plan(before, after, "CANARY", self.material)
        require(live_mode()[0] == ("OFF", ""), "PROJECTION_LIVE_NOT_OFF")
        require(before["services"][d.SERVICE]["image"] == previous, "PROJECTION_COORDINATOR_CONFIG_MISMATCH")
        pub_ref = before["services"][p.PUB]["image"]
        require(d.image_id(pub_ref) == d.inspect("{{.Image}}", PUB) and d.image_id(previous) == d.inspect("{{.Image}}"), "PROJECTION_LIVE_IMAGE_MISMATCH")
        c, pub = ready_values()
        require(c.get("projection_config_recovery_contract") == 1, "PROJECTION_RECOVERY_AUTHORITY_REQUIRED")
        require(c.get("status") == "ready" and c.get("publisher_projection_required") is False and c.get("publisher_projection_canary") is False and pub.get("status") == "ready" and pub.get("content_projection_mode") == "off", "PROJECTION_OFF_READINESS_REQUIRED")
        self.saved = baseline()
        self.intent = {"kind": "PROJECTION_CONFIG_CUTOVER", "plan": self.plan, "backup_id": self.backup_id,
                       "previous_file_sha256": sha256(self.raw), "target_file_sha256": sha256(self.target_raw),
                       "publisher_image_id": self.saved["publisher_image_id"], "baseline": self.saved}
        self.container_before = (d.inspect("{{.Id}}"), d.inspect("{{.Id}}", PUB))

    def evidence(self):
        return self.intent

    def intent_proof(self):
        root_lock()
        require(read_regular(self.env)==self.raw and configuration_digest(resolve(self.env))==self.plan["previous_sha256"] and live_mode()[0]==("OFF", ""), "PROJECTION_INTENT_DRIFT")
        check_baseline(self.saved)
        c, pub = ready_values()
        require(c.get("projection_config_recovery_contract")==1 and c.get("status")=="ready" and pub.get("status")=="ready" and pub.get("content_projection_mode")=="off", "PROJECTION_RECOVERY_AUTHORITY_REQUIRED")
        return {"config_sha256":self.plan["previous_sha256"],"mode":"OFF","material_id":"","publisher_image_id":self.saved["publisher_image_id"]}

    def backup_completed(self):
        # Called only after the existing verified incremental backup exits 0.
        root_lock()
        self.data_backup_verified = True

    def assert_prepared(self):
        root_lock()
        require(self.data_backup_verified, "PROJECTION_DATA_BACKUP_REQUIRED")
        require(read_regular(self.env) == self.raw and configuration_digest(resolve(self.env)) == self.plan["previous_sha256"], "PROJECTION_CONFIG_DRIFT")
        check_baseline(self.saved)
        require(live_mode()[0] == ("OFF", ""), "PROJECTION_LIVE_DRIFT")

    def install(self):
        self.assert_prepared()
        backup_dir = d.BASE / ".projection-config-backups"
        backup_dir.mkdir(mode=0o700, exist_ok=True)
        backup = backup_dir / (self.backup_id + ".env")
        write_private_backup(backup, self.raw)
        d.atomic(self.env, self.target_raw)
        require(read_regular(self.env) == self.target_raw and configuration_digest(resolve(self.env)) == self.plan["target_sha256"], "PROJECTION_TARGET_CONFIG_MISMATCH")
        recreate()

    def ready(self):
        try:
            c, pub = ready_values()
            return c.get("status") == "ready" and c.get("publisher_projection_required") is True and c.get("publisher_projection_canary") is True and pub.get("status") == "ready" and pub.get("coordinator_ready") is True and pub.get("content_projection_mode") == "enabled"
        except Exception:
            return False

    def verify_category(self):
        a.Activation.verify_category(self)
        self.category_verified = True

    def verify(self, before_mounts, before_others):
        require(self.ready() and self.category_verified, "PROJECTION_READINESS_REQUIRED")
        check_baseline(self.saved)
        require(d.mounts() == before_mounts and unrelated() == sorted(x for x in before_others if x.split()[0] != PUB), "PROJECTION_UNRELATED_CHANGED")
        require(d.inspect("{{.Id}}") != self.container_before[0] and d.inspect("{{.Id}}", PUB) != self.container_before[1], "PROJECTION_RECREATE_UNVERIFIED")

    def readback(self, session):
        require(self.category_verified, "PROJECTION_CATEGORY_READBACK_REQUIRED")
        return observe(self.intent, session, "TARGET", self.data_backup_verified)

    def complete(self, session):
        require(session.get("state") == "COMPLETED", "PROJECTION_COMPLETION_UNVERIFIED")
        # Existing supervisor persists the journal containing exact readback.


def recovery_observation(journal):
    """Observe a partial cutover without claiming either final running mode.

    A missing Publisher can be recreated from the same verified image and
    configuration. Missing Coordinator or unreadable central authority stops.
    """
    root_lock()
    intent = journal["activation"]
    require(intent.get("kind") == "PROJECTION_CONFIG_CUTOVER", "PROJECTION_JOURNAL_REQUIRED")
    require(journal.get("projection_data_backup_verified") is True, "PROJECTION_DATA_BACKUP_UNVERIFIED")
    require(re.fullmatch(r"[a-f0-9]{32}", intent["backup_id"]), "PROJECTION_BACKUP_ID_INVALID")
    saved = intent["baseline"]
    config = resolve(d.BASE / ".env")
    config_ready(config)
    digest = configuration_digest(config)
    require(digest in (intent["plan"]["previous_sha256"], intent["plan"]["target_sha256"]), "PROJECTION_FOREIGN_CONFIG")
    require(sha256(read_regular(d.BASE / ".env")) in (intent["previous_file_sha256"], intent["target_file_sha256"]), "PROJECTION_FOREIGN_CONFIG")
    path = d.BASE / ".projection-config-backups" / (intent["backup_id"] + ".env")
    raw = restore_bytes(path, intent["previous_file_sha256"])
    require(configuration_digest(preview(raw)) == intent["plan"]["previous_sha256"], "PROJECTION_BACKUP_CONFIG_MISMATCH")
    require(d.image_id(config["services"][d.SERVICE]["image"]) == saved["coordinator_image_id"] and d.image_id(config["services"][p.PUB]["image"]) == saved["publisher_image_id"], "PROJECTION_CONFIG_IMAGE_MISMATCH")
    require(d.inspect("{{.Image}}") == saved["coordinator_image_id"] and hash_rows(d.mounts()) == saved["coordinator_mounts_sha256"] and hash_rows(unrelated()) == saved["unrelated_sha256"], "PROJECTION_RUNTIME_BASELINE_CHANGED")
    flags = (flag(d.CONTAINER, REQUIRED, "false"), flag(d.CONTAINER, CANARY, ""))
    material = intent["plan"]["target_material"]
    require(flags in (("false", ""), ("true", material)), "PROJECTION_FOREIGN_LIVE_FLAGS")
    coordinator_mode = "OFF" if flags[0] == "false" else "CANARY"
    names = d.run("docker", "ps", "-a", "--format", "{{.Names}}").splitlines()
    if PUB in names:
        require(d.inspect("{{.Image}}", PUB) == saved["publisher_image_id"] and hash_rows(mount_rows(PUB)) == saved["publisher_mounts_sha256"], "PROJECTION_RUNTIME_BASELINE_CHANGED")
        mode = flag(PUB, MODE, "off")
        require(mode in ("off", "enabled"), "PROJECTION_FOREIGN_LIVE_FLAGS")
        publisher_mode = "OFF" if mode == "off" else "CANARY"
    else:
        # Refuse conflicting containers claiming the same project/service.
        ids = d.run("docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + d.PROJECT, "--filter", "label=com.docker.compose.service=" + p.PUB, "--format", "{{.Names}}")
        require(not ids, "PROJECTION_PUBLISHER_CONTAINER_AMBIGUOUS")
        publisher_mode = "MISSING"
    return {"config_sha256": digest, "material_id": material, "publisher_image_id": saved["publisher_image_id"],
            "coordinator_mode": coordinator_mode, "publisher_mode": publisher_mode}


def restore_configuration(journal, session):
    """Restore exact saved bytes under an already authorized rollback session.

    Does not take over, transition or release maintenance. Caller must retain
    recovery-required state if any check fails. No Firebase data rollback.
    """
    root_lock()
    status = d.api("GET", "/status")
    require_recovery_scope(session, journal, status)
    intent = journal["activation"]
    require(re.fullmatch(r"[a-f0-9]{32}", intent["backup_id"]), "PROJECTION_BACKUP_ID_INVALID")
    require(journal.get("projection_data_backup_verified") is True, "PROJECTION_DATA_BACKUP_UNVERIFIED")
    path = d.BASE / ".projection-config-backups" / (intent["backup_id"] + ".env")
    raw = restore_bytes(path, intent["previous_file_sha256"])
    env = d.BASE / ".env"
    require(sha256(read_regular(env)) in (intent["previous_file_sha256"], intent["target_file_sha256"]), "PROJECTION_FOREIGN_CONFIG")
    require(configuration_digest(preview(raw)) == intent["plan"]["previous_sha256"], "PROJECTION_BACKUP_CONFIG_MISMATCH")
    recovery_observation(journal)
    d.atomic(env, raw)
    require(read_regular(env) == raw and configuration_digest(resolve(env)) == intent["plan"]["previous_sha256"], "PROJECTION_RESTORE_CONFIG_MISMATCH")
    recreate()
    # The owner-approved recovery runner must wait for both readiness probes,
    # then call verify_restored before it may issue a rollback native receipt.


def verify_restored(journal, session):
    root_lock()
    require_recovery_scope(session, journal, d.api("GET", "/status"))
    a.Activation.verify_category(None)
    intent = journal["activation"]
    observation = observe(intent, session, "ROLLBACK", journal.get("projection_data_backup_verified") is True)
    return verify_readback(intent["plan"], session, observation, phase="ROLLBACK")
