#!/usr/bin/env python3
"""Fixed read-only CI host probe; never deploys or changes configuration."""
import fcntl
import json
import pathlib
import re
import subprocess
import sys
import time
import urllib.request

BASE = pathlib.Path("/opt/migration/apps/workflow-coordinator-production")
LOCK = pathlib.Path("/run/lock/codepilot-coordinator-production-deploy.lock")
SHA = re.compile(r"[a-f0-9]{40}\Z")
FP = re.compile(r"[a-f0-9]{64}\Z")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
COORD = "migration-workflow-coordinator-production"
PUB = "migration-firebase-publisher"
PROJECT = "workflow-coordinator-production"

def require(ok, code):
    if not ok:
        raise RuntimeError(code)

def run(*args, input=None):
    return subprocess.run(args, input=input, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=True, timeout=25).stdout.strip()

def http(path):
    with urllib.request.urlopen("http://127.0.0.1:18092/" + path, timeout=4) as r:
        return json.load(r)

def check_status(health, ready, maintenance):
    require(health.get("status") == "ok" and ready.get("status") == "ready"
            and ready.get("schema_version") == 4 and ready.get("maintenance_protocol") == 2,
            "COORDINATOR_NOT_READY")
    require(maintenance.get("maintenance_protocol") == 2, "MAINTENANCE_PROTOCOL_MISMATCH")
    for scope in ("global", "publisher"):
        value = maintenance[scope]
        require(value.get("admission") == "OPEN" and "active_session" in value and value["active_session"] is None,
                "MAINTENANCE_NOT_OPEN")
    require(maintenance["publisher"]["leases"]["unresolved_publisher"] == 0,
            "PUBLISHER_RECONCILIATION_REQUIRED")

def check_image(service, running, configured, revision, fingerprint, expected, image_id, actual_id, repo_digests):
    require(SHA.fullmatch(revision) and FP.fullmatch(fingerprint) and fingerprint == expected,
            "SERVICE_FINGERPRINT_MISMATCH")
    require(running == configured and DIGEST.fullmatch(actual_id) and image_id == actual_id,
            "SERVICE_IMAGE_MISMATCH")
    if service == "coordinator":
        match = re.fullmatch(r"codepilot/workflow-coordinator:production-([a-f0-9]{40})-([a-f0-9]{64})", running)
        require(match and match[1] == revision, "COORDINATOR_IMAGE_NOT_IMMUTABLE")
        immutable = "ghcr.io/kuronekoli/codepilot-coordinator@sha256:" + match[2]
    else:
        require(re.fullmatch(r"ghcr\.io/kuronekoli/codepilot-publisher@sha256:[a-f0-9]{64}", running),
                "PUBLISHER_IMAGE_NOT_IMMUTABLE")
        immutable = running
    require(isinstance(repo_digests, list) and immutable in repo_digests, "SERVICE_DIGEST_UNVERIFIED")
    return {"image": immutable, "revision": revision, "fingerprint": fingerprint}

def observe(service, container, configured, expected):
    def inspect(fmt):
        return run("docker", "inspect", "--format", fmt, container)
    require(inspect("{{.State.Running}}") == "true", "SERVICE_NOT_RUNNING")
    if service == "publisher":
        require(inspect("{{.State.Health.Status}}") == "healthy", "PUBLISHER_NOT_READY")
    running = inspect("{{.Config.Image}}")
    actual = inspect("{{.Image}}")
    def label(name):
        return run("docker", "image", "inspect", "--format", '{{ index .Config.Labels "' + name + '" }}', running)
    return check_image(service, running, configured, label("org.opencontainers.image.revision"),
                       label("io.codepilot." + service + ".build-fingerprint"), expected,
                       run("docker", "image", "inspect", "--format", "{{.Id}}", running), actual,
                       json.loads(run("docker", "image", "inspect", "--format", "{{json .RepoDigests}}", running)))

def readback(commit, coordinator, publisher):
    require(SHA.fullmatch(commit) and FP.fullmatch(coordinator) and FP.fullmatch(publisher), "READBACK_ARGUMENT_INVALID")
    # Do not create lock files or modify any maintenance state.
    with LOCK.open("r") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for filename in (".deployment-state", ".publisher-deployment-state", ".publisher-activation-state"):
            require(not (BASE / filename).exists(), "DEPLOYMENT_RECOVERY_REQUIRED")
        require((BASE / ".publisher-activation-receipt.json").is_file()
                or (BASE / ".publisher-deployment-last-receipt.json").is_file(), "PUBLISHER_NOT_ACTIVATED")
        overlay = BASE / "compose.publisher.yml"
        require(overlay.is_file() and not overlay.is_symlink(), "PUBLISHER_COMPOSE_INVALID")
        # Compose may contain private environment values; only extract image names, never print its output.
        services = json.loads(run("docker", "compose", "--project-name", PROJECT,
            "--env-file", str(BASE / ".env"), "-f", str(BASE / "compose.yml"),
            "-f", str(overlay), "config", "--format", "json"))["services"]
        for name in (PROJECT, "firebase-publisher"):
            require(not services[name].get("build"), "SERVICE_BUILD_CONTEXT_UNEXPECTED")
        status = json.loads(run("/usr/local/sbin/codepilot-coordinator-maintenance-v2",
                               input=json.dumps({"method": "GET", "path": "/api/v2/maintenance/status"})))
        check_status(http("healthz"), http("readyz"), status)
        c = observe("coordinator", COORD, services[PROJECT]["image"], coordinator)
        p = observe("publisher", PUB, services["firebase-publisher"]["image"], publisher)
        return {"schema": 1, "commit": commit, "coordinator": c, "publisher": p,
                "observed_at_ms": int(time.time() * 1000), "health": "PASS", "maintenance": "OPEN"}

if __name__ == "__main__":
    try:
        require(len(sys.argv) == 4, "READBACK_ARGUMENT_INVALID")
        print(json.dumps(readback(*sys.argv[1:]), separators=(",", ":")))
    except Exception as e:
        # Suppress all potentially sensitive subprocess output.
        code = str(e)
        print(code if re.fullmatch(r"[A-Z0-9_]{1,100}", code) else "RUNTIME_SERVICE_READBACK_FAILED", file=sys.stderr)
        sys.exit(1)
