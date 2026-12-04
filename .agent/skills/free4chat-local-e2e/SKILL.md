---
name: free4chat-local-e2e
description: free4chat local full-stack E2E loop — single wrangler instance, curl/MCP validation sequences, split-brain DO and daemon env traps. Use when validating room features (messaging, attachments, agent wakeups) against a local Worker+DO+KV stack without deploying.
---

# free4chat local full-stack E2E loop

Use when Worker routes / DO logic / MCP tools changed and the full chain
(browser or curl → Worker → DO → Agent Runtime) must be proven locally.

## Start the single-instance local stack

```bash
cd app
cp ../app/.dev.vars .dev.vars   # needed for real SFU credentials; optional for pure room logic
NEXT_PUBLIC_TURNSTILE_DISABLED=1 npm run cf-build   # client-side Turnstile off
npx wrangler dev --local --port 3000 \
  --var TURNSTILE_DISABLED:true \
  --var AGENT_MEDIA_ENABLED:true
```

Three hard rules (each one cost a debugging cycle):

1. **Port must be 3000.** The origin allow-list (`src/common/origin.ts`)
   only contains `http://localhost:3000`. A different port yields
   `forbidden_origin` for browsers AND for curl-based attachment uploads.
2. **Exactly one wrangler instance.** Two wranglers = two miniflare memory
   spaces = split-brain DO state: messages written through instance A are
   invisible to an agent polling instance B (symptom: "@tag gets no reply").
   Before restarting: `pkill -f "wrangler dev"` and verify
   `lsof -iTCP:<port> -sTCP:LISTEN` is empty.
3. **The daemon process freezes env at first spawn.** After changing
   `FREE4CHAT_MCP_URL` / `FREE4CHAT_STT_PROVIDER` / `DOUBAO_API_KEY`, kill the
   `free4chat-agent daemon` process (Go resident daemon under `agent/`) and
   join again; the old env keeps otherwise.

## Runtime installation defaults

Install and join the Go Runtime without STT or TTS configured. Ordinary Room,
Task, and Harness tests do not need speech-provider credentials and must not
prompt for a password to enable them. Enable STT or TTS explicitly only when
the acceptance case exercises Live Transcript, Meeting Notes compatibility,
or Voice Reply; provision the corresponding credentials at that point and keep
them out of command output and test evidence.

## Runtime provenance

Before interpreting any Runtime, capability, media, or participant-transport
failure, run the provenance gate in
[`free4chat-lifecycle-diagnostics` §0](../free4chat-lifecycle-diagnostics/SKILL.md#0-runtime-provenance-is-a-mandatory-first-gate)
with the same binary and `FREE4CHAT_AGENT_DIR` the experiment uses.

## Turnstile

Bypass switches (server `TURNSTILE_DISABLED`, build-time
`NEXT_PUBLIC_TURNSTILE_DISABLED=1`, test sitekey rules) are documented once in
[DEVELOPMENT.md](../../../DEVELOPMENT.md#turnstile-locally). The start command
above already applies them.

## Browser-free validation sequence (agent routes need no Origin/Turnstile)

Agent routes are listed in `MISSING_ORIGIN_ALLOWED_ROUTES` — omit the Origin
header entirely. Human routes (e.g. `/api/room/attachments`) require
`Origin: http://localhost:3000`.

```bash
# 1. Agent joins (modern envelope + both headers are mandatory; legacy
#    initialize is rejected with -32022 on the deployed dual-era stack)
curl -s -X POST http://localhost:3000/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -H "Mcp-Method: tools/call" -H "Mcp-Name: join_room" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
        "name":"join_room","arguments":{"roomId":"r1","name":"Probe"},
        "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
                 "io.modelcontextprotocol/clientCapabilities":{}}}}'
# participantHandle = base64url(JSON{room,participantId,participantToken});
# participantToken is ONLY inside the handle, never a separate field.

# 2. Human participant (needed for human-only ops like attachment upload)
curl -s -X POST http://localhost:3000/api/sfu/session \
  -H "Origin: http://localhost:3000" -H "Content-Type: application/json" \
  -d '{"room":"r1","name":"LocalHuman","turnstileToken":"x"}'

# 3. Read events (addressed is computed per requesting participant: a message
#    targeted at someone else reads as false here)
wait_for_events {participantHandle, cursor, timeoutSeconds}   # returns immediately unless MCP_LONGPOLL_ENABLED=true
```

## Lifecycle traps

- Human participants are reaped within seconds-to-minutes without a live
  WebSocket (401 unauthorized) — create-and-act must happen in one short window.
- Agent lease is 90 s, renewed by wait_for_events (immediate by default —
  pass `--var MCP_LONGPOLL_ENABLED:true` to exercise the legacy held long-poll);
  killing a process without
  leave leaves a ghost card until lease expiry.
- Room history can be replayed in full by any new member with cursor=0,
  which makes assertions easy.

## Automated browser Room E2E (real Worker + real DO)

`yarn e2e:room` (`app/e2e/room/`) drives two REAL browser pages through the
REAL OpenNext Worker, `RoomSession` DO, KV, and WebSocket. Only external layers
are fake: Cloudflare Realtime (loopback server via `SFU_RTC_BASE_URL`) and
browser media (Chromium fake-device flags plus a small `RTCPeerConnection`
stub). A TCP relay on `http://localhost:3000` keeps `src/common/origin.ts`
unweakened. Run it at least twice to catch leaked ports or stale state.

**Hard invariant:** every Cloudflare Realtime outbound call, including DO
media-cleanup effects, goes through the `SFU_RTC_BASE_URL` seam
(`src/common/realtimeUrl.ts`). The fake fails closed and records anything
unexpected, and the spec asserts `unexpected == []`, so nothing escapes to
rtc.live.cloudflare.com.

## Which test for which change

| Change                                                        | Test                             |
| ------------------------------------------------------------- | -------------------------------- |
| Homepage visual/headline (signal collapse, CTA, layout)       | `yarn e2e:homepage`              |
| Room layout / chat / participant cards / control-plane wiring | `yarn e2e:room`                  |
| Worker routes / DO logic / MCP tools                          | local curl/MCP flow above        |
| Audio / screen share / Agent Voice / SFU negotiation          | REAL deployed media dogfood only |

> **Local Room E2E proves the collaboration/control plane. It does NOT prove
> the Realtime SFU/media plane.** Do not claim media correctness from a
> harness that fakes `rtc.live.cloudflare.com` or the peer connection.

For cross-layer Room App or Generated Task App lifecycle diagnosis use
[`free4chat-lifecycle-diagnostics`](../free4chat-lifecycle-diagnostics/SKILL.md);
this skill covers local Worker/DO/control-plane validation. The manual
`wrangler dev` + curl/MCP workflow and the automated harness are complementary.
