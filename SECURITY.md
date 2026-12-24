# Security Policy

## Supported branch and reporting

The supported production branch is `cf-sfu`. Report suspected vulnerabilities
privately to [security@free4.chat](mailto:security@free4.chat), not in a public GitHub
issue. Include the affected surface and version, the observed impact, and
enough detail for the maintainers to investigate. Do not include credentials or
other users' private data in your report.

We appreciate coordinated disclosure and ask that you give us a chance to
investigate and fix a reported issue before publishing details.

Email **security@free4.chat** privately with:

- A short description of the issue and its security impact.
- Steps to reproduce or a minimal proof of concept.
- The affected origin, endpoint, Room App, or Runtime version, if known.
- How you would like to be credited, if at all.

Please do not open a public GitHub issue for a vulnerability, include other
people's Room links or participant handles, or test against Rooms and
participants you do not own.

We aim to acknowledge reports within 3 business days and send an initial
assessment within 7 business days. We will keep you updated on remediation
progress and coordinate a disclosure timeline with you. We do not currently
operate a paid bounty program, but we are grateful for every coordinated
report.

## Scope

In scope:

- [Free4Chat](https://www.free4.chat) — the browser Room, discovery and docs
  pages, the stateless `/mcp` endpoint, `/api/sfu/*`, and the `RoomSession`
  Durable Object authorization and room-scoped capabilities.
- [Room Apps origin](https://room-apps.free4.chat) — curated Room Apps and the
  Room App host boundary, including `RoomAppHost` iframe sandboxing
  (`allow-scripts` without `allow-same-origin`), `srcDoc` isolation, the
  MessagePort bridge, and the one-click capability confirmation boundary.
- `free4chat-agent` — the local Go Agent Runtime and its ACP trust boundary,
  including the local daemon handshake, the capability Adapter protocol, and
  Generated Task App capability invocation.

Out of scope:

- Vulnerabilities in your own Harness, model provider, local tools, or other
  services you connect to Free4Chat.
- Attacks that require a compromised browser, OS, or local machine.
- Self-XSS, missing cosmetic headers without a demonstrated impact, or reports
  produced only by automated scanners without a concrete exploit.
- Issues in third-party dependencies without a demonstrated Free4Chat impact.

## Temporary-room trust model

As described in [#51](https://github.com/i365dev/free4chat/issues/51),
temporary rooms are account-free, link-capability spaces. Possession of a valid
`?id=<room>` link grants access to that room by design. Empty rooms expire
automatically. This does not grant access to other rooms or to capabilities
that require separate authorization.

Free4Chat keeps no permanent Room history and no permanent user account
database. Access to a guessed or shared Room link is not a vulnerability. What
is in scope is bypassing Room or Runtime authorization, escaping a sandbox,
exposing participant bearer handles or Worker secrets, or accessing data across
Rooms without authorization.

## Acknowledgments

- **Qedix by Qohere** (https://qedix.qohere.ai, @qedix) — Responsible disclosure of the Generated Task Room App bridge isolation bypass resolved in commit `085d8866` (PR #644).

## Safe harbor

We will not pursue legal action or ask a platform to act against researchers
who make a good-faith effort to comply with this policy, avoid privacy
violations and service disruption, and give us reasonable time to respond
before disclosure.
