# Git Secret Review precision - P0

## Observed evidence
- Existing scanner reproduced four false positives involving primitive generic types and nullish fallbacks on runtime references. Bounded syntax rules correct these without accepting arbitrary literal values, literal fallbacks, or a blanket test-file exemption.
- Rule categories: KNOWN_FORMAT, ESCAPED_LITERAL, AUTH_SCHEME, CREDENTIAL_LITERAL. Diagnostics distinguish reconstructed old/new hunk versions and unstructured content. They contain rule categories and booleans only, never matched source values. The managed review error retains its original code and attaches a redacted cause object. Whether a client exposes the cause requires native acceptance.
- Existing high-confidence formats, test-file protections, embedded literal checks and both-sided historical review remain in force. No allowlist was expanded.
- Current release candidate codepilot.test.mjs source: clear. Diff: old_rules=[CREDENTIAL_LITERAL], new_rules=[], other_rules=[], raw_signature=false. This is historical-only generic detection, not proof the removed value was harmless.
- Standard npm test:git: 31/31 passed, zero failed/skipped. The initial 29/30 test run lacked generated Git approval UI from a tsc-only build; full npm build and rerun passed. New precision cases included in standard Git tests and runtime CI matrix.

## Policy and next steps
Keep scanning and disclosure separate. Future historical-cleanup review must avoid showing the raw old diff, bind the exact old/new content and approval, check complete proposed source and staged tree, require authorized local review, and preserve credential rotation/history cleanup guidance for actual exposure. Do not silently exempt historical-only matches or arbitrary test files.
Measure precision/recall on labeled, sanitized real cases before broader parser changes; this small regression corpus does not establish a global false-positive rate.

## Release boundary
Changes are in the isolated release-candidate worktree only. Existing runtime still enforces its deployed review policy; no staging, commit, push, runtime replacement, production migration, secret policy bypass or authorization changes occurred. Historical candidate approval remains unresolved.
