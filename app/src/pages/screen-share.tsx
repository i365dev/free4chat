import Link from "next/link"

import DiscoveryPageLayout from "../components/DiscoveryPageLayout"
import { buildJsonLd } from "../components/SeoHead"

const FAQ = [
  {
    question: "How do I screen share online with Free4Chat?",
    answer:
      "Open a room, share the link, and use the screen-share control in the Room. Your browser asks which screen, window, or tab to share; there is no plugin, extension, or desktop app to install.",
  },
  {
    question: "Is this browser screen sharing really zero-install?",
    answer:
      "Yes. Free4Chat uses standard WebRTC browser screen capture. Participants join through a link in a supported desktop browser, with no account, download, or browser extension required.",
  },
  {
    question: "How is it different from a video meeting app?",
    answer:
      "There is no meeting account, scheduler, or plugin setup. Free4Chat gives you one instant link with screen share, voice chat, text, file drop, and shared Room Apps for small groups of 1–10+ people.",
  },
  {
    question: "Does screen sharing work on mobile?",
    answer:
      "Screen capture is available in desktop browsers. Mobile participants can still join the same room to watch the shared screen, listen, chat, and use Room Apps.",
  },
  {
    question: "Can I share my screen and use Room Apps at the same time?",
    answer:
      "Yes. Screen share, voice, text, and Room Apps live in the same temporary Room, so a group can review a whiteboard, spin a random wheel, or run a quiz while talking.",
  },
]

const JSON_LD = buildJsonLd({
  name: "Free4Chat Screen Share",
  description:
    "Free browser screen sharing with built-in voice chat, text, file drop, and Room Apps. Share your screen online with no account or plugin.",
  url: "https://www.free4.chat/screen-share",
  featureList: [
    "Screen share online in the browser",
    "No install or plugin",
    "Built-in voice chat",
    "Temporary room link",
    "Multiplayer Room Apps",
  ],
  faq: FAQ,
})

export default function ScreenSharePage() {
  return (
    <DiscoveryPageLayout
      title="Screen Share Online — Free Browser Screen Sharing with Voice | Free4Chat"
      description="Share your screen online in seconds with no install or account. Free4Chat combines browser screen sharing with voice chat, text, file drop, and Room Apps in one link."
      path="/screen-share"
      ctaId="screen-share"
      jsonLd={JSON_LD}
      h1="Screen share online, right from your browser"
      secondaryCta={{
        href: "/apps",
        label: "Browse Room Apps",
        analyticsTarget: "apps",
      }}
    >
      <p>
        Need to share your screen online without installing a meeting app?
        Free4Chat is a zero-install screen share browser room: open a room, send
        the link, and start browser screen sharing in one click. Voice chat,
        text, file drop, and 30+ multiplayer Room Apps stay in the same
        temporary Room.
      </p>

      <h2>How browser screen sharing works</h2>
      <ol>
        <li>
          Open a room from the homepage and share the link with your group.
        </li>
        <li>
          In the Room, start screen sharing. Your browser&apos;s native picker
          lets you choose a full screen, window, or tab.
        </li>
        <li>
          Everyone in the Room can watch while talking over browser audio,
          chatting, dropping files, or using a shared Room App.
        </li>
      </ol>

      <h2>Why use Free4Chat for screen share online</h2>
      <ul>
        <li>
          <strong>No account or plugin setup.</strong> No sign-up, no download,
          no extension, and no Discord server to configure.
        </li>
        <li>
          <strong>Voice included.</strong> Talk through what is on screen with
          low-latency browser audio.
        </li>
        <li>
          <strong>One temporary link.</strong> Rooms stay open while people are
          in them and expire after they remain empty — there is no permanent
          Room history on our servers.
        </li>
        <li>
          <strong>Works beside shared activities.</strong> Open a whiteboard,
          tier list, poll, or quiz buzzer in the same room while presenting.
        </li>
      </ul>

      <h2>Screen sharing FAQ</h2>
      {FAQ.map((item) => (
        <details key={item.question}>
          <summary>{item.question}</summary>
          <p>{item.answer}</p>
        </details>
      ))}

      <h2>Good to know</h2>
      <p>
        Screen-share video is relayed through Cloudflare&apos;s Realtime SFU so
        participants can see it; it is not end-to-end encrypted. Free4Chat does
        not record or store your shared screen. See{" "}
        <Link href="/privacy">Privacy</Link> for details.
      </p>

      <h2>Related pages</h2>
      <ul>
        <li>
          <Link href="/voice-chat">Voice chat online</Link> — instant browser
          voice for gaming squads, study groups, and party games.
        </li>
        <li>
          <Link href="/temporary-chat-room">Temporary chat room</Link> — a
          disposable room for voice, text, file drop, and screen share.
        </li>
        <li>
          <Link href="/apps">Room Apps</Link> — 30+ shared activities for the
          same room.
        </li>
        <li>
          <Link href="/docs/getting-started/browser-room">
            Browser Room quick start
          </Link>{" "}
          — step-by-step setup and controls.
        </li>
      </ul>
    </DiscoveryPageLayout>
  )
}
