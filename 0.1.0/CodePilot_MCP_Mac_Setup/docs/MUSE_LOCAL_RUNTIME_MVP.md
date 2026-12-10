# Muse Local Runtime MVP

Status: implementation and local tests; no Production device enrollment or public ingress yet.

## Design

Keep the existing cloud semantic-only connector as fallback. Add a separate
restricted MCP gateway on each owner-approved Windows/Mac device. Muse is the
cloud AI caller; the selected gateway runs local downloader, ASR and validation.
Do not assume opening a browser on a device identifies that device. Give each
device a named connector and select it explicitly; both share the current
Production Coordinator via the existing local SSH forward (127.0.0.1:18092).

No new job database or general-purpose shell. Only existing fenced Pipeline
operations and fixed local adapters are callable. Early DISCOVERY/DOWNLOAD
claims can adopt V3; advanced claims require V3 and a current stage. Legacy
jobs and held recovery jobs remain with existing authorized workers. The
current VPS semantic-only profile and its connector remain unchanged.

## Owner installation contract

After the source is built, create a local owner-controlled
muse-local-runtime.json in the same CodePilotMCP configuration directory as
config.json. Example for Windows (values are illustrative, not live DNS or
enrollment):

    {
      "version": 1,
      "workerId": "muse-local-windows",
      "publicHost": "muse-windows.example.test",
      "port": 18094,
      "relay": {
        "target": "muse-forward@vps.example.test",
        "identityFile": "C:\\Users\\Owner\\.ssh\\muse-forward",
        "remotePort": 18194
      }
    }

Mac uses workerId muse-local-mac, a distinct publicHost and VPS remotePort,
and an absolute local SSH identity file. The optional relay uses fixed
127.0.0.1 remote and local endpoints, strict host-key verification, no
interactive shell, no agent or X11 forwarding. It is not itself a public
HTTPS endpoint. An owner-installed, private VPS ingress must route each
exact hostname to its assigned loopback forward; Caddy's container cannot
directly reach host loopback. Require a dedicated SSH forwarding identity
restricted server-side to that assigned loopback listener, no shell/PTY,
and verify no public raw port or arbitrary forwarding. Never expose a local
CodePilot general-purpose MCP server. Do not change existing Caddy routes
before the dedicated relay is verified.

The Local Runtime owns reconnection for its reverse SSH relay. On transport
failure, it restarts only its own SSH child with exponential backoff capped at
30 seconds; the MCP gateway stays available on its loopback listener while the
relay recovers. Windows and macOS desktop launch/update entry points remain the
runtime owners. This local behavior does not prove the VPS Caddy route or
firewall policy is correct; verify those separately during deployment.

The device must have an independent Coordinator worker with bbc.pipeline
capability, enrolled via the approved production owner mechanism. Do not reuse
the VPS semantic worker or existing ChatGPT worker credential. Install the
distinct Worker and connector values in the existing OS secret store using
the local owner terminal (hidden input; no values in chat, arguments, Git or
JSON):

    node scripts/muse-local-runtime.mjs save-worker
    node scripts/muse-local-runtime.mjs save-connector
    node scripts/muse-local-runtime.mjs preflight
    node scripts/muse-local-runtime.mjs start

The launcher loads the existing CodePilot tool configuration, verifies actual
local preflight and Production loopback endpoint, binds only localhost, and
optionally starts the dedicated reverse SSH forward. Stop it to revoke local
availability. This is a foreground MVP; do not treat it as installed
persistent Windows service or LaunchAgent. Public ingress and actual Muse
connector registration are separate owner-approved acceptance steps.

## Acceptance

1. Verify one Windows and one Mac native toolchain, dedicated identity, no
   administrator/Firebase credentials exposed, exact hostname and no raw
   public listeners. Negative auth/foreign device/fence/date/stage tests.
2. Actual Muse initialize/list/worker_status and signed artifact transfer
   through each HTTPS connector, including a denied unexpected path.
3. One actual today video: discovery, fixed local download, official caption
   path or full local ASR with genuine review, bilingual SRT freeze, Learning
   Kit, local Dart VM, central Publisher readback and ELP display. Record which
   device executed each step. Never claim a simulated ASR or fixture is a
   real video acceptance.
4. Only after real acceptance enable unattended execution/Cron, document
   device-offline fallback and avoid overlapping independent schedules.
