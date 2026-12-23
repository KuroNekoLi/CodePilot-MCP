# Unified Single-Owner Authorization & Autonomous Helper Provisioning

## Single Owner Architecture

CodePilot MCP operates under a **Single Owner Architecture**: the same Owner manages Windows, macOS, the production VPS, and CodePilot MCP. Once the Owner completes native local authorization (**Global Full Trust** in `trust.sqlite3`) and configures an Owner SSH profile (`automatic-runtime-update.json` or `owner-authorization.json`), CodePilot MCP reuses that unified authority across Maintenance V2, Schedule Admin, and future allowlisted Owner helpers without requiring repeated interactive setup or manual VPS terminal work.

## Persisted Authority & Survival Across Updates

1. **Global Full Trust (`<CODEPILOT_DATA_DIR>/trust/trust.sqlite3`)**
   - Bound to OS device and user identity; survives restarts, reinstalls, and Runtime Auto Updates.
   - Emergency Stop (`trust_manage` `emergency_stop`) or Revoke (`trust_manage` `revoke`) immediately terminates Owner helper authorization.
2. **Persisted SSH Profile (`<configDir>/automatic-runtime-update.json` and optional `<configDir>/owner-authorization.json`)**
   - Stored per-OS-user (`%APPDATA%\CodePilotMCP` on Windows, `~/Library/Application Support/CodePilotMCP` on macOS) with owner-private permissions.
   - Contains only the SSH destination (`user@host`), private key path (`ssh_identity`), and optional per-helper revocation list (`revoked_helpers`). Private keys, passwords, and Coordinator Admin tokens are never copied into config files or MCP responses.
   - Because both files live outside release directories, normal Runtime Auto Updates (`runtime-auto-update.mjs`), reinstalls preserving `<configDir>`, and restarts retain valid authorization.

## Helper Isolation & Closed Allowlist

`src/trust/owner-helpers.ts` enforces a closed allowlist of VPS helpers:

| Helper ID | Remote Path | Container Entrypoint | Request Validation |
|---|---|---|---|
| `maintenance-v2` | `/usr/local/sbin/codepilot-coordinator-maintenance-v2` | `/app/dist/coordinator/maintenance-native-admin.js` | `validateNativeRequest` (`/api/v2/maintenance/*` only) |
| `schedule-admin` | `/usr/local/sbin/codepilot-coordinator-schedule-admin` | `/app/dist/coordinator/schedule-native-admin.js` | `validateScheduleAdminRequest` (`/api/v1/admin/schedules*` only) |

- Each helper validates its own request shape before SSH is invoked.
- The `maintenance-v2` helper cannot call schedule endpoints, and the `schedule-admin` helper cannot call maintenance endpoints.
- Non-allowlisted remote paths fail closed with `OWNER_OPERATION_OUT_OF_SCOPE`.
- Each helper can be individually revoked/restored via `owner_helper_manage` without affecting the other helper.

## Autonomous Install, Upgrade & Verification

When an authorized Chat command invokes `owner_helper_manage`, `vps_maintenance_admin`, or `autonomous_schedule_*`:

1. `resolveOwnerAuthority` verifies active Global Full Trust, persisted SSH target/identity file, and that the target helper is not revoked.
2. On first use (or when `owner_helper_manage` `action="ensure"` is called, or after Auto Update via `scripts/owner-helper-bootstrap.mjs`):
   - Inspects the remote helper file (`root:root`, `0755`, regular non-symlink file, SHA-256) and verifies the Coordinator container already has the matching JS entrypoint (`container_ready`).
   - If the Coordinator container lacks the entrypoint, fails closed with `OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED`.
   - If missing or outdated, atomically stages and installs the canonical LF-normalized script with SHA-256 verification and `bash -n` syntax check, without touching `/etc/sudoers*` or `~/.ssh/authorized_keys`.
   - Immediately runs an authenticated read-only probe (`verifyOwnerHelper`) before returning `READY`.
3. Every inspect, provision, verify, invoke, revoke, restore, and SSH-bind operation is recorded in `central_trust_audit` under domain `owner_ops` (metadata-only; zero secrets).

## Chat-Driven Tools

- `owner_authority_status`: inspect unified Global Full Trust status, SSH profile metadata, per-helper authorization, and optional remote helper state (`check_remote: true`).
- `owner_helper_manage`: autonomously `ensure`, `verify`, `revoke_helper`, `restore_helper`, or `bind_ssh_profile`.
- `vps_maintenance_admin`: operate Maintenance V2 (`/api/v2/maintenance/*`) directly from Chat.
- `vps_connect`: verify native OpenSSH connectivity; under active Global Full Trust, omitting `identity_file` automatically reuses the persisted Owner SSH identity when the target matches `ssh_target` (defaulting `user` from `ssh_target` when omitted and port is unset or 22).
- `vps_coordinator_status`: read Coordinator deployment status; reuses unified Owner authority automatically when `project_id` and `host` are omitted, and reuses the persisted Owner SSH identity on explicit-project calls when the target matches `ssh_target` and `identity_file` is omitted.
- `autonomous_schedule_*`: manage dynamic schedules via unified Owner authority with automatic `schedule-admin` helper provisioning.
