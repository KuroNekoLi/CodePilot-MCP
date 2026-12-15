# Unified Content Core V1 - Phase 2 candidate

- Preserve existing bbc-pipeline-v1, historical job keys, and Publisher V6 contract.
- Introduce validated source configurations, namespaced stable material identity, revision-specific release/job identity, ContentRef scope, workflow definitions, and candidate artifact manifests.
- New workflows are opt-in via existing admin registration, not automatically activated. Explicit workflow authorization and stage capability grants are required. New jobs start at their first stage with deterministic key and immutable identity.
- Reuse existing fenced agent-slot and recovery tables; the five-slot pool is shared per worker across the three content workflows.
- PUBLICATION and FINAL_VERIFICATION are intentionally not claimable yet. Legacy Publisher must reject the new workflow. Candidate manifest is not a publication receipt.
- Source registry is a validation/admission contract, not yet persisted or wired to discovery. Trusted rights and fact receipts, actual source adapters, exact-hash quality evidence, audio conversion, budget ledger, and source-neutral Publisher integration remain subsequent gates.
- No schema migration or historical job rewrite, API charges, or deployment.
