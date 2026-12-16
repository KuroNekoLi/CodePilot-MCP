# Windows Owner Recovery CLI

Formal owner-supervised recovery procedure for interrupted Windows deployments, residual `MUTATING` supervisor locks, and unclosed Maintenance V2 worker sessions.

## Design & Security Boundaries

- **Existing authority & credentials only**: Reuses `ownerAdminRequest` (existing strict-host SSH + `sudo -n /usr/local/sbin/codepilot-coordinator-maintenance-v2`), `reconcileDeploymentJournal`, `worker-deployment-guard.mjs` (`bbc-worker` credential), and Maintenance V2 state transitions (`takeover`, `begin-rollback`, `verify-deploy`, `recover`, `complete`). No new credentials, endpoints, or bypasses are introduced.
- **Fail closed**: Refuses execution (`BLOCKED`) whenever central `GLOBAL` maintenance is active, active worker leases/publisher remain, any updater process or lock owner PID is alive, `owner.json` probe fails, symlink/junction or `reclaim.json` or legacy `windows-update.lock` or unresolved `cutover-worker-v2.json` is present, worker round-trip fails when needed, or local runtime/pins disagree with central state.
- **No forged evidence or premature cleanup**: Local journals and locks are archived to `%APPDATA%\CodePilotMCP\owner-recovery-<uuid>\` **only after** central Maintenance V2 reaches terminal state (`ROLLED_BACK`, `CANCELLED`, or `COMPLETED`), central readback confirms `OPEN` admission with zero active leases, and local runtime + pins pass readback verification.
- **Independent Owner Terminal required for mutations**: `--execute` refuses non-Windows hosts and non-TTY shells (`RECOVERY_REQUIRES_INDEPENDENT_OWNER_TERMINAL`), requires exact `--plan` + `--plan-digest` matching `--check`, disables `CodePilotMCP-AutoRuntimeV2` during recovery (re-enabling it only if archival finishes cleanly), and prompts for `RECOVER <confirm_code>`.

## Supported Recovery Plans

| Plan | Central State | Local State | Behavior |
|---|---|---|---|
| `VERIFIED_ROLLBACK` | Active `WORKER` `DEPLOY` session (`DEPLOYING`/`VERIFYING`/`ROLLING_BACK`/`RECOVERY_REQUIRED`) with `INTENT` or install receipt | Healthy runtime & both pins on `previous_revision`, dead updater PID | `request-recovery` (if fresh) -> `takeover` -> `begin-rollback` -> verify runtime + worker round-trip -> `verify-deploy(ROLLBACK_VERIFIED)` -> `complete` (`ROLLED_BACK`) -> archive lock & journal |
| `CANCEL_UNSTARTED` | Active `WORKER` session (`MANUAL`, or `DEPLOY` with `evidence_present === false`, no install receipt, not `DEPLOYING`/`VERIFYING`/`ROLLING_BACK`) | Healthy runtime & pins on `previous_revision`, dead updater PID | `request-recovery` (if fresh) -> `takeover` -> `recover(CANCEL_UNSTARTED)` (`CANCELLED`) -> archive lock & journal |
| `COMPLETE_VERIFIED_TARGET` | Active `WORKER` `DEPLOY` session (`DEPLOYING`/`VERIFYING`/`RECOVERY_REQUIRED`) | Healthy runtime on `target_revision`, pins on `target_revision` or `previous_revision`, dead updater PID | `request-recovery` (if fresh) -> `takeover` -> `recover(VERIFY_TARGET)` -> align lagging pins (with `.before-*` backup) -> verify runtime + worker round-trip -> `verify-deploy(VERIFIED)` -> `complete` (`COMPLETED`) -> update supervisor LKG -> archive lock & journal |
| `ARCHIVE_TERMINAL_ARTIFACTS` | No active `WORKER` session (`OPEN`), reconciled session is `ROLLED_BACK` / `CANCELLED` / `COMPLETED` / unstarted `NOT_FOUND` | Healthy runtime & pins match expected revision, residual `MUTATING` lock and/or non-clean journal (`ROLLED_BACK`, `CANCELLED`, `RECOVERY_REQUIRED`, `BEGIN_REQUESTED`, etc.) | Zero central mutations; re-verify central `OPEN` + local runtime + pins -> archive residual lock & journal |
| `NO_RECOVERY_NEEDED` | No active `WORKER` session (`OPEN`) | Healthy runtime & pins aligned, no residual locks or unarchived non-clean journal | Read-only exit (`executable: false`) |
| `BLOCKED` | Any conflict, active lease, global barrier, version mismatch, or corrupt artifact | Any discrepancy or live updater | Read-only exit with explicit `blockers[]` (`executable: false`) |

## Owner SOP

### 1. Read-only preflight (`--check`)

Run from an up-to-date checkout or approved release root (can be run via `node scripts/windows-owner-recovery.mjs --check` or `node scripts/codepilot.mjs recover-windows --check`):

```powershell
node scripts/windows-owner-recovery.mjs --check
```

Inspect the JSON output:
- Confirm `mutation_performed` is `false`.
- Review `device_id`, `central.status`, `central.reconcile`, `local.runtime`, `local.pins`, `local.lock`, `plan.kind`, `plan.expected_revision`, `plan.artifacts_to_archive`, and `plan.blockers`.
- Copy `plan.recommended_command` only if `plan.executable === true`.

### 2. Execute recovery (`--execute`) in an independent Windows Owner Terminal

Open a normal interactive PowerShell / Windows Terminal (not a non-TTY automation shell) and run the exact command printed in `plan.recommended_command`:

```powershell
node scripts/windows-owner-recovery.mjs --execute --plan <PLAN_KIND> --plan-digest <64_HEX_DIGEST>
```

Review the summary printed to stderr and type `RECOVER <12_char_confirm_code>` when prompted.

### 3. Archive layout & post-recovery verification

Successful execution creates `%APPDATA%\CodePilotMCP\owner-recovery-<uuid>\` containing:
- `recovery-receipt.json` (recovery ID, plan kind/digest, central session ID & terminal state, executed idempotency actions, archived artifacts, expected revision)
- Archived residual files (e.g., `maintenance-deployment-v2.json`, `automatic-runtime-update.lock`, `release-cutover.lock`)

Verify post-recovery status:
1. Run `node scripts/windows-owner-recovery.mjs --check` and confirm `plan.kind === "NO_RECOVERY_NEEDED"`.
2. Confirm `CodePilotMCP-AutoRuntimeV2` is enabled/Ready (`Get-ScheduledTask -TaskName CodePilotMCP-AutoRuntimeV2`).
3. Wait for the next 60-second supervisor cycle (or inspect `%APPDATA%\CodePilotMCP\runtime-auto-update-status.json`) to confirm Auto Update advances cleanly to the latest `refs/heads/runtime-approved-v2` commit.
