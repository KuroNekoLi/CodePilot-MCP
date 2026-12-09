# Secret Review V2 - Context-Aware Detection & Safe Remediation

## Implemented in isolated release candidate
- Complete JS/TS source may be parsed with the already installed TypeScript compiler. Only bounded nonliteral references, nullish/conditional references and primitive type expressions are recognized. Strong signatures, embedded escaped literals and authorization scheme checks still precede semantic recognition. Incomplete/oversized/malformed input falls back to existing conservative rules. No added filename or arbitrary literal exemption.
- Detect credential-shaped literal alternatives in conditional/nullish/logical expressions before the short-token heuristic. This repairs a previously reproduced missed detection.
- Read-only git_manage action secret_review (path required) compares complete HEAD and working-tree text with the diff, using existing repository authorization, path, symlink, binary and size checks. It returns rule categories, risk, scope, HEAD and recommended action; no matching values or original diff. It cannot grant an exception, mutate Git index, create commit, or authorize push.
- Risk: HIGH_CONFIDENCE for known-format findings; REVIEW_REQUIRED for remaining findings; CLEAR when no rule matched. Scope: PROPOSED_CONTENT, HISTORICAL_ONLY, DIFF_OR_UNCLASSIFIED, NONE. Risk and authorization remain distinct. No automatic historical cleanup exemption or new write approval was introduced.
- Remediation: report proposed findings for correction; report historical-only findings for authorized local owner/security review without exporting the historical source. If a real credential has been exposed, revoke/rotate with the credential provider and assess history remediation. Clean current content is not proof of safe history. Existing review gates still apply.

## Measured evidence
- Standard full npm test:git build and suite 35/35 passed, zero failed/skipped at first successful V2 run. Covers original Git governance/authentication tests and new AST, literal branch, risk classification, repository snapshot/nonmutation and labeled cases.
- Same 12 hand-labeled regression examples, old compiled scanner vs V2: old TP=5, TN=1, FP=5, FN=1; V2 TP=6, TN=6, FP=0, FN=0. This targeted sample is not a representative production false-positive estimate.
- Actual candidate scripts/codepilot.test.mjs: risk REVIEW_REQUIRED, scope HISTORICAL_ONLY, previous CREDENTIAL_LITERAL, proposed clear, no strong signature, decision BLOCKED, authorization_granted false. Historical review is still required; no claim the old value is harmless.
- Candidate only. No staging, commit, push, production deployment, scanner-policy bypass or Gateway replacement. The active MCP scanner has not been upgraded.

## Remaining release gate
A supported, owner-authorized local review/cleanup of the historical finding is required. The read-only diagnostic is not an approval mechanism. A future write-remediation workflow must be separately reviewed, use local authorization and immutable byte-bound approval, protect old source and check the proposed tree before writing. Native UI/approval acceptance and activation still pending. Do not attempt an alternate commit path to evade the current gate.
