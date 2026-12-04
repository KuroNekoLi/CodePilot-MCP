# Global Full Trust (2026-12-04)

Owner policy: Global Full Trust covers all present and future local project roots, native Terminal, Git, configured MCP adapters, connected Postman accounts, configured Oracle connections, browser and desktop. No per-project scope selection or routine CodePilot permission prompt is necessary after the owner activates it. Native OS/service credentials, registered tool schemas, query/operation contracts, scoped file APIs and evidence verification remain valid.

## Activation and compatibility

Existing legacy exact-project grants retain their scope; they are not silently elevated. In the trusted local UI, select **全域 Full Trust**, preview the scope, then activate using native owner authentication. The persisted grant has scope.global=true, terminal=native_commands, browser_origins=*, desktop_apps=*; empty allowlists in this explicit mode mean the global authority applies, not a missing configuration. Local UI only; no MCP activation or direct trust-store modification. Revocation, device/user mismatch, revision cancellation and Emergency Stop remain enforced.

workspace_register validates the canonical existing directory, auto-registers under global authority, returns ui.required=false, and reuses existing project IDs. New metadata is marked full_only; after revoke it is not independently authorized by Restricted mode. A Restricted owner may explicitly approve that root. Project-local file tools still reject traversal/escaping paths; native commands retain OS-user rights. Oracle obtains and pins the observed connection identity on each global database read; SELECT-only remains its tool contract.

## Validation and rollout

18/18 targeted Trust UI, manager and real MCP approval-routing cases passed, including new roots outside the previous project, duplicate concurrent registration, new service/adapter decisions and revoke. 12/12 launcher tests passed. Native owner UI tests use isolated fixture authentication; no live owner presence is fabricated. Do not downgrade to a runtime that predates full_only metadata without first revoking global authority and auditing/removing global-only registry entries with owner approval. No company-project source is modified.

Complete isolated npm run test:all: 193 tests, 179 passed, 0 failed, 14 Oracle-specific skips; exit 0. Duration 116.193 seconds. Launcher 12/12 passed. No live Oracle mutation or native owner authentication was performed in tests.
