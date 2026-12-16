# Maintenance V2 Phase 6 - gated release and automatic runtime updates

No production deployment until the candidate CI image is verified and both native owner paths pass.
- Feature branch pushes may publish a candidate immutable GHCR digest and candidate receipt only; deploy and approval jobs are main-only and separately gated.
- After the initial owner-supervised V3-to-V4 cutover, enable COORDINATOR_MAINTENANCE_V2_CUTOVER_COMPLETE. CI must verify actual deployment and only then, if CODEPILOT_RUNTIME_AUTO_UPDATE_ENABLED=true, advance refs/heads/runtime-approved-v2 using a non-force push. Protect this ref from unauthorized writers; repository write access is the release trust boundary, not a cryptographic signature. The candidate receipt is never an update approval.
- Stable per-user updater scripts/runtime-auto-update.mjs queries only the fixed approval ref using existing Git authentication. It refuses unapproved, stale, ambiguous, non-descendant or dirty targets and incomplete maintenance journals. It stages an immutable checkout in the existing platform-specific store (Windows: ~/Documents/CodePilot-Releases/<sha7>; macOS: ~/Library/Application Support/CodePilotMCP/releases/<full-sha>), builds, then invokes update-v2-auto using the existing owner-configured admin SSH helper and scoped V2 supervisor. It never switches on a timer alone.
- Native configuration lives in CodePilotMCP/automatic-runtime-update.json, schema 1, enabled true, ssh_target and ssh_identity (absolute key path, not key content). Keep it owner-private (0600 on macOS; user-only ACL on Windows). Do not provision a new unrestricted admin credential. runtime-auto-pin.json is written after verified manual cutover/update. Existing Windows approved pin also advances. Initial cutover is manual/owner supervised, not a normal automatic update.
- Owner-only runtime-auto-update-install.mjs provisions a stable updater copy under the existing per-user configuration directory and either a user LaunchAgent with a distinct nonlegacy label or a least-privilege interactive Windows Scheduled Task, every 60 seconds. It requires verified current approval ref, healthy native target, central V2 OPEN, existing admin SSH and no recovery/host lock. No overwrite of existing scheduler files. Use absolute Node and script paths and native credential helpers; no stored password, elevated task or new sudo rule. Verify scheduler can use Git, Node/npm and existing strict-host SSH helper without prompts. Do not install until global cutover succeeds and current runtime/pin matches approved ref. Actual scheduler installation is a production acceptance task, not a completed feature test.
- First cutover prerequisites: verified immutable candidate image, actual old/native release identity on both hosts, strict host-verified admin SSH on both, old updater retirement, verified backup, actual global drain and Publisher reconciliation. Keep GLOBAL barrier closed through device cutover and actual evidence; if a device unavailable, defer only by explicit revocation and owner authorization. Do not enable the CI gates prematurely.
- Historical Mac admin SSH failure resolved by using the existing macOS Keychain via /usr/bin/ssh -o UseKeychain=yes; actual sudo and read-only readiness verified. No new key or privilege provisioned. The existing immutable store was found under the per-user CodePilotMCP releases directory.


## Actual Phase 6 candidate evidence
- Integrated all maintenance changes over remote main e2107c77a0344e3ca0570f5aa02e0e2147998264 in separate feat/maintenance-v2-release-candidate worktree, preserving original feat/maintenance-v2 and existing Oracle preflight/launcher tests.
- Full TypeScript, coordinator tests and coordinator production builds passed. Final selected regression 196 total: 182 passed, 14 skipped (real Oracle/Python/native integration fixtures), 0 failed/cancelled. Automatic update contracts 6/6 passed. Native scheduler XML generation tested only; no native scheduler registration or real auto update executed.
- Added macOS/Windows CI build and native regression matrix before image publication. Candidate-only branch publish cannot deploy or advance approved ref. GitHub Actions has NOT run for this candidate.
- Git stage preview blocked by GIT_SECRET_REVIEW_BLOCKED in scripts/codepilot.test.mjs. Original tracked fixture contains a credential-shaped literal; removed it in the candidate and verified replacement test. Current file source scan is clear, but diff scanner still blocks the historical removed literal. No scanner changes, no native commit bypass, no staging/commit/push. Resolve via legitimate repository secret-review policy before retrying.
- Mac SSH check using existing configured VPS identity returned Permission denied; release store absent. Windows existing SSH status readback healthy. Production image revision e2107c7, health ok/readiness ready, maintenance false, deployment lock free, zero running leases at observation. No production mutation.
- Remaining: reviewed commit/push, successful CI immutable image and both-platform CI, actual Mac owner SSH and immutable release preparation, V3-to-V4 global cutover, worker target readback, verified release approval branch, scheduler installation/real update acceptance, real new publication receipt. Neither automatic update gate nor deployment cutover gate enabled in this phase.


## P0 blocker resolution
- Mac VPS existing authorized public key accepted; native Apple SSH with UseKeychain=yes, BatchMode=yes, StrictHostKeyChecking=yes and IdentitiesOnly=yes successfully reached VPS, read schema V3 readiness and verified existing sudo -n. No credential extraction, key upload, permission modification or persistent OS configuration change.
- Updated ownerAdminRequest to use the native SSH executable and Keychain only on macOS. Fixed the automatic updater to reuse existing macOS full SHA release directory, and retained the existing Windows seven-character release convention.
- Verified actual Mac and Windows gateway process target, healthy/ready status, both existing release checkouts at 4be300223f8be73a889ab88f29a3931967207430, clean tracked trees, existing dist/index.js. No runtime restart.
- Targeted regression after changes: 24/24 passed (8 automatic update tests, 6 supervisor, 10 recovery). Git diff --check passed.
- VPS remains schema V3; new V2 admin helper is not installed. CI cutover and automatic update variables remain unset/unavailable. No production deployment.
- Git secret review is still the blocking release gate: source cleaned, historical deleted credential-shaped fixture in codepilot.test.mjs rejected by managed diff review. No scanner policy change or alternate Git commit path used. Requires authorized review of the precise historical fixture and safe cleanup via supported owner process, then CI, immutable digest and coordinated cutover.

## Windows P0: silent task and lock recovery

New Windows installations use the fixed GUI host `wscript.exe //B //NoLogo` and the bundled launcher, which runs the existing Node supervisor hidden, waits for it, and forwards its exit code. No change to the 60-second cadence, current user, least privilege, strict Git approval, SSH, or maintenance policy.

Windows supervisor locks record PID, OS process creation identity, generation UUID, and phase. A dead/reused PID in CHECKING or FINISHED with clean recovery journals may be archived and replaced. MUTATING, unknown owners, ambiguous probes, and reclaim contention fail closed. Legacy empty locks are not automatically recoverable.

**Existing installation:** first follow the normal approved immutable runtime release and owner cutover process. From the verified, approved release root, open an independent Windows Owner Terminal (not an MCP captured shell), verify no running updater or unfinished deployment, then run:

```powershell
node scripts/runtime-auto-update-install.mjs --repair-windows
# Only if the owner has reviewed an old empty lock:
node scripts/runtime-auto-update-install.mjs --repair-windows --recover-legacy-lock
```

Repair reuses the existing SSH configuration, verifies current pin, gateway target, approved ref and central OPEN, checks the exact legacy task identity/action/interval, disables the task only when quiescent, backs up the prior script/XML and optionally archives the explicitly reviewed legacy lock, replaces the stable updater, and switches the task action. If any step fails after disable, review the backup and state before enabling it. Do not run repair on an unapproved main checkout. Verify two consecutive scheduled observations and no terminal flash; check the local Owner UI's last recorded status. WSH/VBScript availability is a prerequisite on Windows; the actual launcher test exercises it.


## Owner-only Windows bootstrap recovery

If the stable bootstrap is older than the verified pinned runtime and blocks dispatch, the owner may recover it from an immutable checkout of the exact current runtime approval ref. The new checkout must be a descendant of the active pin. Use an independent Owner Terminal in that approved checkout and run node scripts/runtime-auto-update-install.mjs --recover-windows-bootstrap. The recovery verifies both releases, the active tunnel target, the original V3 task identity/action/triggers, central drain, recovery journals, and exact tracked bootstrap bytes. The existing backup and rollback path remains in effect. It does not advance either local pin; the existing automatic updater performs the subsequent version cutover under its normal guards. If any condition fails, retain the old service and stop for owner review. No new credentials or authorization bypass are introduced.

## Windows Owner Recovery CLI

For interrupted Windows deployments leaving a `MUTATING` supervisor lock (`automatic-runtime-update.lock`), unresolved `maintenance-deployment-v2.json` journal, or unclosed Maintenance V2 worker session, see [WINDOWS_OWNER_RECOVERY.md](WINDOWS_OWNER_RECOVERY.md) and run `node scripts/windows-owner-recovery.mjs --check` (or `node scripts/codepilot.mjs recover-windows --check`). Mutations (`--execute`) require an independent interactive Windows Owner Terminal, a verified plan digest, and explicit owner confirmation.
