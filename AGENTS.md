# BEGIN SMART-CODE MANAGED
## Smart code tool routing

This repository has opted into the globally installed smart-code system. Use the configured code-intelligence MCPs only according to the task:
- Simple, explicit single-file edits: use Codex native tools; do not call Serena or GitNexus.
- Function, class, or reference lookup: use the standalone `serena` MCP server first (`find_symbol`, `find_referencing_symbols`, and related symbol tools); do not substitute the separate CodePilot adapter.
- Full feature, login, API, or SQL call-chain analysis: use GitNexus first, then verify key symbols and references with the standalone Serena MCP server.
- Cross-module refactoring and impact analysis: use both GitNexus and the standalone Serena MCP server.
- Analysis requests alone do not authorize source edits; change business code only when the user asks for implementation.
- Do not use CodePilot MCP adapters as substitutes for this system’s configured Serena or GitNexus servers.
# END SMART-CODE MANAGED
