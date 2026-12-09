# Oracle SQLcl capabilities in CodePilot

CodePilot reuses the owner's existing `oracle-knowledge-mcp` query/catalog core in a private, version-pinned Python worker. The original project and its Tunnel are not modified. The CodePilot public endpoint remains the official Node MCP SDK server; it does not depend on the old Oracle Tunnel or a second MCP handshake.

## Tools

| Tool | Purpose |
| --- | --- |
| `oracle_status` | Runtime installation, named profile and central scope status; no DB connection |
| `oracle_list_commands` | Persistent saved commands and aliases |
| `oracle_find_query` | Find approved queries by name/natural-language alias |
| `oracle_run_readonly_query` | One parsed Oracle SELECT with named parameters |
| `oracle_execute_saved_query` | Execute a uniquely resolved approved query |
| `oracle_save_query` | Save a personal approved query or local team candidate |
| `oracle_update_query` | New immutable version of a personal query |
| `oracle_deprecate_query` | Soft-delete while retaining versions/history |
| `oracle_query_history` | Versions and audit events |
| `oracle_approve_team_query` | Local candidate review only if owner-enabled; not team publication |
| `oracle_result_read` | Read all pages of a private large-result artifact without rerunning SQL |

All tools use an approved `project_id` and the same Centralized Trust Manager/audit/revoke/Emergency Stop as the other CodePilot capabilities. They carry no iframe resource metadata. Native Oracle authentication remains in SQLcl's named-connection store. No password, native connection store, Tunnel token or original virtual environment is copied into the repository.

## Installation and configuration

In the CodePilot package directory:

```sh
npm run oracle:setup
npm run trust:ui
```

The setup creates a private virtual environment under `CODEPILOT_DATA_DIR/runtimes/oracle/<platform>-<arch>-<requirements-lock-sha256>/.venv` (default data directory: `~/.codepilot-mcp`). A readiness marker is written only after all pinned packages and required imports verify. Releases share it; changed lockfiles use a new directory. Existing checkout-local environments remain a compatibility fallback. The common Mac/Windows launcher verifies or provisions configured Oracle environments before reserving or stopping the old runtime; unconfigured hosts skip this optional dependency. A failed preflight leaves the old Gateway running. Explicit Python overrides must match the pinned dependencies. If a previously ready environment becomes corrupted, setup fails closed with ORACLE_RUNTIME_REPAIR_REQUIRED; repair it while no process uses it. A concurrent installation fails closed; only remove a stale installation lock after verifying the installer is no longer running. No native credentials or catalog are migrated. Python 3.14 is tested; the core requires Python >=3.11. Install SQLcl separately and prepare its named connection through its native interface. The default named connection is `OracleChatGPT`, matching the existing service. Default catalog remains `~/Library/Application Support/OracleKnowledgeMCP/catalog.sqlite3`, so existing names, aliases, versions and audit records remain available across chats. Do not copy a live WAL database as an integration step.

Optional owner settings in CodePilot's local `config.json` env map:

| Setting | Meaning |
| --- | --- |
| `CODEPILOT_ORACLE_PYTHON` | Absolute Python executable path with the locked runtime |
| `CODEPILOT_ORACLE_SQLCL_BIN` | Absolute SQLcl executable path |
| `CODEPILOT_ORACLE_CONNECTION_NAME` | Saved native connection name; no connection string/password |
| `CODEPILOT_ORACLE_CATALOG_FILE` | Absolute catalog SQLite path |
| `CODEPILOT_ORACLE_JAVA_HOME` | Absolute Java home, if required by SQLcl |
| `CODEPILOT_ORACLE_ALLOW_LOCAL_REVIEW` | `true` enables the existing local team-candidate feature; default `false` |

Changing runtime/profile/catalog settings changes the profile digest and requires a new local scope review. New ChatGPT tools need a connection Refresh after deploying this build. This is catalog discovery, not a repeat of per-query consent.

## One central authority

Full Trust scopes now optionally include `oracle_connections`. Old grants remain valid for their existing tools but do not silently acquire a new database profile or account. The trusted local UI shows the named profile and, when reachable, its actual session user/database/service. The reviewed profile fingerprint and identity are stored in the single central grant. Full Trust then authorizes the scoped query/catalog tools without another permission prompt or approval iframe. The bridge supplies legacy core confirmation flags from central authorization; agent-provided flags are rejected.

When Oracle is offline, the owner may select a **catalog-only** scope with identity=null. That permits the existing local catalog capabilities, while DB execution fails explicitly with `TRUST_ORACLE_IDENTITY_UNVERIFIED`. Once connectivity is restored, review the now-verified account in the local UI before enabling DB execution. A remote tool cannot manufacture or promote that account grant.

Restricted catalog reads use central read access; catalog writes and database execution require central per-operation approval. Database approval is bound to the reviewed profile, actual account, SQL arguments and exact saved-query version; a changed version is rejected before dispatch. A Full Trust scope mismatch never falls back to Restricted approval. Team candidates remain local to this Mac, and approval does not grant coworkers Oracle access or create a shared service.

## SQL execution and account binding

The original SQLGlot validation remains: one query; no DML/DDL/PLSQL, SELECT INTO, FOR UPDATE or common DBMS_/UTL_ side-effect package calls. Typed named values are rendered through the parsed expression tree. The native wrapper removes SQL comments, renders a single physical SQL line, and represents embedded line-break literals with CHR/concatenation to prevent them becoming SQLcl line commands. SQLcl DEFINE substitution is disabled. SQL travels over owned process stdin rather than process arguments.

Before the user's SELECT, the **same SQLcl session** asserts the granted SESSION_USER, DB_UNIQUE_NAME and SERVICE_NAME via SYS_CONTEXT. A changed named connection principal causes an error and `WHENEVER SQLERROR EXIT FAILURE` stops before the user's query. The identity probe contains only this metadata from DUAL. Oracle documents these context attributes in its [SYS_CONTEXT reference](https://docs.oracle.com/en/database/oracle/oracle-database/21/sqlrf/SYS_CONTEXT.html).

The parser contract is not a replacement for native DB privileges or a proof that an arbitrary user-defined SQL function has no side effects. Use an appropriately privileged native Oracle identity. This integration exposes no general DML/DDL/admin tool and does not change account privileges. Ambiguous aliases fail rather than selecting the first arbitrary match.

## Cancellation, output and persistence

Each request uses the shared cancellable owned process group. On this Mac, Emergency Stop/revision changes cancel Python and its native SQLcl descendants and suppress stale results. Already committed catalog changes cannot be undone by cancellation. Windows descendant termination and real remote database cancellation are not verified in this Mac release.

No SQL row cap is inserted; the compatibility `max_rows` argument is ignored, matching the existing service. Small results are returned inline. Results over 512 kB are preserved privately under `CODEPILOT_DATA_DIR/oracle/results/<project>/` and returned as a result ID. Follow `oracle_result_read` offsets until next_offset=null to retrieve all rows without repeating the query. Artifacts are mode600 in a private directory, bound to project approval/profile/authorization revision; retrieval expires after 24 hours and old artifacts are pruned on subsequent large-result writes. Worker transport rejects output over 64 MiB explicitly instead of returning partial rows.

Catalog definitions, immutable versions and catalog audit remain in the existing Oracle SQLite catalog. Query results are not inserted into that catalog. The common CodePilot audit omits raw SQL/parameter/result payloads. Diagnostic errors contain safe codes and Oracle error identifiers, not raw native login output or environment values.

## Validation status — 2026-11-07

The real existing catalog was opened through the reused core and contained three approved commands: query_dropdown_uri_mapping v1, query_system_codes v2, rehosting_boa_uris v1. The alias “查 Rehosting” resolved to rehosting_boa_uris and its SQL uses the qualified BARGADEV20.BOA_URIS name.

Automated tests run the **real Python parser and SQLite catalog** with an explicitly fake SQLcl executable. They cover catalog version/history persistence in new worker processes, central scope/legacy-flag behavior, same-session assertion dispatch, native principal changes, SQL/client-command injection rejection, large-result paging, Emergency Stop and SDK tool exposure. These are not real Oracle DB acceptance tests.

An actual SQLcl identity probe returned **ORA-17820** (connection could not be established). The user confirmed the environment is currently unavailable and requested completing integration first. Therefore real DB SELECT, the same-session guard against a real account change, and end-to-end cancellation of a live Oracle query remain **unverified**. No business query or native catalog mutation fixture was run against production Oracle. Reuse this checkpoint after network/VPN connectivity returns, starting with identity/SELECT1 from DUAL and a local scope review. Do not label fake SQLcl results as live Oracle data.

Final acceptance: full regression **124/124**, final focused **24/24**, launcher **12/12**. Native SQLcl `/nolog` accepted the generated client-control commands and JSON output setting without connecting to a database. A fresh CodePilot SDK session read the actual existing catalog/qualified Rehosting alias. Mac Gateway deployed; actual Secure Tunnel status retained the previous production Full Trust grant and shows no Oracle grant was silently added. Evidence: [catalog and deployment record](validation/ORACLE_CATALOG_INTEGRATION_2026-11-07.json).
