#!/usr/bin/env bash
set -Eeuo pipefail
registry=ghcr.io/kuronekoli/codepilot-publisher
cache_ref="$registry:buildcache-linux-amd64"
commit="$(git rev-parse HEAD)"
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || exit 2
fingerprint="$(node scripts/publisher-build-fingerprint.mjs "$commit")"
[[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || exit 2
tag="$registry:fp-$fingerprint"
rebuilt=false
error_file="$(mktemp)"
trap 'rm -f "$error_file"' EXIT
if docker buildx imagetools inspect "$tag" >/dev/null 2>"$error_file"; then
  echo "Existing Publisher fingerprint image found; skipping Docker build."
elif { grep -Eiq 'manifest unknown|no such manifest|manifest.*not found|not found: manifest' "$error_file" || grep -Fq "$tag: not found" "$error_file"; } &&
     ! grep -Eiq 'unauthori[sz]ed|denied|forbidden|timeout|connection refused|TLS|429|5[0-9][0-9] Bad' "$error_file"; then
  # Initialize a persistent registry-cache builder only after a confirmed miss.
  docker buildx create --name publisher-builder --driver docker-container --use
  docker buildx inspect --bootstrap
  docker buildx build --pull --platform linux/amd64 -f Dockerfile.publisher \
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
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "Invalid Publisher registry digest" >&2; exit 1; }
image="$registry@$digest"
docker pull "$image"
revision="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$image")"
actual_fp="$(docker image inspect --format '{{ index .Config.Labels "io.codepilot.publisher.build-fingerprint" }}' "$image")"
[[ "$revision" =~ ^[a-f0-9]{40}$ && "$actual_fp" == "$fingerprint" ]] || { echo "Unexpected Publisher image metadata" >&2; exit 1; }
bash scripts/publisher-image-smoke.sh "$image"
printf 'image=%s\nrevision=%s\nfingerprint=%s\nrebuilt=%s\n' "$image" "$revision" "$fingerprint" "$rebuilt" >> "${GITHUB_OUTPUT:?}"
printf '### Firebase Publisher Image\n- Rebuilt: %s\n- Fingerprint: `%s`\n- Image revision: `%s`\n- Digest: `%s`\n' "$rebuilt" "$fingerprint" "$revision" "$digest" >> "${GITHUB_STEP_SUMMARY:?}"
