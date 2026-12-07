# GBP API → Postman workflow (version 1)

Shared definition: `src/workflows/gbp.ts`, compiled and shipped with CodePilot. It contains no personal absolute path, target IDs or credential values. Identity requires an approved root, matching Git remote repository path and both BFF markers. Folder name alone never matches. New clones with this identity share the same definition. Missing/ambiguous evidence must stop automatic inference.

Discovery: `workspace_list` directs GBP API/Postman tasks to `get_project_workflow`. That tool explicitly says to call it first in a fresh chat. `gbp_api_analysis` retrieves the workflow and reuses the fullstack analyzer. `gbp_header_inserters` reads explicitly chosen XML/Java sources and returns exact bean annotation candidates, property names and token-provider evidence. A candidate annotation is not proof that a value reaches an Authorization header: the agent must inspect the method and conditionals. Missing dependency source uses existing JAR analysis tools. No Oracle query or business HTTP request runs automatically.

Private configuration: `workflow_target_bind` stores target metadata at `CODEPILOT_DATA_DIR/workflow-bindings/<project_id>/<name>.json` with mode 0600. It contains only collection/request IDs, property and header names. OS account and CodePilot data directory scope isolate users. These files are not part of the shipped workflow. `postman_sync_header` accepts `explicit_target`, or `private_binding:true` plus the binding name; existing repository config is retained only as compatibility fallback. GBP itself is never edited.

Postman requests: `postman_request_workflow(preview)` takes an explicit `collection_id`, `collection_uid`, optional `request_id`, and source-derived request fields. Recursive method+URL matching prevents unconditional duplicate creation. Multiple matches or a different explicit target stop. Plans live under the private CodePilot data directory, expire after ten minutes and record hashes of selected remote fields, not remote credential values. Apply returns a Postman MCP App card for explicit human approval, reloads the persisted plan under an exclusive lock, checks selected-field conflicts and calls the existing Postman adapter's request create/update tool. It never replaces a collection. It rereads and compares each selected field. An uncertain write leaves the plan in executing state, preventing blind retries. Review remote state and generate a fresh preview after a failed/uncertain attempt. A stale lock after a crash requires local inspection and cleanup.

Header sync: full YAML paths with unique-key validation; missing key, duplicate key, non-scalar value, line breaks and unresolved Spring placeholders fail closed. Parsing errors return fixed codes, never parser excerpts. Literal header credentials travel only internally to Postman after an approval that discloses visibility to collection members. Preview/logs show [REDACTED]. Request workflows require variable references for sensitive fields. Scripts that log or send HTTP require separate review and are rejected by this workflow. Unsupported dynamic token scripts must be resolved through source review and separately approved existing Postman tools.

Conflict scope: updated fields are reread before writing; unrelated fields survive request-level patches. Postman's upstream tools do not expose atomic conditional writes here, so another writer can still change data between reread and PATCH. This is conflict detection, not a claim of an atomic remote transaction or a repair of Postman Desktop's local conflicts.

Validation: `npm run test:workflow` covers proven/nonmatching identity, two independent MCP subprocess sessions, workflow retrieval/discovery metadata, mock request creation/update, approval denial, field conflicts, YAML comment/line shifts, missing/duplicate keys, distinct s1/s2 property candidates, secret rejection/redaction and header readback. `npm test` covers existing Angular/BFF/SQL/JAR analysis and security boundaries. Tests use temporary repositories and mock Postman, never bank APIs.

Acceptance limits: actual ChatGPT model discovery choices are not guaranteed by server metadata. The independent MCP sessions verify exposed discovery/retrieval, not ChatGPT UI reasoning. No personal Postman target was supplied for a real remote write. Dynamic Angular expressions, conditional token acquisition and exact field-to-header dataflow require the returned evidence review; unresolved cases are not silently fabricated. GBP business sources, AGENTS.md and codepilot.postman.json are not modified. The supplied CodePilot directory has no Git repository, so an isolated commit cannot be created there without introducing an unrelated Git setup.

## Postman approval App

All three write entrypoints (`postman_write`, `postman_sync_header` apply, and `postman_request_workflow` apply) return `pending_approval` with the `ui://codepilot/postman-approval-v2.html` resource. The person chooses Allow and execute or Deny in Chat. The app-only `postman_approval_decide` tool consumes a random, single-use, ten-minute request. Callbacks and raw write arguments remain in RAM; summaries are sanitized. A restart discards pending approvals and requires a fresh request. No CLI approval ID is needed. Approval decisions and execution results are audited. Header sync and request workflow reread remote state before approved writes. Raw Postman mutations retain their existing operation semantics.

`npm run test:postman-approval` verifies denied/expired/repeated approvals cannot write, discovers all three GUI resource mappings in a fresh MCP session, parses the built App JavaScript, and reproduces a no-forms host against a mock upstream: pending card before writes, one write after approval, no duplicate execution. Actual ChatGPT GUI verification was blocked by the plugin page's cloudflare_challenge on 2026-11-04.

## Workflow v2: source evidence before writes

`gbp_postman_readiness` now reads the actual component AST, payload fields, service XML, named/`@Bean` header inserters, token provider, registered frontend interceptors, authentication sources, frontend runtime JSON and YAML. Its private ten-minute evidence record contains only paths, source hashes, public rule summaries and reference hashes. It returns required caller headers and a checked pre-request template. A changed source invalidates the record. Component/API and payload mismatches block writes. The caller/BFF/downstream boundary remains explicit: SECP performed inside the BFF is not moved into a caller login flow.

`postman_request_workflow` requires that analysis ID and checks headers, script, endpoint, target/reference IDs and body field contract before preview and before approval/execution. Raw GBP collection/request writes and raw YAML header-sync applies are blocked so they cannot bypass this check. The selected reference is never overwritten; it is explicitly excluded from generated-request duplicate matching, and its fingerprint is rechecked before execution. Thus one reference and one generated request may share the same endpoint by explicit test design. Variable URLs are resolved for deduplication. Official Postman `model_id/meta/data` envelopes and full collection reads are now normalized.

If an existing Collection variable's value is unavailable through the API, its equality to local runtime Authorization is not assumed. A local source value can instead be materialized internally into the approved remote request header; the App warns that it will be visible to Collection members. The credential is never placed in the plan, tool result or audit text. The reference BOA literal is not copied: the request uses `boa_authentication_token` and a pre-request guard for a current login session. This guard checks presence, not expiry or server acceptance. It does not execute a bank login or SECP call during configuration verification. The caller's datetime clock convention is reproduced from the supported CTBC interceptor; Taiwan local time suffixed with Z is existing source behavior, not a UTC correctness claim.

Verification now returns `configuration_verified` plus `authentication_runtime_verified:false`. A saved request is not called fully authenticated without a separately authorized runtime HTTP test. Existing inherited auth/scripts that this builder cannot prove are rejected for review; they are not silently removed. The current executable builder supports the evidenced GBP BFF caller flow; direct-downstream token-acquisition templates require a separately proven provider/request binding and must not be inferred from URL names.

Checks: `npm run test:readiness` covers missing headers/scripts/body, stale source, comment spoofing, `@Bean` resolution, secret non-disclosure, fixed BOA exclusion, official model envelopes, reference preservation and configuration-only verification. `npm run test:workflow`, `npm run test:postman-approval` and existing regression tests remain available. `scripts/check-gbp-readiness.mjs` is a read-only local integration check for the specified 4009 example; it requires project ID, Collection UID and reference Request ID as arguments and stores no personal targets in shared code.

### Authorization lineage and server-owned assembly

The builder now resolves `LoginScreen → CustomPropertyService → customPropertyUrl → CTBCInterceptor.Authorization` itself. A generic environment JSON cannot be used as proof that no Authorization is needed. The discovered Authorization path is used both for analysis and for private credential materialization during execution. Missing lineage or keys blocks the operation. Model inputs only carry Request name, endpoint confirmation, raw JSON body and query parameters; headers and pre-request events are source-owned fields assembled by the server. Body variable references receive explicit pre-request presence checks.

### Persistent Always allow

The Postman App v2 adds an unchecked **Always allow this project's operations in the current Postman account** checkbox. An explicit checked approval writes a mode-0600 policy under `CODEPILOT_DATA_DIR/postman-permissions/`, keyed by project and the authenticated Postman account ID. Future operations in that scope execute without another custom approval prompt and remain audited. Account identity is rechecked before execution; an unavailable/different identity does not inherit the grant. `postman_permission(status|revoke)` reports or revokes it. Source, target, stale-evidence, conflict, reference-preservation and readback checks remain required even with an Always allow grant. Readiness and runtime token validity are not inferred from permission.

Tests cover cross-process/queue persistence, account/project isolation, revocation, no write before first explicit approval, and safe handling of environment-vs-Authorization configuration paths. `scripts/verify-gbp-plan.mjs PROJECT_ID PLAN_ID` compares remote method, URL, body, header values and script against the source-backed plan internally and returns only verdicts, variable names and IDs. It also verifies the reference fingerprint and excludes the explicit reference when counting generated endpoint matches.

## Independent BOA login (v4)

The server-owned generator reads actual `globalConfig.bcufConfig` (`sso:false`, `encryptionEnabled:false`), `AuthenticationService.login/encryptPassword`, LoginScreen and the framework token source. Unknown/encrypted/SSO modes stop generation; frontend environment mode overrides are checked too. It preserves all prior component/interceptor/runtime/XML/inserter/YAML evidence. Runtime authentication is not inferred from static source configuration.

Each request independently `await pm.sendRequest(...)` to POST the proven `/authenticate` form. No login Request UUID, other Collection, `bffAuthenticateRequestId`, or BOA `runRequest` dependency is required. `boa_login_url` explicitly selects an endpoint; otherwise collection `boaLoginUrl` or the selected `middlewareBaseUrl` is used. The base must match the source/reference business endpoint. The generated script is pinned to this verified resolved URL: selecting another Postman environment needs a new readiness/preview rather than silently sending Vault credentials to a different host. The generator has no hardcoded development or SIT hostname.

Create `gbp_boa_username` and `gbp_boa_password` in **Postman Local Vault**, then Vault Settings → **Enable support in scripts**, and grant the target collection access. Password input is plaintext only within the local Vault/sandbox; the script computes Web Crypto SHA-1 to match Angular and form-encodes UTF-8 username/hash with URLSearchParams. It never stores passwords or session tokens in shared collection variables, logs credentials, or falls back to fixed tokens/plaintext transport. Only Content-Type/Accept and source-proven CTBC caller Authorization/datetime/x-client-system headers are whitelisted for login; SIP/SIO/SECP credentials are never forwarded. SECP remains BFF-internal.

On missing/denied Vault, unavailable Web Crypto, changed URL, network/HTTP/JSON/business/token errors, the script clears stale local BOA/Header and skips the business request with a sanitized diagnostic. Before calling Vault it temporarily makes the current business URL unsendable; only a validated fresh token restores it. This also guards Postman hosts that abort execution immediately on denied Vault access without running subsequent code/catch handlers. BOA is set only in local run scope and is refreshed on every send.

Existing request upgrades fingerprint the complete remote snapshot/revision at preview and compare before applying. Only changed fields are sent; existing unrelated headers, header metadata and post-response scripts are preserved. Unknown custom pre-request scripts require review. Duplicate matches, changed collection/source/reference/remote state stop execution. Readback checks changed and preserved normalized fields. The upstream API offers no conditional atomic compare-and-swap here: a concurrent edit between final read and write remains an API limitation, and readback detects mismatches rather than claiming transaction isolation. Reference `correct 4009` is always excluded from writes. Existing Preview → App approval or saved scoped Always allow → Apply → Reread and audit are retained.

Official compatibility references (checked 2026-11-05):
- [Vault scripts](https://learning.postman.com/docs/tests-and-scripts/write-scripts/postman-sandbox-reference/pm-vault/): manual HTTP sends/runs; requires script support and collection access. CLI, Newman, monitors and scheduled runs do not support Local Vault.
- [Asynchronous sendRequest](https://learning.postman.com/docs/tests-and-scripts/write-scripts/postman-sandbox-reference/pm-send-request/): top-level await is supported.
- [Global objects](https://learning.postman.com/latest-v-12/docs/tests-and-scripts/write-scripts/postman-sandbox-reference/pm-require): Web Crypto, TextEncoder and URLSearchParams are available. Unsupported hosts fail closed.

Mock tests cover SHA-1 standard/Unicode vectors, form encoding, all login failure classes, credential boundaries, existing DCISI 4009 migration/reference preservation, full-snapshot conflicts, and fresh MCP clients across process restarts. No bank HTTP calls are made by these tests. `configuration_verified` is separate from `authentication_runtime_verified:false`; live credentials/session acceptance requires a separately authorized real execution.

## BOA diagnostics and explicit pre-hashed credentials

The generator logs only fixed phase/error messages (never credentials, response contents or auth headers). Vault reads time out after 15 seconds, hashing after 5 seconds and login response waits after 30 seconds; failures block the business request. A host-aborted Vault call may prevent catch handlers from executing; the starting/Vault-phase logs and unsendable business URL provide diagnostics and protection.

Default `gbp_boa_password` remains plaintext input. An explicitly user-selected `sha1` input format can be saved in private CodePilot `workflow-settings` for one approved project and Collection, containing only the format and identifiers, never credentials. In that mode Vault contains exactly a 40-character SHA-1 hexadecimal digest; the script validates and uses it unchanged. It does not hash it a second time, and never guesses the mode from the value. Changing format invalidates prior readiness. The same selected format is loaded again in fresh chats and after restart.

### Automatic BOA credential reuse

Once explicitly provisioned in the user's Postman Local Vault, `gbp_boa_username` and `gbp_boa_password` are automatically read and form-encoded by every generated request. Do not ask for them again per request, per new chat, or after a CodePilot restart. Readiness explicitly reports `credential_handling:automatic_local_vault_reuse`, `credential_entry_per_request_required:false` and `credential_form_assembly:automatic`. It reports secret names only; it never retrieves or publishes their values. The configured private input format is reused automatically. Missing/revoked local secrets require a one-time secure setup; credentials are never guessed from unrelated YAML or copied into shared scripts/variables.

## Workflow v5: authorized shared MCP test credential mode

The user explicitly authorized every user connected to this CodePilot MCP to use the common GBP test account. The serving MCP stores that credential centrally in macOS Keychain (`CodePilot-MCP-BOA-GBP`); the private project policy selects `shared_mcp_default` for all GBP Collections. The source repository, workflow policy, readiness output and unapproved plan contain no credential values. Windows loading supports the existing current-user DPAPI credential helper with `boa-gbp`; Windows provisioning/runtime is not validated on this Mac. A separate MCP installation needs its own authorized server-secret provisioning; it cannot read this Mac's Keychain.

On approved apply (or the already-granted scoped Always allow), the existing source-backed pipeline privately materializes the shared username/hash in the generated pre-request script. This deliberately makes the common test credential available to destination Collection members and all authorized MCP users who generate a request. It supersedes the earlier local-Vault-only policy for this shared test mode. No user's local Vault setup is required, and the configured SHA-1 value is passed unchanged. Private `local_vault` mode remains available. A changed server credential invalidates previous readiness before apply.

The ability to log into BOA is separate from Postman resource permissions. Remote writes still use the MCP's configured Postman account/API key and its actual access. This code does not grant or bypass Postman roles or Collection permissions.

## Recovering a started Postman write

Verification compares object keys canonically; arrays, header values/disabled states, query values, body text and script lines remain significant. Server JSON property order alone must not cause failure. Before a remote write starts, the plan stores only hashes of effective expected fields; readback failures leave it executing for verification, never automatic retry.

Use read-only `postman_request_verify(project_id,plan_id)` after a failed/uncertain readback. It performs no remote writes or bank HTTP, requires no additional approval/iframe, and rejects unstarted plans. A started/verified plan can be rechecked after expiry while all source, credential-policy, reference and Collection-context evidence still matches. Historical executing plans without wire hashes are re-materialized privately from their unchanged approved source evidence. No expired write approval is renewed. Duplicates and actual field drift fail with sanitized field names; a successful check records configuration_verified and verified_at in the existing plan/audit. Authentication runtime verification remains false.


## Workflow v6: direct CTBC downstream requests

A direct ${CTBC_URL} endpoint is **not** an Angular/BFF caller request.
Use the separate read-only MCP tool `gbp_ctbc_postman_readiness` and the existing
`postman_request_workflow` preview/apply/verify flow. The BFF v5 readiness contract
and its historical verification receipts remain supported.

1. Supply the explicit target collection UID, exact Service XML, exact service
   ID, HTTP method and Postman URL template. Multiple service IDs can share the
   same method and path; the service ID disambiguates the source contract.
2. The v6 resolver supports the source-proven `HeaderInserterTWCTCTBC` dynamic
   MS_PATH_MAPPING branch. It reads the real bean, parent, properties,
   outbound context, CTBC_URL mapping and application.yml with unique keys.
   No default/fuzzy authorization key is permitted. The Collection base must
   equal the configured CTBC HTTPS endpoint.
3. Flat Jolt shift mappings define supported outbound query or JSON fields.
   Query requests use empty rawModeData and exact enabled queryParams. Blank
   request-type, complex or zero transforms and other inserters fail closed.
4. With `ctbc.secp.essoFlag=Y`, an explicitly identified
   `secp_collection_uid` is required. The reviewed TATA-style inherited SECP
   script is recognized structurally; the referenced issueforap request must
   be uniquely present, POST to the source-configured token endpoint, and use
   source-matched Basic Authorization. Its request and Collection context are
   fingerprinted and rechecked before apply or read-only recovery. Unknown
   inherited scripts/auth or token reference changes block writes. No BOA
   authentication or duplicate SECP login is added. The generated request
   checks the resolved business URL and requires the inherited fresh token.
5. Existing collection variables are matched to the exact YAML Authorization
   value locally. If none match, the existing approved materialization policy
   binds the literal header only during the remote write; the value is visible
   to Collection members, never returned in readiness, preview, or plan JSON.
   No collection variable or unrelated request is silently rewritten.
6. Use the same account-scoped approval, conflict protection, deduplication,
   configuration readback and recovery. Query transport serialization is
   normalized separately from query parameter values. A different existing
   body/query variant or unreviewed request script blocks automatic updates.
   Configuration verification never implies live authentication or business
   success. No bank API is sent by CodePilot.
7. The existing Angular-oriented PPI recipe is not reused for CTBC; v6 plans
   and evidence remain persisted in the existing readiness/plan store.

Regression: POST `/nvmp-dep/central-bank-report-media/v1/deposits`,
`twct-d65-com-ctbc-cbrma-012` uses query fields `txnDtStart`, `txnDtEnd`
and resolves `ctbc.authorization.ctbc-nvmp-dep-cbrma`.
The legacy `cbrma-ctbc-4004` with blank request-type must be rejected
rather than assumed to have the same transport contract.
