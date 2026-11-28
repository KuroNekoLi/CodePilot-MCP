# WP10.4 — Enterprise-scale Provider & Artifact Evidence Integration

Owner clarified: build an Artifact Evidence Model beyond in-repository source fingerprints. Keep Agent-centric relevance, authorization and validity separate. Schema v12, optional fields in existing locator_json; no new dependency or migration.

## Evidence model
- Repository source, configuration, knowledge documents and tests retain existing scoped file/commit validation.
- External binary artifacts, configuration, knowledge_document and test_result can reference an approved artifact_id instead of a path. archive_entries optionally identifies 1–3 exact nested ZIP/JAR members, including XML/BPMN/classes and Maven sources. Store parent SHA-256 and independently computed final member SHA-256; not proof of business semantics, deployment, graph edges or authorship. No extraction, execution or arbitrary external paths.
- External database_query/runtime_trace snapshots require reference_id, environment, observed_at and expires_at. The artifact verifies snapshot bytes only: artifact_integrity=verified, result=unavailable, reason=OBSERVATION_BYTES_VERIFIED_LIVE_STATE_UNVERIFIED; never promotes observation alone to current fact. Existing manual observation unchanged; expired observations remain expired. No automatic SQL execution or remote service replay.
- Approval rechecks external hashes and registry/file stamps, including observations whose bytes are verified. Project approval binding and normal lifecycle rules apply.

## Owner-local registry
Create an owner-only CODEPILOT_DATA_DIR (0700) and artifact-registry.json (0600). Version 1 example, placeholders only:
```json
{"version":1,"artifacts":[{"artifact_id":"release-jar","project_id":"p_example","approval_id":"owner-approved-project-id","path":"/absolute/canonical/owner-selected.jar","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]}
```
Only the local owner or their authorized native terminal configures this authority; no MCP registration/write endpoint. Entries scoped to project AND approval_id; revocation/removal invalidates future checks. Max 128 entries/256 KiB registry; per artifact max 512 MiB, streaming 256 KiB buffer. Reject unsafe paths, nonregular files, hardlinks/symlinks, changes during read, wrong owner/modes on registry; registry/content identity rechecked. Cache only bounded fingerprints keyed by file identity/stamp and registry stamp; rechecks still performed. POSIX-only owner/mode checks; Windows fail closed. Not resistant to a malicious local owner or native Full Trust OS-level changes. Registry editing/backup UI and portable ACL policy pending.

Example memory_propose evidence:
```json
{"artifact_id":"release-jar","evidence_type":"binary_artifact","archive_entries":["BOOT-INF/lib/framework.jar","cpd/service_xml/service.xml"]}
```
Archive reader: exact ASCII names, max 3 layers, 8 MiB central directory, 64 MiB compressed/uncompressed per member, <=50,000 directory entries, stored/deflate only. Reject duplicate requested name, encrypted/multi-disk/ZIP64 and unsafe/missing paths; no disk extraction. Parent digest pin provides integrity; not a general ZIP validator (no separate CRC check). Limits and in-memory decompression require further adversarial fuzzing and concurrency/resource benchmarks before production.

## Large provider support
GitNexus metadata bounded snapshot cap 16 MiB; report INDEX_METADATA_TOO_LARGE distinct from unsafe path/identity. Read only actual bounded bytes, return summary commit/branch/time/size, no fileHashes returned. Still parses full bounded JSON; not incremental streaming parser. No whole-tree attestation or automatic reindex. Serena initialization vs discovery vs instructions/activation vs symbol/reference/inspection timeout diagnostic codes. Tool discovery bounded <=30s. Actual large-project symbol query still timed out; no session reuse or LSP optimization claim. No permanent provider config change.

## Multilingual and enrichment workflow
Project glossary stays owner-approved and scoped. Han alias expansion adds standalone canonical concept search when nontechnical words obscure all-term matches; suppress new standalone expansion for detected negation. Existing raw query preserved; no hardcoded private glossary. Existing aliases-import replaces glossary atomically; preserve existing entries in owner-reviewed file. Agent can still add query_expansions.
memory_evidence_inventory(project_id,limit,after_id) read-only on legacy or typed database, scoped current visible approved/active, returns missing/legacy_only/mixed/typed_only structure counts and paginated review leads. No validity claim, no migration. For each lead check original claim against real sources. Use memory_propose with supersedes_id only if entire claim covered; otherwise add narrower research record without superseding. Review using normal approval; retain old history. Never batch promote old memory without evidence.

Explicit selected context verifies selected records first and uses 2s shared verification budget; automatic context remains 450ms. Constraint output priority unchanged, budget omissions disclosed. This is a latency tradeoff, not bypass of freshness.

## Pending
Actual enterprise Serena symbol performance, fresh large GitNexus graph (not reindexed), systematic private legacy enrichment, real semantic/agent final benchmark, independent observation validator, owner registry UX/ACL, archive adversarial tests and full integrated acceptance/release. See reports/WP10.4_ENTERPRISE_ACCEPTANCE.md.
