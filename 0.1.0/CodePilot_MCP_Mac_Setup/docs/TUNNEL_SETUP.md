# Secure MCP Tunnel setup

CodePilot currently starts as a local MCP stdio server. OpenAI's official `tunnel-client` can forward a local stdio MCP server through an outbound-only Secure MCP Tunnel; no public listener or inbound firewall rule is needed. This guide documents the setup but does not create an OpenAI tunnel or store its credentials.

## Prerequisites

- A `tunnel_id` created in the intended OpenAI Platform organization.
- A runtime API key that has permission to use that tunnel. Keep it in a protected environment/secret manager; do not paste it into chat, a command argument, repository files, or terminal history.
- Permission to use custom MCP servers in the target ChatGPT workspace. Platform tunnel permissions and ChatGPT workspace permissions are separate.
- Node.js 22+, dependencies installed, and CodePilot built with `npm ci` and `npm run build`.
- The official OpenAI `tunnel-client` installed from its current release channel.

## Initialize and check the local profile

OpenAI's documented local stdio profile flow is:

```powershell
tunnel-client init `
  --sample sample_mcp_stdio_local `
  --profile codepilot-local `
  --tunnel-id <tunnel_id> `
  --mcp-command "node C:\path\to\CodePilot_MCP_v0.1.0\dist\index.js"

tunnel-client doctor --profile codepilot-local --explain
```

Provide the runtime API key to `tunnel-client` through the protected environment mechanism supported by the installed version. Do not put the literal key in the command above. Resolve every doctor error before starting the client.

## Start and connect

```powershell
tunnel-client run --profile codepilot-local
```

Keep the process running while the MCP server is in use. In ChatGPT, add a custom MCP server, select **Tunnel**, choose the same tunnel, complete the workspace authentication/confirmation flow, and make a safe `hello` call. The connection is verified only after that ChatGPT tool call succeeds.

## Troubleshooting and scope

- If the tunnel is not listed, check that the tunnel is associated with the target ChatGPT workspace and the Platform organization used by the client.
- If the local profile is not ready, inspect `tunnel-client doctor --profile codepilot-local --explain` and confirm the process can reach the local Node runtime and outbound OpenAI HTTPS endpoint.
- Tunnel transport does not bypass CodePilot's per-tool project approval, patch approvals, test-run approval, or Postman write approval boundaries.
- Tunnel IDs and runtime keys are machine/deployment configuration and must not be committed in this project. The initial implementation host had no configured Tunnel, so that milestone did not include a live ChatGPT round-trip.

For macOS, the MCP process and `tunnel-client` must run on the Mac whose files ChatGPT should access. See [macOS local runtime setup](MACOS_SETUP.md). Do not run multiple stdio `tunnel-client` instances with the same Tunnel ID; use one active host per ID or give each concurrently used host a separate Tunnel ID and connector.

Official references: [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), [MCP servers](https://developers.openai.com/api/docs/guides/tools-connectors-mcp), and [openai/tunnel-client](https://github.com/openai/tunnel-client).
