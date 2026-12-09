# Mac Release Lifecycle V2

A release cutover is a single synchronous invocation, not a persistent LaunchAgent.
Never create a com.codepilot.release.<sha> service, and never apply KeepAlive to a
cutover. The existing tunnel-client runtime alias/profile remain stable across releases.
Long-lived Tunnel/Coordinator forwarding services are not cutover jobs.

## Deployment contract

1. Use an independent, supervised Mac owner process (Terminal or an already authorized
   independent SSH session). Do not execute the cutover as a legacy LaunchAgent or from
   the MCP connection that will itself be stopped. Build from a clean, immutable Git
   worktree named by the exact commit SHA or its unique 7+ character prefix. Do not
   modify its source or artifacts after deployment.
2. Ensure unified launcher setup/config and the OS runtime key already exist. Preserve
   the configured data directory, alias, profile and Tunnel ID across releases.
3. In Coordinator mode, the authorized Coordinator administrator enters maintenance,
   waits for the authoritative admin drain status to be drained (including publisher and
   discovery leases), and resolves any remaining RUNNING jobs. The local Mac operator
   also enters BBC maintenance and waits for the local drain status. Neither maintenance
   mode is exited by the launcher; no admin permission is inferred from local trust.
4. From the staged release's package directory, run:
   ```sh
   node scripts/codepilot.mjs update --bbc-drain-generation LOCAL_GENERATION_UUID
   ```
   The update-macos.sh wrapper routes here too. The old connect-macos.sh --update does not; do not use it for deployment. No launchd
   cutover job is installed. A per-user atomic lock rejects concurrent updates.
   Only exact legacy com.codepilot.release.<7-40 lowercase hex chars> or
   com.codepilot.gateway.cutover.<7-40 lowercase hex chars> labels
   in the current GUI domain or matching user LaunchAgents plist files are disabled.
   Matching regular plist files are verified by their internal Label then quarantined
   under the user CodePilotMCP application support directory. Stable services and
   system domains are not touched. If cleanup cannot be verified, stop the deployment.
5. Before cleanup the launcher verifies central maintenance and zero RUNNING jobs /
   active worker leases using the existing authenticated read-only Coordinator client,
   then reserves the local BBC deployment generation. It rechecks central state after
   cleanup. Explicit legacy mode uses the local reservation only. Missing configuration,
   unknown status or an unhealthy/mismatched new runtime fail closed. Central maintenance
   must be held by the administrator throughout the operation.
6. If the healthy runtime already has the same Tunnel ID, alias and exact target
   command for the immutable release, skip build and restart. Otherwise stage the
   build before stopping and reconnect once, verifying exact target identity and
   readiness before releasing the local reservation. The launcher does not retry
   automatically. The operator verifies sustained MCP hello/health and zero repeating
   launchd jobs, then exits maintenance using the matching generations.

## Failure recovery

An interrupted process may leave release-cutover.lock in the user's CodePilotMCP
config directory. Never remove a lock or release a BBC reservation until the
independent operator has verified that the owning deployment is no longer running
and the actual target and leases are safe. Failed cleanup/reconnect/identity checks
retain the local reservation once acquired. Inspect and reconcile it with the
existing bbc-drain-control.mjs release command only after verifying safety.
Restore quarantined plists only after reviewing them; never reload a KeepAlive
cutover. For rollback, use the same controlled process with the previous immutable
release (and a verified compatible launcher); do not blindly restart the current job.

## Scope and evidence

At base fa55723, the tracked repository has no producer of version-specific
com.codepilot.release.* LaunchAgents. The reported live job's creation source is
therefore still unverified. The supported update path now provides preventive
controls, but any external/ad hoc deployment producer must be located and retired
on Mac before production acceptance. The initial connect path is for initial
configuration/recovery, not a release-deployment mechanism. It refuses to replace a running runtime; use the guarded update instead. The legacy connect-macos.sh remains unchanged due to the currently deployed Git review scanner blocking its historical source; it bypasses the new launcher and must be retired separately. Use the unified launcher directly.

Windows launcher unit tests mock launchctl/plutil, filesystem, Tunnel status and
Coordinator drain. They do not attest native macOS launchd parsing, actual
Keychain, production central status, or Mac MCP round-trip. Phase 7 must verify
these with a safe drain and no live leases.

### Authoritative central Drain when leases expired

The worker listing can retain expired RUNNING rows until a future claim. Do not
change job status manually or temporarily reopen claims to clear those rows.
For an owner-authorized production cutover, supply the existing SSH target,
absolute identity path, and current central maintenance generation through
`CODEPILOT_RELEASE_DRAIN_SSH_TARGET`, `CODEPILOT_RELEASE_DRAIN_SSH_IDENTITY`,
and `CODEPILOT_RELEASE_DRAIN_GENERATION`. The launcher checks the existing
Coordinator Admin maintenance API over strict host-verified SSH before and
after local deployment reservation/legacy job cleanup. The Admin credential
stays in the existing Coordinator container. It requires matching maintenance
generations, zero live job/publisher/discovery leases, zero local worker leases,
and server-confirmed expiry accounting. Missing, unavailable, or inconsistent
admin evidence fails closed; without this optional SSH configuration the
original stricter zero RUNNING-row gate remains.

### Recovery receipt and self-update handoff

The independent owner Terminal uses the same guarded `update` entry point.
It writes an atomic, owner-private latest-attempt receipt in the existing
CodePilotMCP configuration directory. Inspect it without stopping the runtime:

```sh
node scripts/codepilot.mjs update-status
```

`RUNNING` means the attempt has started, not that its owner process is alive.
`LAUNCHER_VERIFIED` means the guarded launcher returned successfully (including
target verification and local reservation release); it does not attest a
remote MCP round-trip or permission to exit central maintenance.
`FAILED_REVIEW_REQUIRED`, an unfinished receipt, or a present release lock
requires independent operator reconciliation. Never delete the lock, release
a reservation, retry or exit maintenance based solely on the receipt.
The receipt contains target Git SHA, attempt ID, timestamps, owner PID and
local drain generation, never raw commands, output or credentials.
No background updater, KeepAlive cutover, automatic rollback or permission
escalation is installed by this change. MCP may prepare the release and read
the receipt after reconnection; the owner executes the cutover independently.

### One-shot Mac Terminal handoff

After preparing the immutable target release and independently confirming central
and local maintenance, MCP can create an owner-private one-time Terminal request:

```sh
node scripts/codepilot.mjs update-handoff --bbc-drain-generation LOCAL_GENERATION_UUID
```

Open the returned `.command` path in the owner's Terminal and type `UPDATE` only
while both maintenance barriers are held. The request consumes itself before
invoking the guarded update. Creating a request does not start deployment, enter
maintenance or grant admin authority. The existing launcher rechecks the drain
and release identity. Verify `update-status` and a fresh MCP hello afterwards.
If an admin SSH override is necessary, use the independent Terminal's existing
authorized configuration, not a generated credential or environment dump.
