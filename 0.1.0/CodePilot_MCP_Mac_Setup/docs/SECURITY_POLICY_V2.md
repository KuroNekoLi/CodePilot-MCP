# Security Policy V2 — Phase 2.2

## Scope

The policy module manages supplemental repository audit scheduling only. It does not change Terminal, Git, Patch, Change Set execution validation, trust authorization, or existing scanner decisions. Phase 2.1 preserves the scanner compatibility facade.

## Storage and resolution

Reuse the protected trust SQLite database factory. Separate policy state and metadata-only audit tables use an independent revision. Default supplemental audit is off; explicit project enabled/disabled overrides the global default; inherit removes the override. State and audit update atomically; stale revisions and malformed persistent state are rejected. Reads obtain the current revision without in-process caching. No raw scanned content is stored.

## Integration boundary

The manager and repository are library components only. No public MCP mutation tool, production schema invocation, scheduler, or owner settings UI is wired in this phase. Before UI integration, enforce existing native owner authentication, registered project identity resolution, authenticated local controller, and explicit policy scope. The policy is not an operation authorization decision. Existing execution validation remains independent.

## Evidence

Windows development worktree, base 8bc90e8. Tests use disposable SQLite files. Phase 2.1 baseline wider suite: 65 pass, 7 fail, 2 cancelled of 74, unchanged aggregate after scanner extraction. No production change or claim of cross-platform release readiness.

## Phase 2.3 — Development governance

ProjectPolicyManager provides supplemental lint, test and hook-review planning preferences. They default off and support independent global values and per-project overrides. Existing repository hooks, CI, required commit subject validation and configured architecture governance remain unchanged. The manager delegates commit subject validation and exposes a metadata-only summary through the existing governance reader; no new execution path or arbitrary command runner. Owner UI and registered canonical project resolution are pending Phase 3. Development settings and metadata-only audit are stored in separate SQLite tables with independent revisions, atomic updates and stale revision rejection. Policy tests use isolated database fixtures. Windows build and 13 policy tests passed (7 development, 6 security). No runtime activation or production DB changes.

## Phase 2.4 — Policy consolidation and owner read model

Shared optional preference resolver removes duplicate inheritance logic. Overview reads each policy domain once and resolves registered project rows in memory, retains both revisions, rejects duplicate project IDs, and projects metadata only. A 100-project fixture verifies two status reads, explicit overrides, exclusion of orphan settings, and no canonical root disclosure. No scanner decision or mandatory gate changes; no detection-result caching or execution validation consolidation without evidence. Build and 35 focused tests passed on Windows. Remaining wider baseline issues: Windows symlink fixture EPERM; selected adapter tests MCP_ADAPTER_START_FAILED; trust Emergency Stop and subsequent test cancelled with pending promise/event loop resolution. These are not waived, and their root causes are not all established.

### Owner UI acceptance requirement

Show the actual current local registry, current effective trust status, persisted global defaults and per-project overrides with inheritance/source, independent revisions, and explicit unavailable/not-configured states. Never replace the real registry with demonstration names. Show optional audits and supplemental check preferences separately from existing tool checks, Git governance and CI. Do not label uninitialized/new settings as live production settings. Before release, present the actual settings to the owner for review; do not silently change existing settings. Use the existing authenticated local owner controller. Mac and Windows registry/settings are device-specific unless an explicit synchronization mechanism exists. Owner UI integration, production readback, and cross-platform regression remain pending.

## Phase 3 — Unified Owner Settings

Local trust UI now includes a live registered-project policy table, global defaults, effective access, source, policy revisions, metadata audit and explicit optional-policy save controls. Separate authenticated loopback routes load and update supplemental policy preferences. Update uses existing local owner proof, project identity recheck, trust revision check, and policy CAS. Existing tool execution checks remain unchanged. UI uses textContent for registry data. No background audit/lint/test scheduler is implemented. Windows build, JavaScript syntax and 43 focused tests passed with disposable databases and simulated owner presence. Production registry was separately read via workspace_list: 10 entries, effective read_write; no production policy settings changed. Actual browser rendering, real owner authentication, Mac regression, project governance status display and broader baseline failures remain acceptance items before release.

## Phase 4.1 — Windows-only acceptance

Owner narrowed release acceptance scope to Windows. Fixed test fixture portability: fileURLToPath for upstream executable path, Windows directory junction for escape test, bounded referenced deadline for revocation poll test. Existing production enforcement and assertions unchanged. Windows focused combined regression 91/91 passed, no failures or cancellations. Chrome headless with isolated registry and DB rendered actual fixture project, effective access, revisions and save control. No live owner approval simulated for production; native owner interaction and production release/readback still pending. Mac explicitly outside this acceptance scope. No production settings changed.
