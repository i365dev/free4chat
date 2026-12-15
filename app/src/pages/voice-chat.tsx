import Link from "next/link"

import DiscoveryPageLayout from "../components/DiscoveryPageLayout"
import { buildJsonLd } from "../components/SeoHead"

const FAQ = [
  {
    question: "How do I start a voice chat online?",
    answer:
      "Open the Free4Chat homepage, pick a room name and nickname, and share the link. Voice chat starts in the browser with no account, download, or Discord setup.",
  },
  {
    question: "Can I use Free4Chat while playing Steam or browser games?",
    answer:
      "Yes. Keep the voice room open in a browser tab or second screen while you play Steam games or browser games with friends. The same link can also launch multiplayer Room Apps for a break between rounds.",
  },
  {
    question: "Is Free4Chat voice chat low-bandwidth?",
    answer:
      "Free4Chat uses browser WebRTC audio relayed through Cloudflare's Realtime SFU, designed for low-latency, lightweight voice calls on ordinary connections — no video download is required unless someone shares a screen.",
  },
  {
    question: "How many people can join a voice room?",
    answer:
      "Free4Chat is built for small groups of 1–10+ people — gaming squads, study groups, party games, or quick team calls — talking and using shared Room Apps in one link.",
  },
  {
    question: "Is my voice recorded?",
    answer:
      "No. Normal Room voice is relayed live and never recorded by Free4Chat. An optional Live Transcript can be started only by an explicit Human action through an authorized local Runtime Host, and Agent Voice Reply requires a separate Human grant.",
  },
]

const JSON_LD = buildJsonLd({
  name: "Free4Chat Voice Chat",
  description:
    "Instant voice chat online in the browser for gaming squads, study groups, and party games. Zero signup, low-latency audio, screen share, and 30+ Room Apps in one link.",
  url: "https://www.free4.chat/voice-chat",
  featureList: [
    "Voice chat online in the browser",
    "Low-latency browser audio",
    "Works alongside Steam and browser games",
    "Screen sharing and file drop",
    "30+ multiplayer Room Apps",
  ],
  faq: FAQ,
})

export default function VoiceChatPage() {
  return (
    <DiscoveryPageLayout
      title="Voice Chat Online — Instant Browser Voice Chat for Squads & Study Groups | Free4Chat"
      description="Start an instant voice chat online in your browser. Free4Chat gives gaming squads, study groups, and party games a zero-signup voice room with screen share and 30+ Room Apps in one link."
      path="/voice-chat"
      ctaId="voice-chat"
      jsonLd={JSON_LD}
      h1="Voice chat online in one instant link"
      secondaryCta={{
        href: "/apps",
        label: "Browse Room Apps",
        analyticsTarget: "apps",
      }}
    >
      <p>
        Free4Chat is instant voice chat online that opens from a single browser
        link. Gather your gaming squad, study group, or party-game crew without
        an account, download, or server setup — then stay for screen share, file
        drop, and 30+ multiplayer Room Apps in the same room.
      </p>

      <h2>Built for quick groups</h2>
      <ul>
        <li>
          <strong>Gaming squads.</strong> Keep a low-bandwidth voice room open
          in a tab while playing Steam or browser games; hop into a shared
          random wheel, tier list, or quiz buzzer between rounds.
        </li>
        <li>
          <strong>Study groups.</strong> Talk through problems, share a screen,
          drop files, and use a whiteboard or Pomodoro timer together.
        </li>
        <li>
          <strong>Party games.</strong> Run an imposter game, draw and guess,
          bingo, or a quiz night with voice and the game in one link.
        </li>
        <li>
          <strong>Quick calls.</strong> Skip scheduling links and meeting
          installs — open a room and send the URL.
        </li>
      </ul>

      <h2>What you get</h2>
      <ul>
        <li>Low-latency browser voice chat, no login required.</li>
        <li>Screen sharing in desktop browsers.</li>
        <li>Text chat, emoji reactions, and browser-to-browser file drop.</li>
        <li>30+ multiplayer Room Apps synced in the same Room.</li>
        <li>
          No permanent Room history on our servers — empty Rooms expire
          automatically.
        </li>
      </ul>

      <h2>Voice chat FAQ</h2>
      {FAQ.map((item) => (
        <details key={item.question}>
          <summary>{item.question}</summary>
          <p>{item.answer}</p>
        </details>
      ))}

      <h2>Good to know</h2>
      <p>
        Voice audio is relayed through Cloudflare&apos;s Realtime SFU so
        multiple participants can hear each other; it is not end-to-end
        encrypted and is not recorded by Free4Chat. See{" "}
        <Link href="/privacy">Privacy</Link> for the full picture.
      </p>

      <h2>Related pages</h2>
      <ul>
        <li>
          <Link href="/screen-share">Screen share online</Link> — add browser
          screen sharing to the same voice room.
        </li>
        <li>
          <Link href="/temporary-chat-room">Temporary chat room</Link> — a
          disposable room for voice, text, file drop, and screen share.
        </li>
        <li>
          <Link href="/apps">Room Apps</Link> — party games, classroom tools,
          and group utilities for your voice room.
        </li>
        <li>
          <Link href="/docs/getting-started/browser-room">
            Browser Room quick start
          </Link>{" "}
          — create and share a Room step by step.
        </li>
      </ul>
    </DiscoveryPageLayout>
  )
}
