#!/usr/bin/env bash
set -Eeuo pipefail
printf 'Store your Postman API key in macOS Keychain for CodePilot.\n'
printf 'Enter it only at the system password prompt below; do not paste it into chat.\n'
# Keep -w last: security prompts interactively instead of receiving a secret in argv.
security add-generic-password -U -a "$(id -un)" -s CodePilot-MCP-Postman -l 'CodePilot MCP Postman API key' -w
printf 'Postman credential stored in macOS Keychain. Reconnect CodePilot when ready.\n'
