#!/usr/bin/env bash
set -Eeuo pipefail
image="${1:?image required}"
name="coordinator-ci-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run --rm --network none --entrypoint python3 "$image" -c 'from pathlib import Path;p=Path("/app/skills/learning-content/chatgpt-learning-kit/learning_kit.py");assert p.is_file();p.open("rb").read(1)'
docker run --rm --network none --entrypoint node "$image" -e 'require("/opt/elp-private-projection/runtime.cjs").verifyRuntime().then(v=>{if(v.contractVersion!==1)process.exit(1)}).catch(()=>process.exit(1))'
# Synthetic credential and disposable container filesystem only; no production endpoints or volumes.
docker run -d --network none --name "$name" -e WORKFLOW_COORDINATOR_ADMIN_TOKEN=ci-smoke-only-not-a-production-secret-000000 -e WORKFLOW_COORDINATOR_PORT=8090 "$image" >/dev/null
for _ in $(seq 1 30); do
  if docker exec "$name" node -e 'Promise.all(["healthz","readyz"].map(p=>fetch("http://127.0.0.1:8090/"+p).then(async r=>{if(!r.ok)throw Error(p);return r.json()}))).then(([h,r])=>{if(h.status!=="ok"||r.status!=="ready"||r.schema_version!==4||r.database_schema_version!==5||r.maintenance_protocol!==2||r.private_projection_mode!=="off")process.exit(1)}).catch(()=>process.exit(1))'; then
    echo "Coordinator image health, schema and readiness passed."
    exit 0
  fi
  sleep 1
done
docker logs "$name" >&2
exit 1
