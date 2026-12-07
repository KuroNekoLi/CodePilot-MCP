#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/sudo" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$CAPTURE_ARGS"
MOCK
chmod +x "$tmp/sudo"
valid_commit=0123456789abcdef0123456789abcdef01234567
valid_image=ghcr.io/kuronekoli/codepilot-coordinator@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
valid_fingerprint=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export PATH="$tmp:$PATH" CAPTURE_ARGS="$tmp/captured"
SSH_ORIGINAL_COMMAND="deploy $valid_commit $valid_image $valid_commit $valid_fingerprint" bash "$root/codepilot-coordinator-ci-command.sh"
grep -Fx -- "-n /usr/local/sbin/codepilot-coordinator-deploy $valid_commit /tmp/codepilot-coordinator-$valid_commit $valid_image $valid_commit $valid_fingerprint" "$CAPTURE_ARGS" >/dev/null
if SSH_ORIGINAL_COMMAND="bash -c id" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "Arbitrary SSH command unexpectedly accepted" >&2; exit 1
fi
if SSH_ORIGINAL_COMMAND="deploy $valid_commit $valid_image $valid_commit $valid_fingerprint; id" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "Command injection unexpectedly accepted" >&2; exit 1
fi
echo "CI SSH command boundary checks passed."
