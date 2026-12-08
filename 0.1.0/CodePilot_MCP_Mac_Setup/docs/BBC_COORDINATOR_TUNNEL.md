# BBC Coordinator macOS tunnel

Use the existing dedicated SSH identity and verified known_hosts entry. From the deployed CodePilot directory, run:

```sh
node scripts/bbc-coordinator-tunnel.mjs install user@vps /absolute/path/to/dedicated-key 18092
```

The LaunchAgent starts at user login, survives Gateway restarts and supervises a loopback-only SSH forward. It reuses an existing ready forward without killing it. If that unmanaged forward is unhealthy and still occupies the port, the supervisor does not terminate it; inspect the port owner manually. Owned SSH children are replaced after failed readiness checks. Retries use bounded backoff. The agent does not require root, does not start before login, and installs a stable supervisor copy under Application Support/CodePilotMCP, and stores no key contents or Worker token in the plist. A true pre-login boot service needs separately authorized service-account/credential provisioning.

The Gateway startup check reports readiness to stderr; BBC requests still use the existing authenticated central client and fail closed when the Coordinator is unavailable. Keep BBC_WORKFLOW_REQUIRE_COORDINATOR=1 in production. Do not replay non-idempotent requests after transport errors; use the existing lease/fencing/idempotency contracts.

Check: launchctl print gui/$(id -u)/com.codepilot.bbc-coordinator-tunnel
Remove during a safe drain window: launchctl bootout gui/$(id -u)/com.codepilot.bbc-coordinator-tunnel, then remove the matching plist under ~/Library/LaunchAgents.


## First-run onboarding
Call BBC action=preflight before claiming. Use the common provisioning instructions in [Windows BBC Sync Guide](WINDOWS_BBC_SYNC_GUIDE.md), substituting macOS Keychain, the existing independent macOS SSH identity, and the LaunchAgent above. Configure the central URL, Worker ID, REQUIRE_COORDINATOR=1, absolute Artifact cache and actual local tool paths. Never transfer a Mac private key or token to another device. If unconfigured, the normal BBC workflow returns SETUP_REQUIRED rather than creating a local ledger. Native validation and model execution still require actual evidence.

Full Trust bootstrap and administrator-delegated enrollment use the same [cross-platform guide](WINDOWS_BBC_SYNC_GUIDE.md). Use a separate macOS Worker identity and Keychain. No shared admin credential is stored on the Worker.

## Phase 7.6 ??YouTube multi-source synchronization
Use the existing bbc_news_pipeline tool for YouTube learning synchronization.
The Coordinator serves the enabled channel list and discovery_policy; default
retention is 3 days and can be configured to 7 days without recompilation.
Use source_channel_id for a named source; do not override central lease rules.
The publisher caption route is eligible only after actual source and sampled
audio validation. See docs/BBC_PIPELINE_V3.md for the exact operations.
