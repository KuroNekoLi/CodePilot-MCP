#!/usr/bin/env bash
set -Eeuo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/sudo" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$CAPTURE_ARGS"
cat > "$CAPTURE_STDIN"
MOCK
chmod +x "$tmp/sudo"
valid_commit=0123456789abcdef0123456789abcdef01234567
valid_image=ghcr.io/kuronekoli/codepilot-coordinator@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
valid_fingerprint=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
publisher_image=ghcr.io/kuronekoli/codepilot-publisher@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789
export PATH="$tmp:$PATH" CAPTURE_ARGS="$tmp/captured" CAPTURE_STDIN="$tmp/captured-stdin"
SSH_ORIGINAL_COMMAND="deploy $valid_commit $valid_image $valid_commit $valid_fingerprint" bash "$root/codepilot-coordinator-ci-command.sh"
grep -Fx -- "-n /usr/local/sbin/codepilot-coordinator-deploy $valid_commit /tmp/codepilot-coordinator-$valid_commit $valid_image $valid_commit $valid_fingerprint" "$CAPTURE_ARGS" >/dev/null
SSH_ORIGINAL_COMMAND="publisher-deploy $valid_commit $publisher_image $valid_commit $valid_fingerprint" bash "$root/codepilot-coordinator-ci-command.sh"
grep -Fx -- "-n /usr/local/sbin/codepilot-publisher-deploy $valid_commit $publisher_image $valid_commit $valid_fingerprint" "$CAPTURE_ARGS" >/dev/null
printf '%s\n' "token-test-sentinel" > "$tmp/token-input"
printf '%s\n' "token-test-sentinel" | SSH_ORIGINAL_COMMAND="ghcr-login" bash "$root/codepilot-coordinator-ci-command.sh" > "$tmp/login-stdout"
grep -Fx -- "-n /usr/local/sbin/codepilot-coordinator-ghcr-login" "$CAPTURE_ARGS" >/dev/null
cmp -s "$tmp/token-input" "$tmp/captured-stdin" || { echo "GHCR login stdin was not forwarded" >&2; exit 1; }
[[ ! -s "$tmp/login-stdout" ]] || { echo "GHCR login token path emitted unexpected stdout" >&2; exit 1; }
if SSH_ORIGINAL_COMMAND="ghcr-login extra" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "GHCR login command with arguments unexpectedly accepted" >&2; exit 1
fi
if SSH_ORIGINAL_COMMAND="bash -c id" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "Arbitrary SSH command unexpectedly accepted" >&2; exit 1
fi
if SSH_ORIGINAL_COMMAND="publisher-deploy $valid_commit $publisher_image $valid_commit $valid_fingerprint; id" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "Publisher command injection unexpectedly accepted" >&2; exit 1
fi
if SSH_ORIGINAL_COMMAND="deploy $valid_commit $valid_image $valid_commit $valid_fingerprint; id" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
  echo "Command injection unexpectedly accepted" >&2; exit 1
fi
SSH_ORIGINAL_COMMAND="runtime-readback $valid_commit $valid_fingerprint $valid_fingerprint" bash "$root/codepilot-coordinator-ci-command.sh"
grep -Fx -- "-n /usr/local/sbin/codepilot-runtime-service-readback $valid_commit $valid_fingerprint $valid_fingerprint" "$CAPTURE_ARGS" >/dev/null
for invalid in "runtime-readback" "runtime-readback $valid_commit $valid_fingerprint $valid_fingerprint extra" "runtime-readback $valid_commit bad $valid_fingerprint" "runtime-readback $valid_commit $valid_fingerprint $valid_fingerprint; id"; do
  if SSH_ORIGINAL_COMMAND="$invalid" bash "$root/codepilot-coordinator-ci-command.sh" >/dev/null 2>&1; then
    echo "Invalid Runtime readback command unexpectedly accepted" >&2; exit 1
  fi
done
echo "CI SSH command boundary checks passed."
