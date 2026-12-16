#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$EUID" -ne 0 ]]; then echo "Run this installer as root." >&2; exit 2; fi
public_key="${1:-}"
[[ "$public_key" =~ ^ssh-ed25519[[:space:]]+[A-Za-z0-9+/=]+([[:space:]]+[A-Za-z0-9._@-]+)?$ ]] || {
  echo "Pass one dedicated ssh-ed25519 public key as the only argument." >&2; exit 2;
}
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
deploy_source="$script_dir/deploy-coordinator-production.sh"
command_source="$script_dir/codepilot-coordinator-ci-command.sh"
ghcr_login_source="$script_dir/configure-coordinator-ghcr-auth.sh"
state_source="$script_dir/coordinator-deployment-state.sh"
publisher_deploy_source="$script_dir/deploy-publisher-production.sh"
publisher_supervisor_source="$script_dir/publisher-deployment-v2.py"
runtime_readback_source="$script_dir/runtime-service-readback.py"
[[ -f "$runtime_readback_source" ]] || { echo "Runtime readback helper is missing." >&2; exit 1; }
[[ -f "$deploy_source" && -f "$command_source" && -f "$ghcr_login_source" && -f "$state_source" && -f "$publisher_deploy_source" && -f "$publisher_supervisor_source" ]] || { echo "Deployment scripts are missing." >&2; exit 1; }

install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0644 "$state_source" /usr/local/libexec/codepilot-coordinator-deployment-state.sh
install -o root -g root -m 0755 "$runtime_readback_source" /usr/local/sbin/codepilot-runtime-service-readback
install -o root -g root -m 0755 "$command_source" /usr/local/sbin/codepilot-coordinator-ci-command
install -o root -g root -m 0755 "$ghcr_login_source" /usr/local/sbin/codepilot-coordinator-ghcr-login
install -o root -g root -m 0644 "$script_dir/coordinator-image-retention.py" /usr/local/libexec/codepilot-coordinator-image-retention.py
install -o root -g root -m 0644 "$script_dir/backup-coordinator-incremental.py" /usr/local/libexec/codepilot-coordinator-incremental-backup.py
install -o root -g root -m 0644 "$script_dir/coordinator-deployment-v2.py" /usr/local/libexec/codepilot-coordinator-deployment-v2.py
install -o root -g root -m 0755 "$script_dir/coordinator-maintenance-v2-admin.sh" /usr/local/sbin/codepilot-coordinator-maintenance-v2
install -o root -g root -m 0755 "$deploy_source" /usr/local/sbin/codepilot-coordinator-deploy
install -o root -g root -m 0644 "$publisher_supervisor_source" /usr/local/libexec/codepilot-publisher-deployment-v2.py
install -o root -g root -m 0755 "$publisher_deploy_source" /usr/local/sbin/codepilot-publisher-deploy
if ! getent passwd codepilot-deploy >/dev/null; then
  useradd --system --create-home --home-dir /var/lib/codepilot-deploy --shell /bin/sh codepilot-deploy
fi
install -d -o codepilot-deploy -g codepilot-deploy -m 0700 /var/lib/codepilot-deploy/.ssh
authorized_keys=/var/lib/codepilot-deploy/.ssh/authorized_keys
touch "$authorized_keys"
chown codepilot-deploy:codepilot-deploy "$authorized_keys"
chmod 0600 "$authorized_keys"
key_body="${public_key%% *} ${public_key#* }"
if ! grep -Fq -- "$key_body" "$authorized_keys"; then
  printf 'restrict,command="/usr/local/sbin/codepilot-coordinator-ci-command" %s\n' "$public_key" >> "$authorized_keys"
fi

sudoers=/etc/sudoers.d/codepilot-coordinator-deploy
printf 'codepilot-deploy ALL=(root) NOPASSWD: /usr/local/sbin/codepilot-coordinator-deploy *\ncodepilot-deploy ALL=(root) NOPASSWD: /usr/local/sbin/codepilot-publisher-deploy *\ncodepilot-deploy ALL=(root) NOPASSWD: /usr/local/sbin/codepilot-coordinator-ghcr-login ""\ncodepilot-deploy ALL=(root) NOPASSWD: /usr/local/sbin/codepilot-runtime-service-readback *\n' > "$sudoers"
chmod 0440 "$sudoers"
visudo -cf "$sudoers" >/dev/null
echo "Installed isolated CI deployment identity and fixed deployment entrypoint."
echo "The CI key is forced to the digest deployment command; shell, forwarding, PTY and agent access are disabled."
