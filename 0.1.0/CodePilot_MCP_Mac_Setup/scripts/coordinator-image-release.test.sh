#!/usr/bin/env bash
set -Eeuo pipefail
release="$(cd "$(dirname "$0")" && pwd)/coordinator-image-release.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/scripts"
cat > "$tmp/bin/git" <<'MOCK'
#!/usr/bin/env bash
printf '%040d\n' 1
MOCK
cat > "$tmp/bin/node" <<'MOCK'
#!/usr/bin/env bash
printf '%064d\n' 2
MOCK
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
echo "$*" >> "$MOCK_LOG"
case "$1 $2" in
  "buildx imagetools")
    if [[ "$MODE" == denied ]]; then echo 'unauthorized: denied' >&2; exit 1; fi
    if [[ "$MODE" == timeout ]]; then echo 'TLS handshake timeout' >&2; exit 1; fi
    if [[ "$MODE" == missing && ! -f "$MOCK_PUSHED" ]]; then echo "ERROR: $4: not found" >&2; exit 1; fi
    printf 'Name: test\nDigest: sha256:%064d\n' 3 ;;
  "build --pull") ;;
  "push ghcr.io/"*) touch "$MOCK_PUSHED" ;;
  "pull ghcr.io/"*) ;;
  "image inspect")
    if [[ "$*" == *org.opencontainers.image.revision* ]]; then printf '%040d\n' 1
    elif [[ "$MODE" == mismatch ]]; then printf '%064d\n' 9
    else printf '%064d\n' 2; fi ;;
  *) echo "Unexpected mock operation: $*" >&2; exit 2 ;;
esac
MOCK
cat > "$tmp/scripts/coordinator-image-smoke.sh" <<'MOCK'
#!/usr/bin/env bash
set -eu
echo "smoke $1" >> "$MOCK_LOG"
MOCK
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"
export MOCK_LOG="$tmp/log" MOCK_PUSHED="$tmp/pushed"
export GITHUB_OUTPUT="$tmp/output" GITHUB_STEP_SUMMARY="$tmp/summary"
cd "$tmp"
for MODE in hit missing denied timeout mismatch; do
  export MODE
  rm -f "$MOCK_PUSHED" "$MOCK_LOG" "$GITHUB_OUTPUT" "$GITHUB_STEP_SUMMARY"
  if [[ "$MODE" == hit || "$MODE" == missing ]]; then
    bash "$release"
    grep -q '^image=ghcr.io/kuronekoli/codepilot-coordinator@sha256:' "$GITHUB_OUTPUT"
    if [[ "$MODE" == hit ]]; then
      grep -q '^rebuilt=false$' "$GITHUB_OUTPUT"
      if grep -q '^build --pull' "$MOCK_LOG"; then echo "Unexpected build" >&2; exit 1; fi
      if grep -q '^push ' "$MOCK_LOG"; then echo "Unexpected push" >&2; exit 1; fi
    else
      grep -q '^rebuilt=true$' "$GITHUB_OUTPUT"
      grep -q '^build --pull' "$MOCK_LOG"
      grep -q '^push ' "$MOCK_LOG"
      [[ "$(grep -n '^smoke ' "$MOCK_LOG" | head -1 | cut -d: -f1)" -lt "$(grep -n '^push ' "$MOCK_LOG" | cut -d: -f1)" ]]
    fi
  else
    if bash "$release"; then echo "Expected failure: $MODE" >&2; exit 1; fi
    if grep -q '^build --pull' "$MOCK_LOG"; then echo "Unexpected build" >&2; exit 1; fi
    if grep -q '^push ' "$MOCK_LOG"; then echo "Unexpected push" >&2; exit 1; fi
    [[ ! -e "$GITHUB_OUTPUT" ]]
  fi
  echo "PASS registry scenario: $MODE"
done
