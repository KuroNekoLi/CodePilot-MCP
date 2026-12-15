# Owner production activation V1

The existing Owner native installation and Maintenance V2 authorization remain required. The CLI never connects over SSH, installs privileges, provisions credentials, or grants a Worker an administrator token. Run on the VPS through the existing Owner native authorization entry. The fixed local entry is:

```text
/usr/local/libexec/codepilot-r2-owner-production-activation-v1/owner-production-activation.py
```

Install a reviewed release using the existing `install-projection-owner-activation.sh` Owner-native procedure and a new versioned release directory. Supply the reviewed scripts directory and full source commit. The installer verifies the bundled file manifest. Do not install over an active release directory. Existing access controls and scheduled Publisher state remain unchanged.

## Observe and plan

Run the entry with `status`. It executes the existing native validator with synthetic fixtures when configured. No production configuration is written. The Node entry `vps-host-deployment.mjs activation ...` forwards only to the fixed installed native entry when already running as root on Linux. Other hosts return the required native entry and arguments.

For a read-only plan, supply the actual installed bundle, SDK and independently reviewed pins, and the exact existing Windows Worker and content identity inputs. The title alone does not establish the production identity.

```text
owner-production-activation.py plan all --bundle <absolute-bundle> --dart-root <absolute-dart-sdk> --manifest-sha256 <sha256> --elp-revision <git-sha> --worker-id <existing-worker> --topic-id <topic> --title "Peru studies Antarctica" --revision <content-revision>
```

The other scopes are `native-bundle`, `projection-compatibility` and `original-canary`. The latter two require the four content arguments. Plans include a 15-minute expiry, configuration hashes, scoped differences, blockers and a content-bound Plan ID. Save the JSON with owner-only file permissions for review. Plan does not create a job, enter maintenance, change Firebase, or call a paid provider. The native bundle must match its manifest and contain no unreviewed files. The SDK and bundle must be protected from non-root writes. Container self-test verifies actual runtime access after mounting.

Legacy OFF is compatible with the unified private canary. An existing legacy CANARY can only be cancelled by the existing Projection Owner Activation entry when it matches the exact planned material. ON and foreign canaries require Owner review. No global promotion is performed.

## Apply and recover

After reviewing the plan and completing the existing Owner native authorization:

```text
owner-production-activation.py apply --plan-file <owner-only-plan.json> --apply
owner-production-activation.py verify --plan-file <owner-only-plan.json>
owner-production-activation.py recover --deployment-id <journal-deployment-id> --apply
```

Apply re-observes the plan, uses the existing GLOBAL lock, Safe Drain and Coordinator deployment supervisor for scoped configuration changes, and preserves unrelated containers and mounts. The existing supervisor records the receipt. Only an unambiguous journal for this adapter can be rolled back. A pending request or foreign session requires native review. Repeated completed activation returns the existing job. An ambiguous activation is reconciled through the read-only plan endpoint without an automatic retry.

## Publication

The assigned Worker processes the exact job through existing budget admission and artifact validation. The existing Publisher remains the only Firebase writer. Publishing requires actual owner-reviewed evidence. Once the job is ready, supply an owner-only JSON review file with exactly `job_id`, `material_id`, `release_id`, `manifest_sha256`, `category`, and `review_evidence`. The existing Unified Content prepare endpoint validates stored artifacts, native evidence, generation receipts and ownership before queuing publication.

```text
owner-production-activation.py publish --plan-file <owner-only-plan.json> --review-file <owner-only-review.json> --apply
owner-production-activation.py verify --plan-file <owner-only-plan.json>
```

An uncertain prepare response requires ledger reconciliation before any retry. Verified Publisher receipts establish the recorded readback. Independent live Firebase and Sync V3 inspection and ELP UI playback remain separate acceptance checks. Do not mark the task CLOSED until all required live evidence is available.
