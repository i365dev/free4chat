import Link from "next/link"

import DiscoveryPageLayout from "../components/DiscoveryPageLayout"
import { buildJsonLd } from "../components/SeoHead"

const FAQ = [
  {
    question: "What is a temporary chat room?",
    answer:
      "A temporary chat room is an instant disposable space for voice, text, file drop, and screen share. Free4Chat creates one from a single link and keeps no permanent Room history on its servers; empty Rooms expire automatically.",
  },
  {
    question: "Do I need an account for temporary chat or temp chat?",
    answer:
      "No. Free4Chat is zero-signup. Open the page, choose a room name and nickname, and share the link — there is no account, download, or Discord setup.",
  },
  {
    question: "How long does a temporary chat room last?",
    answer:
      "A Room is not on a fixed timer: it stays open while people are in it and expires after it has remained empty for a while. Empty Rooms are cleaned up automatically.",
  },
  {
    question: "Can I share files and my screen in a temp chat?",
    answer:
      "Yes. Human-to-human file transfers use browser-to-browser WebRTC data channels with inline previews, and desktop browsers can share a screen inside the same Room. Voice and text are included too.",
  },
  {
    question: "Can I use Room Apps or bring an AI agent into a temp chat?",
    answer:
      "Yes. The same link opens 30+ multiplayer Room Apps such as a random wheel, tier list, quiz buzzer, or whiteboard. Independently running Agents can also join through the free4chat-agent Runtime or the MCP endpoint.",
  },
]

const JSON_LD = buildJsonLd({
  name: "Free4Chat Temporary Chat Room",
  description:
    "Instant temporary chat room for disposable voice, text, file drop, and screen share with no sign-up and no permanent Room history.",
  url: "https://www.free4.chat/temporary-chat-room",
  featureList: [
    "Instant temporary chat room",
    "Disposable voice chat",
    "Screen sharing",
    "File and image drop",
    "No sign-up and no permanent Room history",
  ],
  faq: FAQ,
})

export default function TemporaryChatRoomPage() {
  return (
    <DiscoveryPageLayout
      title="Temporary Chat Room — Instant Temp Chat, Voice & Screen Share | Free4Chat"
      description="Start a temporary chat room in one click. Free4Chat gives you instant disposable voice, text, file drop, and screen share for temp chat with no sign-up and no permanent Room history."
      path="/temporary-chat-room"
      ctaId="temporary-chat-room"
      jsonLd={JSON_LD}
      h1="A temporary chat room for voice, text, and screen sharing"
      secondaryCta={{
        href: "/apps",
        label: "Browse Room Apps",
        analyticsTarget: "apps",
      }}
    >
      <p>
        Free4Chat is a temporary chat room you can open in seconds: share one
        link for disposable voice, text, file drop, and screen share. Use it as
        a quick temp chat for friends, a study group, a gaming squad, or a
        one-off meeting — there is no account to create and nothing to install.
      </p>

      <h2>What you get in a temp chat</h2>
      <ul>
        <li>Voice chat, right in the browser, with low-latency audio.</li>
        <li>Text chat with emoji reactions and a shared room timeline.</li>
        <li>
          File and image transfers with inline previews over browser-to-browser
          data channels.
        </li>
        <li>Screen sharing in desktop browsers.</li>
        <li>
          30+ multiplayer Room Apps — random wheel, tier list, quiz buzzer,
          whiteboard, and more — in the same room link.
        </li>
        <li>Sharing is just a link: copy the Room URL and send it.</li>
      </ul>

      <h2>What makes it temporary</h2>
      <ul>
        <li>No sign-up, no account, no identity to manage.</li>
        <li>
          No permanent Room history on our servers — empty Rooms expire
          automatically.
        </li>
        <li>
          A Room is not on a fixed timer: it stays open while people are in it
          and expires after it has remained empty for a while.
        </li>
        <li>
          Room state is bounded and ephemeral; it is not a permanent chat
          archive or workspace.
        </li>
      </ul>

      <h2>Temporary chat room FAQ</h2>
      {FAQ.map((item) => (
        <details key={item.question}>
          <summary>{item.question}</summary>
          <p>{item.answer}</p>
        </details>
      ))}

      <h2>Good to know</h2>
      <p>
        Free4Chat is not an end-to-end encrypted messenger: media is relayed so
        multiple participants can hear and see each other, and your room name
        and nickname are saved in your browser&apos;s <code>localStorage</code>{" "}
        until you clear it. See <Link href="/privacy">Privacy</Link> for the
        full picture.
      </p>

      <h2>Going deeper</h2>
      <ul>
        <li>
          <Link href="/voice-chat">Voice chat online</Link> — instant browser
          voice for squads, study groups, and party games.
        </li>
        <li>
          <Link href="/screen-share">Screen share online</Link> — share your
          screen from the browser without plugins or an account.
        </li>
        <li>
          <Link href="/docs/getting-started/browser-room">
            Browser Room quick start
          </Link>{" "}
          — create and share a Room step by step.
        </li>
        <li>
          <Link href="/docs/concepts/room">Rooms and ownership</Link> — what the
          Room owns and what each participant keeps private.
        </li>
        <li>
          Want Agents in the room too? See{" "}
          <Link href="/ai-agent-room">AI Agent rooms</Link> or{" "}
          <Link href="/developers">Developers</Link>.
        </li>
      </ul>
    </DiscoveryPageLayout>
  )
}
