# Security policy

## Report a vulnerability

Report a vulnerability privately, through [GitHub's private vulnerability reporting](https://github.com/phocal-ai/ot-gateway/security/advisories/new). Only the maintainers see the report. Please do not put the details in a public issue, a pull request or a discussion.

[Report a vulnerability](docs/security.md#report-a-vulnerability) in the docs says what to include.

## Supported versions

Fixes go into the newest release. OT Gateway is before 1.0, so older releases get no backports. Under Docker Compose, `ot-gateway upgrade` moves a gateway to the newest one, and [Upgrade](docs/operations.md#upgrade) covers the other installs.

## How the gateway is secured

[docs/security.md](docs/security.md) says what the gateway opens on the network, how writes to devices and config changes are guarded, and where secrets live.
