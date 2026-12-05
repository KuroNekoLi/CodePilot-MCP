# Windows CodePilot Agent Setup Prompt

Use the prompt below with a coding agent running on the Windows computer that should host CodePilot MCP. It is written for an agent with terminal access and, when available, Chrome access to OpenAI Platform and ChatGPT.

The repository must be accessible to the agent. After this repository is public, the prompt can clone it directly. Until then, provide the agent with authorized repository access or a local checkout. Each Windows computer needs its own OpenAI Secure MCP Tunnel and runtime key; do not reuse another computer's tunnel identity or copy its secret.

## Copy-and-paste prompt

```text
Set up this Windows computer as a CodePilot MCP host and connect it to my ChatGPT workspace. Execute the setup on this computer; do not stop at giving me instructions.

Repository:
https://github.com/KuroNekoLi/CodePilot-MCP.git

Use the repository's current Windows/macOS setup guide and launcher as the source of truth. If GitHub says the repository is unavailable or private, stop and ask me to provide access or a local checkout. Do not substitute another project with the same name.

Requirements:

1. Check this machine's Windows version/architecture, Node.js (22+), npm, Git, and available storage. Install only missing requirements from their official sources. For native npm modules, add the Microsoft C++ Build Tools workload only if the install actually requires it.
2. Clone or use the authorized checkout in a stable folder under my user profile, not a temporary agent workspace. Read `AGENTS.md`, `docs/CROSS_PLATFORM_SETUP.md`, and the referenced setup instructions before changing anything.
3. Install the official OpenAI `tunnel-client` release matching this Windows architecture. Verify its SHA-256 against the release checksum when available. Keep the executable in a stable location and configure its path without committing it to the repository.
4. Inspect my OpenAI Platform organization and ChatGPT workspace in Chrome. Reuse a suitable Windows-specific tunnel only if I explicitly ask you to; otherwise create a dedicated tunnel named `CodePilot MCP - Windows` and associate it with the intended Platform organization and ChatGPT workspace. Never reuse a Mac tunnel or another computer's tunnel ID for a concurrently running Windows host.
5. Ask me to create a dedicated Runtime API key with only the tunnel permissions needed to run this tunnel (Tunnels Read + Use). I will enter it in the local hidden terminal prompt. Never ask me to paste the key into chat, a browser field, a command argument, a config file, or a repository file. Save it only through the repository's Windows DPAPI credential flow under my current Windows account. Do not request or use an Admin API key for the long-running runtime.
6. Configure this machine's own tunnel ID and paths, then run the documented setup, doctor, and connect commands. If npm reports dependency vulnerabilities, report the audit result; do not run an automatic dependency upgrade as part of setup.
7. Verify the local runtime reports `process_running=true`, `healthy=true`, and `ready=true`, and confirm the control plane reports the expected tunnel name and ID. Do not report success based only on starting the process.
8. In ChatGPT, add a custom MCP server using Connection: Tunnel and this Windows tunnel ID. Use No authentication unless the current server documentation requires otherwise. Before the final Create/Connect action, show me the connector name, tunnel, workspace, and permission scope and obtain my confirmation. Then make only a safe `hello` call to verify the Windows runtime. Do not grant persistent Full Trust, bypass approval checks, inspect or edit project files, or run shell commands just to test connectivity.
9. Create a Windows restart `.bat` only if I ask for one. It should call the repo launcher and use stable paths; it must not contain secrets.

Security and reliability:

- Keep secrets out of chat, screenshots, shell history, process arguments, logs, config JSON/TOML/YAML, and Git.
- Let me complete browser sign-in, MFA, CAPTCHA, and hidden key entry when required. Never read back or echo a secret.
- Do not create SSH keys unless a specific SSH connection is needed and I request it.
- Do not commit or push changes unless I explicitly request that work.
- If a requirement, permission, connector action, or error blocks setup, explain the exact blocker and the next action I need to take. Do not claim the computer is connected until the safe `hello` call succeeds.

Official references:
- Secure MCP Tunnels: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
- Official tunnel-client releases: https://github.com/openai/tunnel-client/releases/latest
```

## Setup guide

The shared implementation and Windows setup details are in [`CROSS_PLATFORM_SETUP.md`](CROSS_PLATFORM_SETUP.md). The prompt intentionally requires a separate tunnel per concurrently active computer and a locally entered Runtime API key. A live connection also depends on the user's Platform permissions and ChatGPT workspace permissions.

For shared BBC Pipeline work after the Runtime is ready, follow the [Windows BBC 同步接入指引](WINDOWS_BBC_SYNC_GUIDE.md).
