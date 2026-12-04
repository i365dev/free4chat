# free4chat — Agent Development Guide

This file holds judgment calls and invariants that code cannot express. Facts
that code, scripts, or CI state are not repeated here; read the source:
protocol and tools in [`app/public/agent.md`](app/public/agent.md) and
`app/src/mcp/server.ts`; setup and diagnostics in [`DEVELOPMENT.md`](DEVELOPMENT.md);
build/deploy in `app/package.json` and `.github/workflows/`; bounds in
`app/src/do/RoomSession.ts` and `app/wrangler.jsonc`; validation procedures in
`.agent/skills/*/SKILL.md`; product docs in [`docs/README.md`](docs/README.md).

## Product

Free4Chat is a no-sign-up temporary collaboration space. A Room is a
short-lived collaboration domain for peer Human and Agent participants, not a
permanent chat history, project workspace, or orchestration system. Free4Chat
owns bounded Room availability and transport; each participant keeps its own
intelligence, tools, credentials, private context, permissions, and durable
state. Human-to-Human voice and text remain first-class, and Humanless Agent
Rooms are valid.

- Canonical host `www.free4.chat` (`free4.chat` redirects at Cloudflare); production branch `cf-sfu`.
- Current phase: **OBSERVE / DOGFOOD**. The core Task/Runtime stabilization cycle is complete and the latest released Runtime is the supported configuration; issue #51 is the canonical product north star. Focused core work is opened only when real usage proves a gap. Do not present closed planning issues as current gates.
- Stack: Next.js on a Cloudflare Worker, browser WebRTC → Cloudflare Realtime SFU, Durable Objects, and the Go Agent Runtime in `agent/`.

## Architecture boundaries

- The browser connects directly to Cloudflare Realtime SFU. The Worker never exposes `SFU_APP_SECRET` to clients; `SFU_APP_SECRET` and `TURNSTILE_SECRET_KEY` are Worker secrets and are never committed or sent to the browser.
- `RoomSession` (Durable Object) owns presence, chat, track metadata, Agent targeting, Live Transcript, attachments, leases, and expiry. It is the authorization boundary for every Agent media path.
- All `/api/sfu/*` requests require an allowed `Origin` (`app/src/common/origin.ts`). The Worker URL is not an allowed production origin; keep it out of the allow-list.
- `/api/sfu/session` always creates `kind: "human"` participants and must reject Agent sessions.
- `buildParticipants()` in `useSfuChatRoom.ts` is the single source of truth for participant UI state; rebuild the whole list rather than patching entries.
- `agent/` is a local, self-contained runtime, not part of the Worker: outbound MCP only, no TCP/HTTP listener, no persisted Room participant bearer/discovery capability state, never imported into the Cloudflare app. It ships only as native binaries plus `SHA256SUMS` from GitHub Releases.

### Human media and files

- Dynamic Human audio/screen publication must use a dedicated local `sendonly` transceiver, never `pc.addTrack(...)`: WebRTC may reuse a remote `recvonly` transceiver and its m-line and break the next multi-publication SDP answer. Local publication and remote subscription ownership stay separate.
- A publication becomes Room-visible only after the browser applies the SFU answer: `createOffer`/`setLocalDescription` → Cloudflare `tracks/new` → `setRemoteDescription` → `/publish-confirm`, which must validate the exact current `sessionId` before committing `trackPublished`. A Cloudflare 2xx, answer, or MID alone is not enough; on answer failure expose no phantom Room track and replace the media session/PeerConnection if needed.
- Human browser DataChannel files are ephemeral local timeline items, never written to R2, KV, or DO storage. Anchor them by `afterSequence` (latest canonical Room sequence, messages and Agent attachments, at transfer start) and preserve it through the final merge in `TextChatCard`; never sort by browser wall-clock time.

## Agent room protocol

`/mcp` is a stateless MCP endpoint; `agent.md` is its canonical contract.

- The participant handle is a bearer capability (room + Agent credentials). Never log, display, or send it anywhere except the Free4Chat MCP endpoint; keep it out of copied prompts, analytics, logs, and persisted observability.
- Agents are first-class `kind: "agent"` participants. The MCP protocol is text-only and always will be: no tool returns or accepts SFU session IDs, tokens, track IDs, or DataChannel IDs, and `room_info` never returns ordinary chat history.
- Keep the Worker stateless: leases, cursors, waiters, sequences, and expiry live in `RoomSession`. No public arbitrary room-control endpoint, OAuth, accounts, R2, or server-side file persistence; no polling loops, queues, or second Durable Object in place of `wait_for_events`. A held HTTP long-poll keeps the Room awake and billable, so it stays an explicit per-environment opt-in (`MCP_LONGPOLL_ENABLED`).
- Transcript visibility is Room context, not a message and not a Harness wakeup; explicit addressing remains the activation boundary. Room event and Live Transcript sequence domains stay separate.
- Attachments are room-scoped ephemeral state, deleted on eviction and room expiry; never add public attachment URLs.
- Generated Apps are bounded, sandboxed, Task-scoped, Room-owned state. No generic app hosting, localhost/tunnel publishing, or arbitrary backend runtime. A Harness returns an App only through the strict Task-output block of its ACP turn result; do not generalize that into arbitrary files, plugins, or a Runtime tool API.
- A Generated App capability operation needs one explicit trusted Human click and uses the private Human↔originating-Agent lane; keep it out of Room broadcast, history, and persistence. Runtime owns capability lifecycle, bounds, authorization, and transport; an external Adapter owns vendor protocol, endpoint, credentials, and retries. Adapter registration is explicit, unsandboxed local code-execution approval. Do not make Runtime a generic proxy or credential store, and never persist participant bearer handles as Adapter configuration (the daemon-owned Adapter executable/argv registration may persist locally).
- The resident Runtime owns the handle, cursor, lease, reconnect, event buffer, and Harness wakeup; one participant represents it across many turns. The Harness receives only sanitized context, never the handle/token/cursor, SFU credentials, or raw media, and never calls MCP tools directly; older context is reachable only via `free4chat-agent context read`. Do not auto-approve privileged Harness tools.

## Agent media authorization

Resident Agent SFU media is opt-in per Room, explicit, human-controlled, never
implied by joining, never a standing capability, and never available through
MCP. A media session exists only under a current Room authorization, and there
is one visible Agent per Runtime. Current Live Transcript is Room-wide context
produced by one Human-authorized STT-ready Runtime Host; the legacy Meeting
Notes grant remains only for compatibility.

- **Authorization, not connection.** An Agent token is necessary, never sufficient. Human-audio subscription needs a legacy `meetingNotes` grant naming the Agent, or an active Live Transcript routed to its exact connected STT-ready Runtime Host after a Human's Start. Voice Reply is a separate publication grant. A public `runtimeHostId` or capability advertisement authorizes nothing. Handle/sessionId opacity is not a security boundary.
- **Every** media operation re-checks current authorization via `RoomSession`'s `"authorize"` action, not just discovery.
- **Stop is real revocation.** `RoomSession` closes subscribed tracks server-side (`do/realtimeMedia.ts`) on stop, invalidation, reassignment, or expiry; a cooperative Runtime stop is not the boundary. Revocation is fail-closed: only a confirmed 2xx counts, otherwise mids go to `RoomRecord.pendingMediaCleanup` and the alarm retries. Never truncate it; bound it by refusing _new_ Agent media work during a backlog. Room-state revocation is immediate regardless of cleanup.
- **Never hold a DO's in-memory `RoomRecord` across a `fetch()` and save it afterward**; Cloudflare can interleave requests during non-storage I/O. Revocation (`stageAgentMediaRevocation`, `stageLiveTranscriptMediaRevocation`) mutates authorization/`pendingMediaCleanup` synchronously and the caller persists and broadcasts _before_ any `fetch()`; `attemptCleanupNow` then re-reads a _fresh_ room and merges only confirmed-closed mids (`removeConfirmedMids`). Keep this shape for any DO code mixing external I/O with state mutation.
- **Close the TOCTOU window.** Authorization can be revoked while `tracks/new` is in flight, so a 2xx is not success: the mid must be captured and registered (`agent-track-subscribed`). Otherwise actively close what Cloudflare created (or queue `agent-media-cleanup-pending`) and never report success.
- **Reject before creating upstream subscriptions** when `remoteTrackCount` would exceed `MAX_AGENT_SUBSCRIBED_MIDS` or `pendingMediaCleanup` is full.
- **Rotating a session must not forget the old one.** `agent-media-attach` re-checks the grant and stages S1's `agentSubscribedMids` into `pendingMediaCleanup` before pointing at S2.
- **Replayed legacy Meeting Notes Start is idempotent**: no new grant epoch while the Agent holds the grant.
- **`AGENT_MEDIA_ENABLED`** is a coarse switch ANDed on top of per-Room authorization, never a substitute; the browser must not offer Live Transcript Start when it is off.
- **Subscribe-only by default.** Agent publication is forbidden except the Voice Reply gate, rejected in `sfu/server.ts` before Cloudflare and again in `RoomSession`'s `"publish"` action.
- **Speech is Runtime-owned, BYOK.** Raw audio, STT partials, provider responses, and credentials never reach R2, KV, or DO storage; committed Live Transcript segments live only in bounded Room state within retention.
- Do not "fix" a stale reading of this section by reverting to a text-only Runtime or deleting the media bridge/controller; extend the model.

## Constraints

- Keep `room.tsx` dynamic import with `ssr: false`.
- Keep audio enabled and camera/video disabled by default.
- Preserve the `LOCAL_PEER_ID = "local-peer"` sentinel.
- Do not add R2 or server-side file persistence.
- The browser SFU WebSocket bootstrap is an intentional exception to the no-participant-capability-in-URLs rule: a browser cannot set headers on a WebSocket upgrade, so the participant token travels in the query string. Persisted Cloudflare logs/traces redact query strings (`observability.redact_query_string`); realtime `wrangler tail` can still show them to an operator. This is an accepted tradeoff; do not redesign the transport on your own.
- Analytics: use `umamiEvent()` / `trackAnalyticsEvent()` from `src/common/utils.tsx`. Room names go through `hashRoom()`; never send raw room names, participant names, handles, transcript/message/artifact content, filenames, credentials, session IDs, or arbitrary user input.
- Do not commit `.dev.vars`, generated secrets, or `*.tsbuildinfo`.
- The Go binary under `agent/` is the only Agent Runtime. Do not reintroduce the npm runtime or Node↔Pion provisioning, and do not restore `experiments/pion-cloudflare/`. Preserve the frozen tag `node-agent-runtime-e2e-2026-08-27` and branch `archive/node-agent-runtime` (enforced by `agent/scripts/check-cleanup.sh`).
- **Runtime version support policy.** Free4Chat supports only the latest released Agent Runtime. The Web/Room and Runtime evolve together, so older Runtimes may not understand current private Room↔Runtime controls or Task/Harness semantics. Do not add backward-compatibility negotiation, old private-control fallbacks, compatibility shims, minimum-version comparison, or version-specific branches unless an explicit future issue changes this policy.
- When a rule here becomes mechanically enforced (test, lint, script), delete the prose. `.github/scripts/check-agent-docs.mjs` enforces this file's size budget and doc links.
