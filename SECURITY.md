# Security Policy

## Supported branch and reporting

The supported production branch is `cf-sfu`. Report suspected vulnerabilities privately to [hello@free4.chat](mailto:hello@free4.chat), not in a public GitHub issue. Include the affected surface and version, the observed impact, and enough detail for the maintainers to investigate. Do not include credentials or other users' private data in your report.

## In scope

- [Free4Chat](https://www.free4.chat) and the [Room Apps origin](https://room-apps.free4.chat).
- `RoomAppHost` iframe and `srcDoc` sandboxing and capability boundaries.
- `RoomSession` Durable Object authorization and room-scoped capabilities.
- The local `free4chat-agent` Runtime and its ACP trust boundary.

## Temporary-room trust model

As described in [#51](https://github.com/i365dev/free4chat/issues/51), temporary rooms are account-free, link-capability spaces. Possession of a valid `?id=<room>` link grants access to that room by design. Empty rooms expire automatically. This does not grant access to other rooms or to capabilities that require separate authorization.

## Acknowledgments

- **Qedix by Qohere** (https://qedix.qohere.ai, @qedix) — Responsible disclosure of the Generated Task Room App bridge isolation bypass resolved in commit `085d8866` (PR #644).
