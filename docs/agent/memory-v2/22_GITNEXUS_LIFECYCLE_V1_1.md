# GitNexus Lifecycle V1.1 — Index Execution & Managed Routing Recovery

Extends V1, with no changes to generic Terminal output limits or project permissions.

- The owner-run index wrapper captures provider output with a bounded 4 MiB per-stream limit and a 600-second deadline. It reports structured readiness status rather than forwarding raw progress/source logs. Output overflow, timeout, or provider failure fails the refresh. The normal MCP Terminal output budget remains unchanged.
- An existing metadata file with provider status `error: "not-indexed"` is treated as missing, allowing the same non-force recovery path.
- Owner-local `graph-routing.json` version 1 accepts one to five members per group. A single project may be configured independently, without associating unrelated repositories. The existing root, branch, provider digest, revision, tracked source, and artifact checks remain in force. Empty and duplicate memberships remain invalid.
- Managed graph anchors accept tracked Dart files, in addition to the existing languages. The path and source fingerprint checks still apply.

## Owner configuration and activation

Use the existing owner-local configuration and installed GitNexus CLI. Preserve existing groups; add an independent one-member group for each authorized ELP or CodePilot checkout. Do not deploy one-member groups to a runtime that has not been updated to V1.1. Do not copy graph indexes or owner-local configuration into Git. Use clean named Git checkouts and an ignored .gitnexus directory; do not clear a lock until its indexer is confirmed stopped.

## Validation

From the package directory:

```sh
node --test scripts/gitnexus-local.test.mjs
npm run build
node --test --test-concurrency=1 dist/memory/code-intelligence-route.test.js dist/memory/code-intelligence.test.js dist/agent-intelligence/agent-intelligence.test.js dist/agent-intelligence/protocol.test.js
```

The fixture tests cover noisy and excessive provider output, partial index recovery, singleton scope, Dart anchor validation, and the prior cross-repository guards. Fixture results do not attest a real provider or deployed runtime. Use the owner CLI status/refresh/probe and the live MCP route separately for real acceptance.
