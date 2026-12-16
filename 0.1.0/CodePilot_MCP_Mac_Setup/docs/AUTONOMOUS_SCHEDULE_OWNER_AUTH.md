# Autonomous Schedule Owner Authorization

Under CodePilot's **Single Owner Architecture** (see [UNIFIED_OWNER_AUTHORIZATION.md](UNIFIED_OWNER_AUTHORIZATION.md)), the `autonomous_schedule_*` MCP tools automatically reuse the OS user's existing **Global Full Trust** grant (`trust.sqlite3`) and persisted Owner SSH profile (`automatic-runtime-update.json` or `owner-authorization.json`). No separate `autonomous-schedule-owner.json` opt-in or manual VPS helper installation is required for an already-authorized Owner.

The Coordinator admin credential remains inside the VPS Coordinator container. The `schedule-admin` helper (`/usr/local/sbin/codepilot-coordinator-schedule-admin`) admits only fixed schedule GET/create/edit/control/tick paths and delegates all policy, revision, idempotency, and publication checks to the existing Coordinator API.

## Autonomous Lifecycle & Zero-Terminal Operation

1. **Image prerequisite**: The running production Coordinator container (`migration-workflow-coordinator-production`) must include `/app/dist/coordinator/schedule-native-admin.js` (deployed via the approved CI/CD pipeline).
2. **Automatic provisioning & verification**:
   - On first `autonomous_schedule_*` invocation, or via `owner_helper_manage` (`action="ensure"`, `helper="schedule-admin"`), or after Runtime Auto Update via `scripts/owner-helper-bootstrap.mjs`, CodePilot inspects `/usr/local/sbin/codepilot-coordinator-schedule-admin` over existing verified Owner SSH.
   - If missing or outdated, CodePilot atomically installs/upgrades it (`root:root`, `0755`, LF SHA-256 verified) and runs an authenticated schedule status probe (`GET /api/v1/admin/schedules`) before executing the schedule command.
   - If the container image does not yet include `/app/dist/coordinator/schedule-native-admin.js`, provisioning fails closed with `OWNER_HELPER_CONTAINER_UPGRADE_REQUIRED`.
3. **Persistence across updates/reinstalls**: Authority derives from Global Full Trust and `<configDir>` SSH configuration, so normal restarts, reinstalls preserving `<configDir>`, and Runtime Auto Updates retain valid schedule authorization.

## Scoping, Revocation & Fallback

- To revoke only `schedule-admin` without affecting `maintenance-v2` or Global Full Trust, call `owner_helper_manage` with `action="revoke_helper"`, `helper="schedule-admin"` (or run `node scripts/provision-autonomous-schedule-owner.mjs --disable`). Restore it with `action="restore_helper"`.
- Global revocation (`trust_manage` `revoke` or `emergency_stop`) immediately blocks all Owner helper operations.
- Legacy manual VPS installation (`scripts/install-coordinator-schedule-owner.sh` or `scripts/install-coordinator-owner-helpers.sh`) and explicit direct `AUTONOMOUS_COORDINATOR_URL` + `AUTONOMOUS_COORDINATOR_ADMIN_TOKEN` env configuration for synthetic/integration tests remain supported.
