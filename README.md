# CodePilot MCP

CodePilot is a local MCP gateway that lets an AI agent work with projects on the computer running CodePilot. A Secure MCP Tunnel can make that gateway available to a connected ChatGPT workspace. Project access is scoped and requires approval; write operations have their own review steps.

## What CodePilot can do

- **Work with approved project files:** register a project root, read bounded file ranges, preview one-file patches or multi-file change sets, and apply only after approval.
- **Understand code and dependencies:** optional Serena and code-graph adapters provide symbol lookup, diagnostics, impact searches, graph traces and architecture queries. Other tools trace Kotlin Retrofit APIs, Java dependencies, and Angular-to-Java-to-SQL paths with source evidence and stated limits.
- **Coordinate engineering work:** keep SQLite task checkpoints and packet plans, search project-scoped memory, and propose sourced decisions for review.
- **Use guarded developer workflows:** inspect Git history and propose Git changes, or request fixed-profile tests in a digest-pinned, network-disabled Docker/Podman container. The runner fails closed when its sandbox is unavailable.
- **Integrate with developer tools and services:** optional JetBrains IDE, Postman, Oracle SQLcl and other configured adapters expose their documented, scoped capabilities.
- **Support computer and media workflows:** optional browser/desktop sessions, bounded local screen recording and analysis, and bundled skills for learning content and video/news workflows.

CodePilot reports evidence and uncertainty where a trace is incomplete. Optional adapters must be installed and configured separately; their presence in the feature list does not mean they are active on every computer. See the detailed [tool inventory and setup](0.1.0/CodePilot_MCP_Mac_Setup/README.md).

## Documentation

| Guide | What it covers |
| --- | --- |
| [Feature inventory and local setup](0.1.0/CodePilot_MCP_Mac_Setup/README.md) | MCP tool list, requirements, run instructions and current implementation status |
| [Windows / macOS setup](0.1.0/CodePilot_MCP_Mac_Setup/docs/CROSS_PLATFORM_SETUP.md) | Shared launcher, credentials, setup, doctor and connect commands |
| [Windows agent setup prompt](0.1.0/CodePilot_MCP_Mac_Setup/docs/WINDOWS_AGENT_SETUP_PROMPT.md) | Copy/paste prompt for an agent setting up a Windows host |
| [Mac agent setup prompt and paste instructions](0.1.0/CodePilot_MCP_Mac_Setup/docs/MACOS_AGENT_SETUP_PROMPT.md) | How to open an agent chat, copy the prompt, paste it, and complete Mac setup safely |
| [Mac setup guide](0.1.0/CodePilot_MCP_Mac_Setup/docs/MACOS_SETUP.md) | Mac-specific requirements, Tunnel choices, project approval and troubleshooting |
| [Tunnel setup](0.1.0/CodePilot_MCP_Mac_Setup/docs/TUNNEL_SETUP.md) | Secure MCP Tunnel notes |
| [Computer Use and adapters](0.1.0/CodePilot_MCP_Mac_Setup/docs/COMPUTER_USE.md) | Browser, desktop, Shell and adapter capabilities |
| [CI/CD V4](0.1.0/CodePilot_MCP_Mac_Setup/docs/CICD_V4.md) | Impact routing, commit metadata, verification reuse and independent runtime releases |
| [Git tools](0.1.0/CodePilot_MCP_Mac_Setup/docs/GIT_TOOLS.md) | Git inspection, previews, approvals and supported operations |
| [Multi-file changes](0.1.0/CodePilot_MCP_Mac_Setup/docs/MULTI_FILE_CHANGES.md) | Change-set preview, validation and recovery behavior |
| [JetBrains integration](0.1.0/CodePilot_MCP_Mac_Setup/docs/JETBRAINS_IDE_INTEGRATION.md) | IDE bridge setup and supported tools |
| [Full-stack tracing](0.1.0/CodePilot_MCP_Mac_Setup/docs/FULLSTACK_TRACE.md) | Supported Angular, Java/BFF and SQL trace patterns |
| [JAR analysis](0.1.0/CodePilot_MCP_Mac_Setup/docs/JAR_ANALYSIS.md) | IDE-classpath Java dependency inspection |
| [Postman workflow](0.1.0/CodePilot_MCP_Mac_Setup/docs/GBP_API_POSTMAN_WORKFLOW.md) | API evidence, request drafting and verification |
| [Oracle SQLcl](0.1.0/CodePilot_MCP_Mac_Setup/docs/ORACLE_SQLCL.md) | Oracle setup and query/catalog tools |
| [Screen recording](0.1.0/CodePilot_MCP_Mac_Setup/docs/RECORDING.md) | Local capture and analysis |

## Quick start

Use Node.js 22 or later and npm. Clone this repository, then follow the shared setup guide for your operating system. The local gateway must run on the computer whose project files the agent should access.

```sh
node scripts/codepilot.mjs setup
node scripts/codepilot.mjs doctor
node scripts/codepilot.mjs key
node scripts/codepilot.mjs connect
```

Windows also provides `Connect-CodePilot.cmd`; macOS provides `bash Connect-CodePilot.command`. Each concurrently active computer needs its own Secure MCP Tunnel. Never paste a Runtime API key into an agent chat, source file, or command argument; enter it only in the launcher's hidden local prompt so it can be stored by the OS credential mechanism.

## Detailed README

The package README documents the current tool schemas, optional adapters, local approval flows, and implementation status: [CodePilot MCP package README](0.1.0/CodePilot_MCP_Mac_Setup/README.md).
