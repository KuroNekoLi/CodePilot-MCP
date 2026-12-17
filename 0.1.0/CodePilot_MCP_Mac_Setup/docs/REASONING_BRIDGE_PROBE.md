# Reasoning Bridge Probe (Phase 0)

Diagnostic MCP tool: `reasoning_bridge_probe` with mode `capabilities` (default) or `sample`.
Run in an actual ChatGPT Chat with the updated CodePilot connector. First record capability report; only if sampling is advertised, call sample once. The tool asks for a fixed arithmetic result through the SDK's MRTR builder (legacy shim where applicable). No API key, arbitrary prompt, project data, business side effect or persistent task is needed.
- CAPABILITY_REPORT: declared capability only.
- SAMPLING_NOT_ADVERTISED: this client did not advertise sampling; do not bypass.
- SAMPLE_VERIFIED: client returned a matching assistant result. Does not prove model identity, billing, indefinite runtime, or post-turn wake-up.
- SAMPLE_MISMATCH / UNEXPECTED_RESPONSE_KIND: not a successful probe.
- Protocol error, timeout, refusal: record failure exactly; do not interpret as capability support.
Local fixture tests prove handler behavior only, not real ChatGPT support. No deployment or background wake-up test is implied. Sampling is deprecated; do not build production dependencies on it.
