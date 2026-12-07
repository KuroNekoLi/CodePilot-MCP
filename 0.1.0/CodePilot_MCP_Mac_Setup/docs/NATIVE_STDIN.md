# Native Terminal STDIN

The native `computer_shell` command supports optional `stdin` (non-sensitive
UTF-8 text, at most 64 KiB, no NUL). It is written directly to the child process
and closed once, including when the string is empty. Omission retains the
existing ignored STDIN behavior. `output_mode: "status_only"` discards output
while enforcing the existing byte limit and returns only the exit status.

The existing interactive session, native Full Trust scope, revocation, timeout
and output bounds remain mandatory. Registered commands do not gain input
capabilities. Recognized credential formats are rejected as defense in depth;
this is not a general secret detector. Do not send confidential content in MCP
arguments or chat. Status-only output does not make input confidential.

Example: a non-sensitive JSON document passed to a local CLI through STDIN.

Sites and other providers must use their own authorized credential delivery
mechanism. This feature does not issue, extract, transfer or validate their
short-lived credentials. A provider-approved local handoff is a separate
integration requirement. Test provider connectivity and publication separately.
