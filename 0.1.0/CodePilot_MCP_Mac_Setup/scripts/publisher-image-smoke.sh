#!/usr/bin/env bash
set -Eeuo pipefail
image="${1:?image required}"
name="firebase-publisher-ci-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run --rm --network none --entrypoint node "$image" -e 'require("/opt/elp-private-projection/content-publisher-projection-runtime.cjs").verifyPublisherRuntime().then(v=>{if(v.contractVersion!==1)process.exit(1)}).catch(()=>process.exit(1))'
docker run -d --network none --name "$name" \
  -e WORKFLOW_COORDINATOR_URL=http://127.0.0.1:18090 \
  -e WORKFLOW_COORDINATOR_PUBLISHER_TOKEN=ci-smoke-only-not-a-production-secret-000000 \
  -e PUBLISHER_FIREBASE_SERVICE_ACCOUNT_FILE=/tmp/not-present.json \
  -e PUBLISHER_FIREBASE_PROJECT=ci-smoke-project \
  -e PUBLISHER_FIREBASE_BUCKET=ci-smoke-bucket \
  -e PUBLISHER_FIREBASE_OWNER_UID=ci-smoke-owner \
  "$image" >/dev/null
for _ in $(seq 1 30); do
  if docker exec "$name" node -e 'Promise.all([fetch("http://127.0.0.1:8091/healthz"),fetch("http://127.0.0.1:8091/readyz")]).then(async ([h,r])=>{const a=await h.json(),b=await r.json();if(!h.ok||a.status!=="ok"||r.status!==503||b.status!=="not_ready"||b.content_projection_mode!=="off")process.exit(1)}).catch(()=>process.exit(1))'; then
    echo "Publisher image health and fail-closed readiness passed."
    exit 0
  fi
  sleep 1
done
docker logs "$name" >&2
exit 1
