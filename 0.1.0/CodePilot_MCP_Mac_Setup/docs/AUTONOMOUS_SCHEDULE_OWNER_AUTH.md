# Autonomous Schedule Owner Authorization

The schedule MCP tools reuse the OS user's previously provisioned Owner SSH identity (automatic-runtime-update.json) and require the existing Global Full Trust grant plus explicit Owner opt-in. The Coordinator admin credential remains in the VPS container. The new helper admits only fixed schedule GET/create/edit/control/tick paths and delegates all policy, revision, idempotency and publication checks to the existing Coordinator API.

## Owner provisioning and release order

1. Build and deploy the reviewed Coordinator image using the existing approved CI/deployment lifecycle. The new native helper must be present in the deployed image.
2. As the existing authorized VPS Owner, run `sudo bash scripts/install-coordinator-schedule-owner.sh` from the reviewed release source. The installer requires the compatible image and does not edit sudoers or SSH identities. Do not grant this helper to CI deployment or worker accounts.
3. Update Windows/macOS through the existing approved runtime release and Auto Update mechanism.
4. On each device, run `node scripts/provision-autonomous-schedule-owner.mjs --enable` from the updated release. It verifies the authenticated schedule status over the existing Owner SSH identity and writes only a non-secret opt-in marker in the existing OS user configuration directory. It does not read or copy the Coordinator admin token. The marker is read at tool-call time and is independent of release directories/config.json, so normal restart, update, reinstall preserving the user configuration directory, and rollback to a version unaware of this feature do not invalidate the normal runtime configuration. A changed SSH target or identity path requires re-provisioning.
5. Verify `autonomous_schedule_status` via each connected MCP, with no trigger_tick. Only after successful status readback and existing publication gates, verify create/edit/control with a separately authorized schedule.

To revoke the device's opt-in, run the same provision script with `--disable`. The owner may also uninstall the fixed VPS helper using the authorized owner procedure. Neither action changes existing schedules. No token is stored on the devices or in Git by this flow. Existing explicit direct admin-token configuration remains supported for synthetic/integration tests and legacy authorized installations.
