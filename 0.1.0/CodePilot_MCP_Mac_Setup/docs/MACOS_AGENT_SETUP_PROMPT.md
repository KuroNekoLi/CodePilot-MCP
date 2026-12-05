# Mac CodePilot Agent Setup Prompt

This guide is for a user who wants an AI coding agent to set up CodePilot on the Mac that will host the project files.

## How to give the prompt to your agent

1. Open this Markdown file from the public GitHub repository, or open the local checkout in Finder and then in a text editor.
2. Select and copy the complete prompt in the code block below. On Mac, use **Command+A** while the cursor is inside the code block's text (or drag-select from the first line to the last), then **Command+C**. If the Markdown viewer offers a **Copy** button for the code block, that copies just the prompt.
3. Open a new conversation with your coding agent. Make sure it can use this Mac's Terminal. If browser setup is needed, allow it to use Chrome or the browser you normally use.
4. Paste the prompt into the message box with **Command+V**, then send it. Keep the conversation open while the agent works.
5. When asked, sign in yourself, complete MFA/CAPTCHA, and type the Runtime API key into the hidden local Terminal prompt. Do not paste the key into the agent conversation, a browser page, or a command line.
6. Before the agent creates a ChatGPT custom MCP connection, review the tunnel, workspace and requested access and confirm the action. After setup, ask it to verify the runtime and make a safe `hello` call.

If your agent cannot operate Terminal or the browser, it can still guide you step by step. Run commands in the Mac Terminal and report their non-secret output back to the agent. Never share passwords, API keys, recovery codes, or private key contents.

## Copy-and-paste prompt

```text
Set up this Mac as a CodePilot MCP host and connect it to my ChatGPT workspace. Carry out the setup using this Mac's Terminal and browser when those controls are available. If a step requires my sign-in, approval, or hidden secret entry, pause and let me do that step.

Repository:
https://github.com/KuroNekoLi/CodePilot-MCP.git

Instructions:

1. Confirm this is macOS and check the CPU architecture, available storage, Git, Node.js 22 or later, npm, and the official OpenAI tunnel-client. Install missing prerequisites only from their official sources. Do not use a Windows tunnel-client binary.
2. Clone the repository into a stable folder under my user account, or use the checkout I provide. If GitHub says it is private or unavailable, stop and ask me to provide access or a local copy. Do not substitute a different repository.
3. Read `AGENTS.md`, `0.1.0/CodePilot_MCP_Mac_Setup/docs/CROSS_PLATFORM_SETUP.md`, and `0.1.0/CodePilot_MCP_Mac_Setup/docs/MACOS_SETUP.md`. Follow the current launcher and those guides as the source of truth. Do not invent flags, tunnel IDs, permissions, or configuration values.
4. Set up this Mac's own Secure MCP Tunnel. A Tunnel ID may have only one active stdio runtime at a time. If I want both Windows and Mac available simultaneously, use a dedicated Mac Tunnel ID; never start a second computer on a Tunnel ID already in use. If the tunnel must be created or associated through a website, show me the organization/workspace and tunnel details and obtain my confirmation before the final create action.
5. Ask me to create or select a dedicated Tunnel Runtime API key with only the permissions required for this Tunnel. I will type it into the launcher's hidden prompt or the repository's local Keychain configuration prompt. Never ask me to put it in chat, a browser form, a command argument, shell history, config file, screenshot, or Git. Do not use an Admin API key for the long-running runtime.
6. Use the documented setup, doctor, and connect commands. Build from the lockfile. If dependency installation reports audit findings, tell me the result; do not run automatic dependency upgrades.
7. Verify the local runtime status reports `process_running`, `healthy`, and `ready` as true. Verify the tunnel identity with the official CLI. Do not call setup successful based only on a process starting.
8. If ChatGPT needs a custom MCP connection, use the Tunnel ID of this Mac runtime and the documented authentication setting. Before the final Create/Connect action, show me the connector name, tunnel ID, workspace and requested scope; wait for my confirmation. Do not grant Full Trust or bypass project approval. Then use only the safe `hello` tool to verify connectivity.
9. Register a project only when I give you its exact absolute path. Show me the canonical path and ask me to choose read-only, read/write, or deny. Do not read project contents before approval. Keep read/write changes subject to the tool's normal per-operation approval.
10. Do not create SSH keys unless a specific SSH connection is needed and I ask for it. Do not commit or push repository changes unless I explicitly ask.

Security and recovery:

- Keep all secrets out of chat, screenshots, shell history, process arguments, logs, repository files, and Git.
- Let me complete sign-in, MFA, CAPTCHA, hidden key entry, and any approval when required. Never read back or echo secrets.
- If an error blocks setup, report the exact command and redacted error, explain the next step, and do not claim success until runtime status and `hello` succeed.
- Use the repository's documented restart/update command if I later ask to restart or update CodePilot. Do not create extra startup services or login items without asking.

Official references:
- Secure MCP Tunnels: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
- Official tunnel-client releases: https://github.com/openai/tunnel-client/releases/latest
```

## Mac-specific details

The [Mac setup guide](MACOS_SETUP.md) covers the local gateway, credential storage in macOS Keychain, Tunnel topology, ChatGPT connector setup, project approval and troubleshooting. One active `tunnel-client` stdio runtime is supported per Tunnel ID, so use separate IDs when Windows and Mac must be online at the same time.
