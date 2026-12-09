#!/usr/bin/env python3
"""Fixed, read-only production Coordinator probe. Run with existing owner-granted permissions."""
import json
import os
import re
import subprocess
import urllib.request
from pathlib import Path

CONTAINER = "migration-workflow-coordinator-production"
LOCK = Path("/run/lock/codepilot-coordinator-production-deploy.lock")
STATE = Path("/opt/migration/apps/workflow-coordinator-production/.deployment-state")

def command(*args):
    # Reuse existing owner-granted sudo rights only for Docker socket denial.
    # No new sudo grant, interactive prompt, or permission change is made.
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=8).strip()
    except subprocess.CalledProcessError as error:
        if args[0] != "docker" or os.geteuid() == 0 or "permission denied" not in (error.stderr or "").lower():
            return None
        try:
            return subprocess.check_output(("/usr/bin/sudo", "-n", "/usr/bin/docker", *args[1:]), text=True, stderr=subprocess.DEVNULL, timeout=8).strip()
        except (OSError, subprocess.SubprocessError):
            return None
    except (OSError, subprocess.SubprocessError):
        return None

def endpoint(path, expected):
    try:
        with urllib.request.urlopen("http://127.0.0.1:18092/" + path, timeout=3) as response:
            return expected if json.load(response).get("status") == expected else "unavailable"
    except Exception:
        return "unavailable"

def lock_status():
    try:
        st = LOCK.stat()
        device = (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
        for line in Path("/proc/locks").read_text().splitlines():
            for item in line.split():
                if re.fullmatch(r"[0-9a-fA-F]+:[0-9a-fA-F]+:[0-9]+", item):
                    a,b,c=item.split(":")
                    if (int(a,16),int(b,16),int(c)) == device:
                        return "held"
        return "free"
    except (OSError, ValueError):
        return "unknown"

def revision(value):
    return value if value and re.fullmatch(r"[a-f0-9]{40}", value) else None

def build_fingerprint(value):
    return value if value and re.fullmatch(r"[a-f0-9]{64}", value) else None

def running_registry_digest():
    alias=command("docker","inspect","--format","{{.Config.Image}}",CONTAINER)
    image_id=command("docker","inspect","--format","{{.Image}}",CONTAINER)
    match=re.fullmatch(r"codepilot/workflow-coordinator:production-[a-f0-9]{40}-([a-f0-9]{64})",alias or "")
    if not match or not re.fullmatch(r"sha256:[a-f0-9]{64}",image_id or ""): return None
    try:
        refs=json.loads(command("docker","image","inspect","--format","{{json .RepoDigests}}",image_id) or "null")
    except ValueError:
        return None
    expected="ghcr.io/kuronekoli/codepilot-coordinator@sha256:"+match.group(1)
    return "sha256:"+match.group(1) if isinstance(refs,list) and expected in refs else None

def target_revision():
    try:
        raw=STATE.read_text()
        if raw.lstrip().startswith("{"):return revision(json.loads(raw).get("target_commit"))
        return revision(raw.split()[0])
    except (OSError, IndexError, ValueError, TypeError):
        return None

def maintenance_control():
    # Read the authoritative V2 snapshot once. Never infer OPEN on error.
    js = """const t=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;
if(!t)process.exit(1);
fetch("http://127.0.0.1:8090/api/v2/maintenance/status",{headers:{"x-coordinator-admin-token":t}})
.then(async r=>{if(!r.ok)process.exit(1);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(1));"""
    try:
        result=json.loads(command("docker","exec",CONTAINER,"node","-e",js) or "null")
        if not isinstance(result,dict) or result.get("maintenance_protocol")!=2:return None
        if result.get("authority")!="vps-coordinator" or result["global"]["admission"] not in ("OPEN","BLOCKED"):return None
        return result
    except (ValueError,KeyError,TypeError):
        return None

def maintenance(snapshot=None):
    # Legacy display is a projection, not an independent flag or a second GET.
    if snapshot is None:return None
    try:
        session=snapshot["global"]["active_session"]
        leases=snapshot["central_leases"]
        return {"enabled":snapshot["global"]["admission"]=="BLOCKED","generation":session["generation"] if session else "none","running_count":leases["live_count"],"drained":bool(session) and leases["drained"]}
    except (ValueError,KeyError,TypeError):
        return None

def main():
    snapshot=maintenance_control()
    print(json.dumps({
        "image_revision": revision(command("docker","inspect","--format", '{{ index .Config.Labels "org.opencontainers.image.revision" }}', CONTAINER)),
        "image_build_fingerprint": build_fingerprint(command("docker","inspect","--format", '{{ index .Config.Labels "io.codepilot.coordinator.build-fingerprint" }}', CONTAINER)),
        "image_digest": running_registry_digest(),
        "deployment_lock": lock_status(),
        "deployment_target_revision": target_revision(),
        "maintenance": maintenance(snapshot),
        "maintenance_control": snapshot,
        "health": endpoint("healthz","ok"),
        "readiness": endpoint("readyz","ready"),
    }))

if __name__ == "__main__":
    main()
