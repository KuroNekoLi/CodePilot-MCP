#!/usr/bin/env python3
"""Only remove unreferenced Coordinator image references, never force-remove."""
import re
import subprocess
import sys

def docker(*args):
    return subprocess.check_output(["docker",*args],text=True).splitlines()

def main():
    current,rollback=sys.argv[1:]
    protected=set()
    for reference in (current,rollback):
        protected.update(docker("image","inspect","--format","{{.Id}}",reference))
    for container in docker("ps","-aq"):
        protected.update(docker("inspect","--format","{{.Image}}",container))
    refs=docker("image","ls","--no-trunc","--digests","--format","{{.Repository}}|{{.Tag}}|{{.Digest}}|{{.ID}}")
    for line in refs:
        repository,tag,digest,image_id=line.split("|")
        if image_id in protected:
            continue
        if repository=="codepilot/workflow-coordinator" and re.fullmatch(r"production-[a-f0-9]{40}(?:-[a-f0-9]{64})?",tag):
            ref=f"{repository}:{tag}"
        elif repository=="ghcr.io/kuronekoli/codepilot-coordinator" and re.fullmatch(r"sha256:[a-f0-9]{64}",digest):
            ref=f"{repository}@{digest}" if tag=="<none>" else f"{repository}:{tag}"
        else:
            continue
        subprocess.run(["docker","image","rm",ref],check=True)

if __name__=="__main__":
    main()
