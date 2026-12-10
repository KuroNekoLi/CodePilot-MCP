# Muse Autonomous Worker — Phase 2 development acceptance

Baseline: 7193ff4ffeb7f72d0f60e667eeba54aca3f912ca. Branch: feat/muse-autonomous-worker.
Contract: Muse Integration Contract v1.0, 2026-12-10.

## Architecture

An independent, opt-in MCP Gateway uses the existing MCP server SDK 2.4.0 and stateless JSON responses. It forwards only fixed BBC Coordinator routes. Existing desktop stdio and Coordinator database schema are unchanged. TLS termination and exact hostname routing belong to Caddy; the Gateway does not serve arbitrary Coordinator or administrative paths.

The owner provisions a distinct Coordinator Linux Worker using the established authorization workflow, and a separate high-entropy Muse API key. Only the hash of the external key and the dedicated internal worker credential are mounted into the Gateway. Muse receives only its external key via the approved connector credential form. Do not send raw credentials through chat, MCP arguments, environment values or repository files. Credential rotation/revocation uses the owner-managed path. Restrict secret file access to the runtime service user and owner; do not mount Firebase or administrator credentials.

## Initial allowlist

| Tool | Input |
| --- | --- |
| yt_worker_status | empty object |
| yt_task_list | limit 1–50, offset, optional status |
| yt_task_claim | exact 11-character video_id, agent_slot 1–5, request_id, lease_ms 30000–3600000 |
| yt_task_get | job_id, positive fencing_token, agent_slot |
| yt_task_renew | same lease identity, optional lease_ms |
| yt_task_release | same lease identity |

The last four tools are disabled unless explicitly configured for lease-write acceptance. No generic HTTP, shell, maintenance, worker enrollment, receipt submission, checkpoint mutation, recovery claim, artifact upload/download, validation or publication is exposed yet. The owner must not enable production claims before supported-stage routing and pipeline integration are ready.

Every tool request authenticates the external key. Every upstream operation verifies the configured worker identity and BBC authorization. The Today-only policy handshake prevents older Coordinators from silently accepting a claim without its date filter. Exact-video claim date checks use existing Taipei day bounds inside the Coordinator transaction. The additional claim argument is optional for existing workers. Job lists expose published_at/live_status to support filtering; pages can be empty with a non-null next_offset. The list is not an independent task database.

Claim uses an explicit idempotency key. On a timeout, reconcile with Coordinator before retry. Renew/release reuse existing fencing and slot checks; no automatic retry. Existing leases are not cancelled merely because the calendar date changes.

## Development tests

Run:
    ./node_modules/.bin/tsc -p tsconfig.json
    node --test dist/muse/gateway.test.js
    node --test --test-concurrency=1 dist/coordinator/store.test.js dist/coordinator/server.test.js dist/coordinator/maintenance.test.js

The integration suite exercises protocol negotiation (2025-11-25, 2025-06-18, 2025-03-26), initialized notifications (202), tool allowlist, default read-only mode, invalid key/origin/host, real ephemeral Coordinator, Today-only claim, distinct slots, idempotency, wrong fencing token, release, revoked credentials and fail-closed behavior with an older Coordinator.

## Deployment and next gates

Use Dockerfile.muse-gateway, docker-compose.muse.example.yml and deploy/Caddyfile.muse.example as an isolated staging recipe only. Do not expose the Coordinator REST API, or forward its admin routes through the Muse hostname. HTTPS 443, DNS, TLS certificate, network policy and real Muse connector are not verified by local HTTP tests. The Gateway listener has bounded payloads, upstream deadlines, concurrency and no automatic write retry. The default tool set is read only.

Before production lease writes, implement supported-stage routing, recovery, checkpoint and secure artifact transfer, versioned Skill/Kit, actual native ELP validation on Linux, trusted receipt generation and publication status. Test scheduled and subagent connector authorization using the actual Muse VM, then conduct a single-video canary. This is not a production release.
