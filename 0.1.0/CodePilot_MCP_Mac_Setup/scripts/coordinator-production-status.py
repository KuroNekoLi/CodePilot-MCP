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
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=8).strip()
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

def target_revision():
    try:
        return revision(STATE.read_text().split()[0])
    except (OSError, IndexError):
        return None

def maintenance():
    # Reuse the existing deployment script's server-local authenticated GET.
    # The credential never leaves the service process.
    js = """const t=process.env.WORKFLOW_COORDINATOR_ADMIN_TOKEN;
if(!t)process.exit(1);
fetch("http://127.0.0.1:8090/api/v1/admin/maintenance",{headers:{"x-coordinator-admin-token":t}})
.then(async r=>{if(!r.ok)process.exit(1);const x=await r.json();console.log(JSON.stringify({enabled:x.enabled,generation:x.generation,running_count:x.running_count,drained:x.drained}))}).catch(()=>process.exit(1));"""
    try:
        return json.loads(command("docker","exec",CONTAINER,"node","-e",js) or "null")
    except ValueError:
        return None

def main():
    print(json.dumps({
        "image_revision": revision(command("docker","inspect","--format", '{{ index .Config.Labels "org.opencontainers.image.revision" }}', CONTAINER)),
        "deployment_lock": lock_status(),
        "deployment_target_revision": target_revision(),
        "maintenance": maintenance(),
        "health": endpoint("healthz","ok"),
        "readiness": endpoint("readyz","ready"),
    }))

if __name__ == "__main__":
    main()
