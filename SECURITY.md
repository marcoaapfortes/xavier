# Security

Xavier stores what people tell their agents, so we treat security reports as urgent.

## Report a vulnerability

Report it privately through [GitHub security advisories](https://github.com/marcoaapfortes/xavier/security/advisories/new). Don't open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll hear back within 3 days, and we'll agree on a disclosure date once a fix is ready.

## Supported versions

Only the latest release gets security fixes. Before 1.0, a fix ships as a new patch or minor version.

## In scope

- Memory from one user reaching another user or subject.
- Stored text being followed as instructions (see DESIGN.md I14).
- `forget` leaving content behind.
- Proactive messages that bypass the notify gate.
- `xavier serve` accepting requests without its token.
