#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

[[ "$EUID" -eq 0 ]] || { echo "Run this entrypoint through the approved root-owned CI command." >&2; exit 2; }
[[ "$#" -eq 0 ]] || { echo "Arguments are not accepted." >&2; exit 2; }

token=""
IFS= read -r token || [[ -n "$token" ]] || { echo "GHCR token is missing." >&2; exit 2; }
[[ "$token" =~ ^[A-Za-z0-9_]{20,255}$ ]] || { unset token; echo "GHCR token format is invalid." >&2; exit 2; }
config_dir=/root/.docker
install -d -o root -g root -m 0700 "$config_dir"
printf '%s\n' "$token" | DOCKER_CONFIG="$config_dir" docker login ghcr.io --username KuroNekoLi --password-stdin >/dev/null
unset token
chmod 0600 "$config_dir/config.json"
echo "GHCR read-only credential installed for the root Docker client."
