# Remote Owner Signer — native owner build target

Open RemoteOwnerSigner.xcodeproj in Xcode. The Release target intentionally leaves DEVELOPMENT_TEAM unset. The owner chooses the authorized Apple Developer team in Signing & Capabilities and obtains a valid macOS provisioning profile for the bundle ID and dedicated Keychain access group. Use only the team's authorized signing identity; do not disable entitlement validation, use ad-hoc signing, or introduce a software-key fallback.

The Release target enables Hardened Runtime. The app requires the actual signed application identifier and the exact dedicated Keychain group, and rejects debugger-enabled entitlements. A successful unsigned build proves only compilation and packaging. The native app cannot be enrolled until the signed artifact and embedded provisioning profile have been verified and an independent host trust policy is established. Do not run an unsigned candidate against a real challenge. The existing Owner enrollment, certificate delivery, scoped host authority, and production acceptance gates remain in force.

This target has no credentials, team ID, embedded provisioning profile, key, or approval artifact in Git. The owner must initiate native account/profile authorization when required. No automatic provisioning or production signing is invoked by CI.
