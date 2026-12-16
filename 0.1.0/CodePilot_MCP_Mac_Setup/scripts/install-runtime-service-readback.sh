#!/usr/bin/env bash
set -Eeuo pipefail
# Owner-only upgrade of an already provisioned fixed CI identity.
[[ "$EUID" -eq 0 && "$#" -eq 0 ]] || { echo "OWNER_NATIVE_INSTALL_REQUIRED" >&2; exit 2; }
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
dispatcher=/usr/local/sbin/codepilot-coordinator-ci-command
helper=/usr/local/sbin/codepilot-runtime-service-readback
sudoers=/etc/sudoers.d/codepilot-runtime-service-readback
legacy_sudoers=/etc/sudoers.d/codepilot-coordinator-deploy
lock=/run/lock/codepilot-coordinator-production-deploy.lock
old_hash=d2359c2ec7f9c46e0ac1e9764f01e94de69687de7b1a8d6e0db8144dc3186930
getent passwd codepilot-deploy >/dev/null
for f in "$dispatcher" "$legacy_sudoers" "$lock"; do
  [[ -f "$f" && ! -L "$f" && "$(stat -c %u "$f")" == 0 ]] || { echo "EXISTING_CI_IDENTITY_UNVERIFIED" >&2; exit 1; }
done
exec 9<"$lock"
flock -n 9 || { echo "PRODUCTION_DEPLOYMENT_ACTIVE" >&2; exit 1; }
visudo -cf "$legacy_sudoers" >/dev/null
hash() { sha256sum "$1" | cut -d ' ' -f 1; }
new_dispatcher="$root/codepilot-coordinator-ci-command.sh"
new_helper="$root/runtime-service-readback.py"
current="$(hash "$dispatcher")"
[[ "$current" == "$old_hash" || "$current" == "$(hash "$new_dispatcher")" ]] || { echo "CI_DISPATCHER_VERSION_UNVERIFIED" >&2; exit 1; }
bash -n "$new_dispatcher"
python3 -B -c 'import sys; p=sys.argv[1]; compile(open(p,encoding="utf-8").read(),p,"exec")' "$new_helper"
if [[ -e "$helper" || -L "$helper" ]]; then
  [[ -f "$helper" && ! -L "$helper" && "$(stat -c %u "$helper")" == 0 && "$(hash "$helper")" == "$(hash "$new_helper")" ]] || { echo "READBACK_HELPER_VERSION_UNVERIFIED" >&2; exit 1; }
fi
temp_helper="$(mktemp /usr/local/sbin/.codepilot-readback.XXXXXXXX)"
temp_dispatcher="$(mktemp /usr/local/sbin/.codepilot-ci-command.XXXXXXXX)"
temp_sudoers="$(mktemp /etc/sudoers.d/.codepilot-readback.XXXXXXXX)"
trap 'rm -f "$temp_helper" "$temp_dispatcher" "$temp_sudoers"' EXIT
printf '%s\n' 'codepilot-deploy ALL=(root) NOPASSWD: /usr/local/sbin/codepilot-runtime-service-readback *' > "$temp_sudoers"
chown root:root "$temp_sudoers"
chmod 0440 "$temp_sudoers"
visudo -cf "$temp_sudoers" >/dev/null
if [[ -e "$sudoers" || -L "$sudoers" ]]; then
  [[ -f "$sudoers" && ! -L "$sudoers" && "$(stat -c %u "$sudoers")" == 0 ]] && cmp -s "$sudoers" "$temp_sudoers" || { echo "READBACK_SUDO_POLICY_UNVERIFIED" >&2; exit 1; }
fi
install -o root -g root -m 0755 "$new_helper" "$temp_helper"
install -o root -g root -m 0755 "$new_dispatcher" "$temp_dispatcher"
# Dispatcher last: a partial installation cannot activate the new SSH operation.
mv -T "$temp_helper" "$helper"
mv -T "$temp_sudoers" "$sudoers"
mv -T "$temp_dispatcher" "$dispatcher"
echo "RUNTIME_SERVICE_READBACK_INSTALLED"
