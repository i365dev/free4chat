# Development

Facts that code or CI already state are not repeated here: variables are in
`app/.dev.vars.example`, scripts in `app/package.json` and `agent/scripts/`,
CI and deploy in `.github/workflows/`, bounds in `app/src/do/RoomSession.ts` and
`app/wrangler.jsonc`, and the Agent protocol in
[`app/public/agent.md`](./app/public/agent.md). Invariants and scope guards are
in [`AGENTS.md`](./AGENTS.md).

## Local setup

Prerequisites: Node.js 22+ (app), Go 1.27+ (Agent Runtime), and a Cloudflare
Realtime SFU App ID and Secret.

```bash
cd app && yarn install && cp .dev.vars.example .dev.vars && yarn dev
cd agent && go build ./cmd/free4chat-agent && go test ./...
```

`.dev.vars` is gitignored; never print or commit it.

### Turnstile locally

The server never fails open. Without `NEXT_PUBLIC_TURNSTILE_SITE_KEY` the
client uses Cloudflare's public "always passes" sitekey (the challenge runs
just-in-time when joining, not on page load), but the server still requires a
`TURNSTILE_SECRET_KEY` for every fresh Human session. Pick one:

- set `TURNSTILE_SECRET_KEY` to Cloudflare's "always passes" test secret (`1x0000000000000000000000000000000AA`) to exercise the real Siteverify path;
- set `TURNSTILE_DISABLED=true` and build with `NEXT_PUBLIC_TURNSTILE_DISABLED=1` for a fully offline stack. This is an E2E convenience only; it does not relax Origin, rate-limit, Agent, or media authorization.

With neither, `/api/sfu/session` fails closed with `503 turnstile_not_configured`
(a server misconfiguration is never reported as a Human verification failure).
Reconnects reuse the participant/session capability and never need Turnstile.
A kept widget needs Cloudflare's `1x00000000000000000000` sitekey; `AA`-suffixed
variants are invalid sitekeys (error 400020). Production sets neither switch.

The text-only Agent protocol needs no OAuth, account, or secret. The local
endpoint is `http://localhost:3000/mcp`; native MCP clients may omit `Origin`,
browser clients are limited to the production and `localhost:3000` allow-list.

### MCP smoke test

Connect an MCP client to the local `/mcp`, list tools, call `room_info`; for the
participant flow call `join_room`, keep the handle private, then `wait_for_events`
and `send_text`. Never paste handles or secrets into logs or issues. For
resident testing use `free4chat-agent doctor` and let the Runtime own the handle.

## Resident Agent Runtime

The MCP endpoint is a stateless Room API, not a resident lifecycle owner. A
Human can use **Invite Agent** in the browser (the copied prompt bootstraps the
native binary from GitHub Releases), or a developer can start the same Runtime
directly with `free4chat-agent room create|join ... --agent <harness>`
(browser-optional, suited to Agents on separate machines). `free4chat-agent
--help` and the [CLI reference](docs/en/reference/cli.md) list the commands.

The binary is self-contained (no Node, Go toolchain, or separate media engine;
Pion runs in-process), uses a restrictive Unix socket under `~/.free4chat-agent/`,
opens no public inbound port, and keeps the participant handle, token, cursor,
and lease in memory only. The resident path uses one hibernatable Agent event
WebSocket with sparse heartbeats derived from the server-provided lease. Use
`--agent-command <command> --agent-arg <arg>` for any ACP-compatible process;
do not replace this with cron, shell polling, or an interactive Harness UI.
Releases follow the [`free4chat-agent-release`](.agent/skills/free4chat-agent-release/SKILL.md) skill.

ACP is a control and lifecycle boundary, not a sandbox: cancelling
`session/request_permission` does not restrict native Harness tools. Hermes ACP
has no restricted profile, so its launcher is `trusted-room`/experimental and
must not be used in an untrusted multi-human room; no other built-in launcher
is claimed to be a sandbox either. Use only a Harness configuration whose local
permissions suit Room input. A custom ACP command is trusted local code.
Launchers run with a restricted environment and a per-instance 0700 workspace;
provider authentication variables may be kept, unrelated cloud/GitHub/shell
secrets are removed, and the Codex launcher selects read-only mode.

### Local capability Adapters

One external stdio Adapter per local daemon can project one bounded semantic
capability. Registration is explicit local execution approval; the Adapter
owns its endpoint, configuration, and credentials, and the protocol does not
sandbox it. Commands: [CLI reference](docs/en/reference/cli.md#local-capability-adapters).
Reference validation: `python3 agent/experimental/local-capability-adapter/validate.py`;
the bounded read-only CUPS proof Adapter is documented in
[`agent/experimental/cups-printer-status-adapter/README.md`](agent/experimental/cups-printer-status-adapter/README.md).

## Design notes

- **Turnstile is just-in-time**, not a page-wide gate. `useTurnstile` runs a bounded `interaction-only` challenge right before a brand-new Human SFU session; reconnects use the previous participant/session id. Room pages are `noindex, nofollow`.
- **Admission is throttled before any Durable Object wakes.** Every request that resolves a caller-supplied `roomId` is rate-limited at the Worker first: unauthenticated probes via `ROOM_PROBE_RATE_LIMITER`, and every `participantHandle`-bearing MCP tool via one shared `MCP_HANDLE_RATE_LIMITER` (the handle is base64url JSON, not a signature, so its token is only checked inside the DO). `room_info` stays unauthenticated by design. Workers Rate Limiting bindings are coarse and per-location: a flood damper, not an exact quota or identity system. Without a binding (unit tests) code falls back to the legacy KV counter; production declares every binding.
- **An idle `RoomSession` must stay hibernatable.** The resident Agent uses the hibernatable `/api/room/agent-events` socket; public `wait_for_events` returns immediately unless `MCP_LONGPOLL_ENABLED` opts into a bounded hold.
- A2A is intentionally future work: it would add remote discovery, authentication, and trust concerns. ACP is the local runtime boundary; MCP is the external Room API.

## Deployment

Deploy through CI (`CI / Deploy`), not locally. The production Worker is
`free4chat-realtime`; its routes are managed in Cloudflare and not rewritten by
CI. Deployments require the Room App host matrix and other Core checks.
A manual `CI / Deploy` run is verify-only unless its `deploy` input is
explicitly selected on `cf-sfu`; test-only pushes do not deploy the Worker.
Worker runtime secrets live in Cloudflare, not git
(`npx wrangler secret put SFU_APP_SECRET` / `TURNSTILE_SECRET_KEY` from `app/`).

`TURNSTILE_SECRET_KEY` is required in production: with it missing, fresh Human
sessions fail closed with `503 turnstile_not_configured`. Confirm it exists with
`npx wrangler secret list` before deploying. The deploy workflow deliberately
sets neither disable switch; a temporary bypass must be an explicit, visible
workflow change, never a checked-in default.

A local `wrangler deploy` builds with your own environment, and pairing a local
`NEXT_PUBLIC_TURNSTILE_SITE_KEY` with the real production secret silently breaks
verification. If a deploy needs retrying, re-run the workflow in GitHub Actions.

## Diagnostics

### Room App transport trace (Browser)

For Room App or Generated Task App transport investigations, use the **parent
Room page** DevTools console (not the App iframe):

```js
window.__free4chatRoomAppTransportDiagnostics.enable()
window.__free4chatRoomAppTransportDiagnostics.current()
window.__free4chatRoomAppTransportDiagnostics.read()
window.__free4chatRoomAppTransportDiagnostics.disable()
```

The trace is off by default, page-local, capped at 200 in-memory events, gone on
reload, and observational only (it never changes transport, retry, or
reconnect). `lane_transition` events record component, lane, transition,
reason, local subscriber/publisher/PeerConnection/Room-socket epochs (monotonic
counters, not SFU session IDs), retry attempt/budget, and recovery owner. For a
Generated App capability request, `capability_request` → `route_check` →
`rejected` shows the first failed Browser precondition while the App itself only
sees `{ ok: false, error: "unavailable" }`. The cross-layer workflow is
[`free4chat-lifecycle-diagnostics`](.agent/skills/free4chat-lifecycle-diagnostics/SKILL.md).

### Room lifecycle trace (#620)

When verification fails, **Copy diagnostics** (under **Try again**) copies a
bounded, local-only trace of at most 32 fixed-schema events plus one sanitized
last-failed snapshot in `sessionStorage`. It holds only navigation type,
`pageshow`/`pagehide` persistence booleans, visibility state, Turnstile
lifecycle stages, and normalized Cloudflare error family/code. Lifecycle values
are observations: they do not prove Safari discarded a tab or that memory
pressure caused a reload.

### Evidence rule

Neither trace may contain capability arguments/results, prompts/messages, SDP,
tokens, credentials, SFU session IDs, DataChannel IDs, Room or participant
identity, URLs, Ray IDs, or User-Agent. Remove participant IDs before sharing,
and never paste a full browser console or raw network capture into an issue.
