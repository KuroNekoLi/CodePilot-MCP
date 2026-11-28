# WP10 — Acceptance

Run memory-acceptance-2026-11-28T03:06:54.193Z, HEAD 022e8203602faf9d8435a910e88b7b9db56b98ab, dirty worktree. Full tests 86/86; Core gates 17/17, real E5 candidate and agent contract pass; independent agent selection and production release blocked. Runner exit 2 intentional.

| Synthetic records | Queries | Exact recall/precision | Path P95 ms | Symbol P95 ms | Visibility violations |
|---:|---:|---:|---:|---:|---:|
| 1000 | 30 | 100% / 100% | 242.861 | 339.094 | 0 |
| 10000 | 30 | 100% / 100% | 179.562 | 154.392 | 0 |

Three new regression groups: bidirectional locator and source hash / deleted path / cross-project / unapproved exclusion / reviewed dependency impact; metadata stale, matching-clean, dirty, missing, unsafe; MCP Stdio schema and scope. Unverified graph leads never facts. No graph mutation, new DB migration or external provider dependency. Initial exactOptionalPropertyTypes compile errors fixed before tests.

Read-only actual repository metadata: .gitnexus/meta.json same canonical root, indexed 2026-11-05T15:59:49.959Z, main commit 3207849fef205b0230a681df14d6ae30e34a016f vs HEAD 022e8203602faf9d8435a910e88b7b9db56b98ab, stale. Local ~/.codex/config.toml lists Serena enabled and GitNexus enabled=false at check time after owner said enabled; both have configured commands. Neither standalone provider is exposed in the current conversation tool catalog; CodePilot mcp_adapters list only browser/desktop. No standalone provider invocation, no actual symbol/reference/graph correctness claim. No reindex, config edit, Gateway deployment, production DB change, commit or push.

Limits: no automatic ingestion, no stable symbol IDs across rename, exact path/symbol matching only, bounded direct/one-hop impact, metadata not attestation, existing evidence source file fingerprint not proof of graph semantics. Full integration with live provider and private corpus remains pending. Raw [integrated report](wp10-integrated.json).
