#!/usr/bin/env bash
set -Eeuo pipefail
# Called by the trusted main-branch publish job, after all regression tests.
registry=ghcr.io/kuronekoli/codepilot-coordinator
cache_ref="$registry:buildcache-linux-amd64"
commit="$(git rev-parse HEAD)"
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || exit 2
fingerprint="$(node scripts/coordinator-build-fingerprint.mjs "$commit")"
[[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || exit 2
tag="$registry:fp-$fingerprint"
rebuilt=false
error_file="$(mktemp)"
trap 'rm -f "$error_file"' EXIT

# Registry/transport/auth failures are never treated as cache misses.
if docker buildx imagetools inspect "$tag" >/dev/null 2>"$error_file"; then
  echo "Existing fingerprint image found; skipping Docker build."
elif { grep -Eiq 'manifest unknown|no such manifest|manifest.*not found|not found: manifest' "$error_file" || grep -Fq "$tag: not found" "$error_file"; } &&
     ! grep -Eiq 'unauthori[sz]ed|denied|forbidden|timeout|connection refused|TLS|429|5[0-9][0-9] Bad' "$error_file"; then
  # Initialize a persistent registry-cache builder only after a confirmed miss.
  docker buildx create --name coordinator-builder --driver docker-container --use
  docker buildx inspect --bootstrap
  docker buildx build --pull --platform linux/amd64 -f Dockerfile.coordinator \
    --build-arg "VCS_REF=$commit" --build-arg "BUILD_FINGERPRINT=$fingerprint" \
    --cache-from "type=registry,ref=$cache_ref" \
    --cache-to "type=registry,ref=$cache_ref,mode=max,image-manifest=true,oci-mediatypes=true" \
    --tag "$tag" --push .
  rebuilt=true
else
  cat "$error_file" >&2
  exit 1
fi

digest="$(docker buildx imagetools inspect "$tag" | awk '$1=="Digest:" && !seen {print $2;seen=1}')"
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Invalid registry digest" >&2; exit 1; }
image="$registry@$digest"
docker pull "$image"
revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")"
actual_fp="$(docker image inspect --format '{{ index .Config.Labels "io.codepilot.coordinator.build-fingerprint" }}' "$image")"
[[ "$revision" =~ ^[a-f0-9]{40}$ && "$actual_fp" == "$fingerprint" ]] || { echo "Unexpected image metadata" >&2; exit 1; }
# A reused image can have an older source revision. Verify that source has the same build inputs.
# Full git history is not needed: the content fingerprint is already checked against the current commit.
bash scripts/coordinator-image-smoke.sh "$image"
printf 'image=%s\nrevision=%s\nfingerprint=%s\nrebuilt=%s\n' "$image" "$revision" "$fingerprint" "$rebuilt" >> "${GITHUB_OUTPUT:?}"
printf '### Coordinator Image\n- Rebuilt: %s\n- Fingerprint: `%s`\n- Image revision: `%s`\n- Digest: `%s`\n' "$rebuilt" "$fingerprint" "$revision" "$digest" >> "${GITHUB_STEP_SUMMARY:?}"
