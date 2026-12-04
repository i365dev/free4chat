---
name: free4chat-agent-media
description: free4chat Agent media plane (Go runtime, in-process Pion) — staged debugging discipline, signaling and attribution traps, and the provenance-first rules for real media experiments (Live Transcript, Meeting Notes, Voice Reply, attachments, non-flowing RTP).
---

# Free4Chat Agent media plane

Canonical runtime: `agent/` (one Go binary, Pion in-process; media code in
`agent/internal/media/`). The Runtime owns all communication — MCP, every
`/api/sfu/*` call, credentials. One shared media session serves Human-audio
ingress (Live Transcript / legacy Meeting Notes) and Voice Reply egress;
bootstrap is receive-only and the outbound track is armed only when the voice
grant activates. Authorization and revocation rules live in
[`AGENTS.md`](../../../AGENTS.md#agent-media-authorization); this skill is the
debugging procedure. Install and join without speech credentials by default
([defaults](../free4chat-local-e2e/SKILL.md#runtime-installation-defaults)).
`read_attachment` returns text files as a JSON envelope the Runtime inlines as
`event.textFile`; images ride MCP ImageContent.

## Staged verification (stop at the first failing stage)

```
A PC+server-events DC → B offer+full ICE gather → C authorized session creation
→ D remote description applied by ACTUAL type → E PeerConnectionStateConnected
→ F discover & select exactly one live human track → G tracks/new (inspect type!)
→ H OnTrack metadata → I ReadRTP count > 0
```

- REST 200 ≠ media. OnTrack ≠ RTP. Never infer a later-layer cause before an earlier gate passed.
- **Pion `OnTrack` is lazy**: it fires only when SRTP packets arrive, so successful signaling with nobody speaking yields no `OnTrack`. Register `pc.OnTrack` at PC creation (assignment semantics; late registration loses events).
- **Branch on the actual description type.** `agent-session` takes a native initial offer and returns the answer; `tracks/new` returns a server OFFER + mid ⇒ setRemote(offer), createAnswer, setLocal, PUT renegotiate. `requiresImmediateRenegotiation` is telemetry only.
- **Attribution:** one independent track and Pion receiver per MID, so simultaneous speech does not cross-contaminate. Bind by exact equality of the `tracks/new` mid and `transceiver.mid`, never by callback order.
- **Stop** makes the server close the Agent's subscribed mids immediately; never assume client-side soft-stop.

| Symptom | Root cause |
| --- | --- |
| Daemon ignores changed env | The resident daemon keeps its first-spawn environment → restart it and join again |
| @tag gets no reply | `addressed=false`: targets come from the browser UI; curl/agent-sent text cannot address anyone |
| Image unreadable, model claims "500" | Check the Runtime's attachment-error log; models embellish unavailable-image notes |
| Browser cannot join under `wrangler dev` | Origin allow-list has only `localhost:3000`; Turnstile switches in [DEVELOPMENT.md](../../../DEVELOPMENT.md#turnstile-locally) |

## Real media experiments

Use for real browser/media experiments against a deployed environment (not
generic local E2E: [`free4chat-local-e2e`](../free4chat-local-e2e/SKILL.md)).

- **Hard rule:** if provenance cannot be proved, abort and mark the result **INVALID**; do not interpret logs or choose a fix from them. Each experiment states one hypothesis and changes one variable (do not debug bootstrap, STT, TTS, Pion, Worker, and playback in one run).
- **Provenance:** canonical repo on a clean `cf-sfu` with the exact `origin/cf-sfu` `HEAD` SHA recorded (no worktrees; bisects are a separate explicit mode); the official release binary, version from `free4chat-agent doctor --json` and its `SHA256SUMS` entry; the [provenance gate](../free4chat-lifecycle-diagnostics/SKILL.md#0-runtime-provenance-is-a-mandatory-first-gate); exactly one fresh daemon and one resident Agent, started when the process count is zero. Never terminate unrelated OpenCode, Codex, Claude, editor, browser, or user processes.
- **Fresh disposable Room per experiment** (e.g. `e2e-mn-YYYYMMDD-HHMMSS`, `e2e-vr-…`); never reuse a long-lived debugging room, since participants, leases, grants, and media history invalidate a clean run.
- **Golden control before treatment.** With Voice Reply OFF, the Human-audio control must pass every gate: Agent joined, PeerConnection and server-events DC created, offer/answer applied, ICE and PeerConnection connected, remote Human opus track received, UI shows Listening, RTP frames observed, real speech reaches STT, ≥1 committed transcript segment. If any fails the Voice experiment is INVALID.
- **Voice treatment:** same SHA, binary, Worker, browser, credentials, and provider config as the control, in a second fresh Room, Live Transcript/Meeting Notes OFF, Voice Reply on for exactly one Agent, one minimal deterministic request. Walk in order: grant (`voiceReplyMediaAvailable`, `active`, `targetsSelf`) → provider and `voice_reply_started` → turn (`voice_turn_started`, TTS chunks, PCM frames, finished/failed) → publication (publish arm, local MID as boolean only, `/tracks` 2xx, remote description applied) → outbound RTP count → browser (announcement, subscription, `ontrack`, audio `srcObject`, audible playback).
- **Safe evidence:** booleans, HTTP status, safe error codes, counts, media kind/codec, connection/signaling state, versions, SHAs, disposable Room labels. Never record participant IDs, handles/tokens, API keys, session IDs, identity-bearing track names, MID values, SDP, ICE contents, fingerprints, IPs, provider credentials, raw audio, transcript text, or upstream bodies.
- **On failure, report before any code change** (no edit, PR, or delegated fix): hypothesis, repo SHA, Runtime version and `SHA256SUMS` entry, fresh-Room confirmation, process counts, golden-control result, stage reached, first failed gate, safe evidence, what was ruled out, what remains unknown. Then request root-cause review.

Build and test gates: `cd agent && go test ./... -count=1`; `cd app && yarn type-check && yarn test`.
